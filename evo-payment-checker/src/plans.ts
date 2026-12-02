/**
 * Planos novos do EVO → `outcome_types` do tracker. Puro (testado em plans.test.ts).
 *
 * O rótulo segue `back/src/domain/planLabel.ts` (o mesmo do botão "Atualizar
 * planos" do atendimento): "NOME · R$ valor", com o valor dobrado nos planos
 * recorrentes. A imagem do job não leva o código do back, por isso a cópia.
 */
import type { EvoContrato } from './evo-session.ts';

export type NewPlan = { label: string; valueCents: number; idContrato: number; contrato: string };

const VALUE_SUFFIX = /\s*[-·]?\s*R\$\s*\d{1,3}(?:\.\d{3})*,\d{2}\s*$/;

/**
 * Nome do plano sem o sufixo de valor, para comparar. Compara pelo nome e não
 * pelo rótulo inteiro: o valor de `venda/preparacao` nem sempre é o que a tela
 * mostrava quando o plano foi importado (promoções de primeira mensalidade),
 * e comparar com o valor criaria duplicatas do mesmo plano.
 */
export function planKey(label: string): string {
	return label
		.replace(VALUE_SUFFIX, '')
		.normalize('NFC')
		.replace(/\s+/g, ' ')
		.trim()
		.toLowerCase();
}

export function isRecorrente(label: string): boolean {
	return label
		.normalize('NFD')
		.replace(/[̀-ͯ]/g, '')
		.toLowerCase()
		.includes('recorrente');
}

export function formatBRL(valueCents: number): string {
	return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })
		.format(valueCents / 100)
		.replace(/ /g, ' ');
}

export function planFromContrato(contrato: EvoContrato): NewPlan | null {
	const nome = contrato.dsContrato?.replace(/\s+/g, ' ').trim();
	if (!nome || nome.length < 2 || contrato.flInativo) return null;
	const baseCents = Math.round(Number(contrato.valorContrato ?? 0) * 100);
	if (!Number.isFinite(baseCents) || baseCents < 0) return null;
	const valueCents = isRecorrente(nome) ? baseCents * 2 : baseCents;
	return {
		label: `${nome.replace(VALUE_SUFFIX, '')} · ${formatBRL(valueCents)}`,
		valueCents,
		idContrato: contrato.idContrato,
		contrato: nome
	};
}

/** Contratos do EVO que ainda não existem (pelo nome) entre os planos do tracker — ativos ou não. */
export function newPlans(contratos: EvoContrato[], existingLabels: string[]): NewPlan[] {
	const seen = new Set(existingLabels.map(planKey));
	const result: NewPlan[] = [];
	for (const contrato of contratos) {
		const plan = planFromContrato(contrato);
		if (!plan) continue;
		const key = planKey(plan.label);
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(plan);
	}
	return result;
}
