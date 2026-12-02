/**
 * Conferência diária de pagamentos: para cada venda lançada no tracker que
 * ainda não foi confirmada, procura o cliente no EVO e verifica se existe
 * venda com valor efetivamente pago. Roda como Cloud Run Job (01:00, Brasília).
 *
 * Flags:
 *   --dry-run       não grava nada no banco, só imprime as decisões
 *   --include-today confere também as vendas lançadas hoje
 *   --sale <uuid>   confere uma venda específica (A_CONFERIR ou pendente)
 *   --headless      força Chrome headless (o Cloudflare do EVO costuma bloquear)
 *   --plans-only    só traz os planos novos do EVO para o tracker (sem conferir vendas)
 *   --no-plans      não sincroniza os planos
 *
 * Toda rodada (fora --sale) também traz para o tracker os contratos novos do EVO
 * (planos em `outcome_types`), na primeira sessão logada.
 */
import type { Browser } from 'puppeteer-core';
import {
	closeDb,
	finishRun,
	insertPlan,
	loadCredentials,
	loadPlanLabels,
	loadSalesToCheck,
	loadUsedEvoSaleIds,
	saveSaleCheck,
	startRun,
	type RunResult,
	type SaleToCheck
} from './db.ts';
import { env } from './env.ts';
import { EvoSession, launchBrowser } from './evo-session.ts';
import { newPlans } from './plans.ts';
import {
	decide,
	leadFullName,
	onlyDigits,
	pickCandidates,
	reportCandidates,
	type EvoClient,
	type EvoReportRow,
	type EvoVenda,
	type MatchSource
} from './matching.ts';

type Args = {
	dryRun: boolean;
	includeToday: boolean;
	saleId?: string;
	headless: boolean;
	plansOnly: boolean;
	syncPlans: boolean;
};

function parseArgs(argv: string[]): Args {
	const saleIndex = argv.indexOf('--sale');
	return {
		// CHECK_DRY_RUN=true permite um dry-run no Cloud Run sem trocar o comando do container.
		dryRun: argv.includes('--dry-run') || Bun.env.CHECK_DRY_RUN === 'true',
		includeToday: argv.includes('--include-today'),
		headless: argv.includes('--headless'),
		saleId: saleIndex >= 0 ? argv[saleIndex + 1] : undefined,
		plansOnly: argv.includes('--plans-only'),
		syncPlans: !argv.includes('--no-plans') && saleIndex < 0
	};
}

const DAY_MS = 86_400_000;

async function checkSale(
	session: EvoSession,
	sale: SaleToCheck,
	usedEvoSaleIds: Set<number>,
	report: EvoReportRow[] | null,
	now: Date
) {
	const lead = {
		name: sale.lead_name,
		surname: sale.lead_surname,
		cpf: sale.lead_cpf,
		email: sale.lead_email,
		whatsapp: sale.lead_whatsapp
	};

	const createdAt = new Date(sale.created_at);
	const windowStart = new Date(createdAt.getTime() - env.lookbackDays * DAY_MS);

	const results: Array<{ source: MatchSource; clients: EvoClient[] }> = [];
	// 1) Relatório Gerencial › Vendas: comprador + colaborador + dia.
	if (report) {
		results.push({
			source: 'relatorio',
			clients: reportCandidates(lead, { createdAt, sellerName: sale.seller_name }, report, windowStart)
		});
	}

	// 2) Busca do topo do EVO por CPF, e-mail e (se nada achou) nome.
	const searches: Array<{ source: MatchSource; query: string }> = [];
	const cpf = onlyDigits(lead.cpf);
	if (cpf.length === 11) searches.push({ source: 'cpf', query: cpf });
	if (lead.email?.includes('@')) searches.push({ source: 'email', query: lead.email.trim() });
	const fullName = leadFullName(lead);
	if (fullName) searches.push({ source: 'nome', query: fullName });

	const found = () => results.some((result) => result.clients.some((client) => client.idCliente > 0));
	for (const search of searches) {
		// Relatório, CPF ou e-mail já acharam alguém: a busca por nome só traria homônimos.
		if (search.source === 'nome' && found()) break;
		results.push({ source: search.source, clients: await session.searchClients(search.query) });
		if (search.source !== 'nome' && results.at(-1)!.clients.some((client) => client.idCliente > 0)) break;
	}
	const candidates = pickCandidates(lead, results);
	const vendasByClient = new Map<number, EvoVenda[]>();
	for (const candidate of candidates.slice(0, 5)) {
		vendasByClient.set(
			candidate.client.idCliente,
			await session.salesHistory(candidate.client.idCliente, windowStart, new Date(now.getTime() + DAY_MS))
		);
	}

	return decide({
		sale: { createdAt, amountCents: sale.amount_cents },
		candidates,
		vendasByClient,
		usedEvoSaleIds,
		windowStart,
		windowEnd: new Date(createdAt.getTime() + env.forwardDays * DAY_MS),
		now,
		pendingMaxDays: env.pendingMaxDays
	});
}

type Outcome = Omit<RunResult, 'status'> & { exitCode: number };

/**
 * Contratos do EVO que ainda não são planos no tracker viram planos novos.
 * Falha aqui só vira aviso: não pode atrapalhar a conferência de pagamentos.
 */
async function syncPlans(session: EvoSession, dryRun: boolean): Promise<string | null> {
	try {
		const contratos = await session.saleContracts();
		if (contratos.length === 0) return 'Planos: o EVO não devolveu contratos.';
		const plans = newPlans(contratos, await loadPlanLabels());
		console.info(`[plans] ${contratos.length} contrato(s) no EVO, ${plans.length} novo(s)${dryRun ? ' (dry-run)' : ''}.`);
		for (const plan of plans) {
			console.info(`[plans] novo: ${plan.label} (contrato ${plan.idContrato})`);
			if (!dryRun) await insertPlan(plan);
		}
		return null;
	} catch (error) {
		console.warn('[plans] não foi possível sincronizar os planos do EVO:', error);
		return `Planos não sincronizados: ${(error as Error).message}`;
	}
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	console.info(`[check] início ${new Date().toISOString()} dryRun=${args.dryRun} headless=${env.headless || args.headless}`);
	if (args.headless) (env as { headless: boolean }).headless = true;

	// Dry-run e conferência de uma venda só não contam como a rodada do dia no dashboard.
	const runId = args.dryRun || args.saleId || args.plansOnly ? null : await startRun();
	const outcome: Outcome = {
		exitCode: 1,
		salesToCheck: 0,
		paid: 0,
		pending: 0,
		notPaid: 0,
		errors: 0,
		failedUnits: 0,
		loginMethod: null,
		message: null
	};
	try {
		await checkAll(args, outcome);
	} catch (error) {
		outcome.exitCode = 1;
		outcome.message = `Falha geral: ${(error as Error)?.message ?? String(error)}`;
		console.error('[check] falha geral:', error);
	}
	const status = outcome.failedUnits > 0 || outcome.message?.startsWith('Falha geral')
		? 'FAILED'
		: outcome.errors > 0
			? 'PARTIAL'
			: 'OK';
	await finishRun(runId, { ...outcome, status });
	return outcome.exitCode;
}

async function checkAll(args: Args, outcome: Outcome) {
	const sales = args.plansOnly ? [] : await loadSalesToCheck({ includeToday: args.includeToday, saleId: args.saleId });
	outcome.salesToCheck = sales.length;
	if (!args.plansOnly) console.info(`[check] ${sales.length} venda(s) para conferir${args.dryRun ? ' (dry-run)' : ''}.`);
	if (sales.length === 0 && !args.syncPlans) {
		outcome.exitCode = 0;
		return;
	}

	const credentials = await loadCredentials(env.checkerUserEmail);
	const usedEvoSaleIds = await loadUsedEvoSaleIds();
	const summary = { PAGO: 0, PAGAMENTO_PENDENTE: 0, NAO_PAGO: 0, erros: 0 };
	const messages: string[] = [];
	let failedUnits = 0;
	let plansPending = args.syncPlans;

	const byUnit = new Map<string, SaleToCheck[]>();
	for (const sale of sales) {
		const unit = sale.evo_unit_name?.trim() || env.defaultUnit;
		byUnit.set(unit, [...(byUnit.get(unit) ?? []), sale]);
	}
	// Sem vendas para conferir, ainda abre uma sessão para os planos.
	if (byUnit.size === 0) byUnit.set(env.defaultUnit, []);

	let browser: Browser | null = null;
	try {
		browser = await launchBrowser();
		for (const [unit, unitSales] of byUnit) {
			let session: EvoSession;
			try {
				session = await EvoSession.open(browser, credentials, unit);
				outcome.loginMethod = session.loginMethod;
			} catch (error) {
				if (unitSales.length === 0) {
					// Só ia buscar planos: login falho vira aviso, não falha da rodada.
					messages.push(`Planos não sincronizados: ${(error as Error).message}`);
					console.warn('[plans] não foi possível logar no EVO para buscar os planos:', error);
					continue;
				}
				failedUnits += 1;
				messages.push(`Unidade "${unit || '(única)'}": ${(error as Error).message}`);
				console.error(`[check] não foi possível logar na unidade "${unit}":`, error);
				continue; // vendas dessa unidade ficam como estão e voltam amanhã
			}

			if (plansPending) {
				plansPending = false;
				const warning = await syncPlans(session, args.dryRun);
				if (warning) messages.push(warning);
			}
			if (unitSales.length === 0) {
				await session.close();
				continue;
			}

			// Um relatório só cobrindo da venda mais antiga (menos a folga) até hoje.
			let report: EvoReportRow[] | null = null;
			const oldest = Math.min(...unitSales.map((sale) => new Date(sale.created_at).getTime()));
			try {
				report = await session.salesReport(new Date(oldest - env.lookbackDays * DAY_MS), new Date());
			} catch (error) {
				messages.push(`Relatório Gerencial › Vendas indisponível: ${(error as Error).message}`);
				console.warn('[check] relatório Gerencial › Vendas indisponível; seguindo só com a busca de clientes:', error);
			}

			try {
				for (const sale of unitSales) {
					const now = new Date();
					try {
						const decision = await checkSale(session, sale, usedEvoSaleIds, report, now);
						if (decision.evoSaleId) usedEvoSaleIds.add(decision.evoSaleId);
						summary[decision.status as keyof typeof summary] += 1;
						console.info(
							`[check] ${sale.id} ${new Date(sale.created_at).toLocaleDateString('pt-BR', { timeZone: env.timeZone })} ` +
								`${leadFullName({ name: sale.lead_name, surname: sale.lead_surname })} [${sale.seller_name ?? '?'}] ` +
								`(${sale.label_snapshot}, ${(sale.amount_cents / 100).toFixed(2)}): ` +
								`${sale.payment_status} → ${decision.status} — ${decision.note}`
						);
						if (!args.dryRun) await saveSaleCheck(sale.id, decision);
					} catch (error) {
						summary.erros += 1;
						if (summary.erros === 1) messages.push(`Erro conferindo venda: ${(error as Error).message}`);
						console.error(`[check] erro conferindo a venda ${sale.id}; status mantido:`, error);
					}
				}
			} finally {
				await session.close();
			}
		}
	} finally {
		await browser?.close().catch(() => undefined);
	}

	console.info(`[check] resumo: ${JSON.stringify({ ...summary, unidadesComFalha: failedUnits })}`);
	Object.assign(outcome, {
		paid: summary.PAGO,
		pending: summary.PAGAMENTO_PENDENTE,
		notPaid: summary.NAO_PAGO,
		errors: summary.erros,
		failedUnits,
		message: messages.length ? messages.join(' | ') : null,
		exitCode: failedUnits > 0 || summary.erros > 0 ? 1 : 0
	});
}

main()
	.then((code) => {
		process.exitCode = code;
	})
	.catch((error) => {
		console.error('[check] falha ao registrar a execução:', error);
		process.exitCode = 1;
	})
	.finally(closeDb);
