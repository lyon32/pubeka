import { describe, expect, it } from 'vitest';
import { needsFxRates, priceView, pricingFor, type RateRow } from './price';

const NOW = new Date('2026-12-27T12:00:00.000Z');
const fresh = '2026-12-27T08:00:00.000Z';
const stale = '2026-12-20T08:00:00.000Z';
const row = (quote: string, rate: number, fetched_at = fresh): RateRow => ({
  quote,
  rate,
  fetched_at,
  provider_updated_at: null,
});

describe('EC-PAY-10 : XAF et XOF', () => {
  it('XAF : rien à montrer en plus du FCFA', () => {
    expect(priceView(5000, pricingFor('XAF', [], NOW))).toEqual({ xaf: 5000, local: null });
  });
  it('XOF : même montant, converted faux, même si deux taux différents sont fournis', () => {
    const rates = [row('XAF', 600), row('XOF', 700)];
    expect(priceView(5000, pricingFor('XOF', rates, NOW))).toEqual({
      xaf: 5000,
      local: { amount_minor: 5000, currency: 'XOF', converted: false },
    });
  });
});

describe('prix local converti (taux frais seulement)', () => {
  it('convertit par le dollar, entiers, unités mineures de la monnaie (GHS : 2 décimales)', () => {
    // 5 000 FCFA à 600 XAF/$ = 8,33 $ ; à 15 GHS/$ = 125,00 GHS = 12 500 pesewas
    const pricing = pricingFor('GHS', [row('XAF', 600), row('GHS', 15)], NOW);
    expect(priceView(5000, pricing)).toEqual({
      xaf: 5000,
      local: { amount_minor: 12500, currency: 'GHS', converted: true },
    });
  });
  it('prend le taux le plus récent de chaque monnaie', () => {
    const rates = [row('XAF', 1, stale), row('XAF', 600), row('GHS', 15)];
    expect(pricingFor('GHS', rates, NOW).kind).toBe('converted');
  });
  it('taux absent ou périmé : aucun prix local, jamais un taux inventé', () => {
    expect(pricingFor('GHS', [row('GHS', 15)], NOW).kind).toBe('none');
    expect(pricingFor('GHS', [row('XAF', 600)], NOW).kind).toBe('none');
    expect(pricingFor('GHS', [row('XAF', 600), row('GHS', 15, stale)], NOW).kind).toBe('none');
    expect(pricingFor('GHS', [row('XAF', 600, stale), row('GHS', 15)], NOW).kind).toBe('none');
  });
  it('dollar ou monnaie inconnue : aucun prix local', () => {
    expect(pricingFor('USD', [row('XAF', 600)], NOW).kind).toBe('none');
    expect(pricingFor('ZZZ', [row('XAF', 600), row('ZZZ', 2)], NOW).kind).toBe('none');
  });
});

describe('needsFxRates', () => {
  it('seulement pour une monnaie connue autre que le FCFA et le dollar', () => {
    expect(needsFxRates('GHS')).toBe(true);
    for (const c of ['USD', 'XAF', 'XOF', 'ZZZ']) expect(needsFxRates(c)).toBe(false);
  });
});
