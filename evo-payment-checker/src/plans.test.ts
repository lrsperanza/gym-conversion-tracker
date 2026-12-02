import { describe, expect, test } from 'bun:test';
import type { EvoContrato } from './evo-session.ts';
import { newPlans, planFromContrato, planKey } from './plans.ts';

const c = (idContrato: number, dsContrato: string, valorContrato: number, extra: Partial<EvoContrato> = {}): EvoContrato => ({
	idContrato,
	dsContrato,
	valorContrato,
	...extra
});

describe('planFromContrato', () => {
	test('mensal: rótulo com valor do contrato', () => {
		expect(planFromContrato(c(1, 'PLANO PRIME MENSAL TODAS UNIDADES 169,90 2026', 169.9))).toMatchObject({
			label: 'PLANO PRIME MENSAL TODAS UNIDADES 169,90 2026 · R$ 169,90',
			valueCents: 16990
		});
	});

	test('recorrente: valor dobrado, como no back', () => {
		expect(planFromContrato(c(2, 'PLANO RECORRENTE 2027 - EXCLUSIVO UNIDADE ', 139.9))).toMatchObject({
			label: 'PLANO RECORRENTE 2027 - EXCLUSIVO UNIDADE · R$ 279,80',
			valueCents: 27980
		});
	});

	test('acentos no "recorrente" e espaços extras', () => {
		expect(planFromContrato(c(3, 'PLANO  RECORRÊNTE  X', 10))?.label).toBe('PLANO RECORRÊNTE X · R$ 20,00');
	});

	test('contrato zero (TotalPass) entra; inativo e sem nome não', () => {
		expect(planFromContrato(c(4, 'CONTRATO WELLHUB', 0))?.valueCents).toBe(0);
		expect(planFromContrato(c(5, 'PLANO VELHO', 99, { flInativo: true }))).toBeNull();
		expect(planFromContrato(c(6, '  ', 99))).toBeNull();
	});
});

describe('newPlans', () => {
	const existing = [
		'PLANO ESPECIAL EX ALUNOS RECORRENTE EXCLUSIVO UNIDADE · R$ 39,80',
		'PLANO ESPECIAL ANUAL EXCLUSIVO UNIDADE 99,90 2025 (online) · R$ 1.198,80',
		'CONTRATO TOTALPASS · R$ 0,00',
		'Plano mensal'
	];

	test('compara pelo nome, não pelo valor', () => {
		const result = newPlans(
			[
				c(1, 'PLANO ESPECIAL EX ALUNOS RECORRENTE EXCLUSIVO UNIDADE', 129.9),
				c(2, 'PLANO ESPECIAL ANUAL EXCLUSIVO UNIDADE 99,90 2025  (online) ', 1198.8),
				c(3, 'CONTRATO TOTALPASS ', 0),
				c(4, 'PLANO RECORRENTE UNIVERSITÁRIOS - EXCLUSIVO UNIDADE 2026', 109.9)
			],
			existing
		);
		expect(result.map((plan) => plan.label)).toEqual([
			'PLANO RECORRENTE UNIVERSITÁRIOS - EXCLUSIVO UNIDADE 2026 · R$ 219,80'
		]);
	});

	test('não repete o mesmo nome vindo duas vezes do EVO', () => {
		expect(newPlans([c(1, 'PLANO X', 10), c(2, 'plano x', 10)], [])).toHaveLength(1);
	});

	test('planKey ignora sufixo de valor e caixa', () => {
		expect(planKey('Diária · R$ 40,00')).toBe(planKey('DIÁRIA'));
	});
});
