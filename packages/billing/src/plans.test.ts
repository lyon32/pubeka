import { describe, expect, it } from 'vitest';
import { billingMonthAt } from './billing-month';
import { creditsAmountXaf, sameCfaValue, upgradeQuote, type PlanPrice } from './plans';

const starter: PlanPrice = { code: 'starter', price_xaf: 5000, monthly_credits: 10 };
const pro: PlanPrice = { code: 'pro', price_xaf: 12000, monthly_credits: 15 };
const business: PlanPrice = { code: 'business', price_xaf: 25000, monthly_credits: 30 };
const period = { period_end: '2027-01-31T10:00:00.000Z' };

describe('upgradeQuote : valeurs fixes (plans-et-credits §1)', () => {
  it('Starter vers Pro : 7 000 XAF et +5 crédits, même fin de période', () => {
    expect(upgradeQuote(starter, pro, period)).toEqual({
      amount_xaf: 7000,
      extra_credits: 5,
      keeps_period_end: true,
    });
  });
  it('Pro vers Business : 13 000 XAF et +15 crédits', () => {
    expect(upgradeQuote(pro, business, period)).toMatchObject({
      amount_xaf: 13000,
      extra_credits: 15,
    });
  });
  it('Starter vers Business : 20 000 XAF et +20 crédits', () => {
    expect(upgradeQuote(starter, business, period)).toMatchObject({
      amount_xaf: 20000,
      extra_credits: 20,
    });
  });
  it('refuse une cible égale ou moins chère', () => {
    expect(() => upgradeQuote(pro, pro, period)).toThrow(RangeError);
    expect(() => upgradeQuote(business, starter, period)).toThrow(RangeError);
  });
  it('refuse une fin de période illisible', () => {
    expect(() => upgradeQuote(starter, pro, { period_end: 'x' })).toThrow(RangeError);
  });
  it('refuse un prix ou des crédits invalides', () => {
    expect(() => upgradeQuote(starter, { ...pro, price_xaf: 1.5 }, period)).toThrow(RangeError);
    expect(() => upgradeQuote(starter, { ...pro, monthly_credits: -1 }, period)).toThrow(
      RangeError,
    );
  });
  it('ne rend jamais des crédits négatifs si la formule chère donne moins de crédits', () => {
    expect(upgradeQuote(starter, { ...pro, monthly_credits: 3 }, period).extra_credits).toBe(0);
  });
});

describe('creditsAmountXaf', () => {
  it('multiplie en entiers', () => {
    expect(creditsAmountXaf(1, 500)).toBe(500);
    expect(creditsAmountXaf(1000, 500)).toBe(500000);
  });
  it('refuse une quantité hors de 1 à 1000 ou non entière', () => {
    for (const q of [0, 1001, -1, 1.5, Number.NaN])
      expect(() => creditsAmountXaf(q, 500)).toThrow(RangeError);
  });
  it('refuse un prix du crédit invalide', () => {
    for (const p of [0, -5, 2.5]) expect(() => creditsAmountXaf(2, p)).toThrow(RangeError);
  });
});

describe('EC-PAY-10 : parité XAF et XOF', () => {
  it('les deux francs CFA ont la même valeur, sans taux', () => {
    expect(sameCfaValue('XAF', 'XOF')).toBe(true);
    expect(sameCfaValue('XOF', 'XAF')).toBe(true);
    expect(sameCfaValue('XAF', 'XAF')).toBe(true);
  });
  it('ne mélange pas avec une autre monnaie', () => {
    expect(sameCfaValue('XAF', 'USD')).toBe(false);
    expect(sameCfaValue('GHS', 'XOF')).toBe(false);
  });
});

const iso = (d: Date): string => d.toISOString();

describe('EC-PAY-09 : billingMonthAt', () => {
  const anchor = new Date('2026-01-31T10:30:15.123Z');
  it('31/01 → 28/02 → 31/03 → 30/04, toujours depuis l’ancre', () => {
    expect(iso(billingMonthAt(anchor, new Date('2026-02-10T00:00:00Z')).start)).toBe(
      '2026-01-31T10:30:15.123Z',
    );
    expect(iso(billingMonthAt(anchor, new Date('2026-02-10T00:00:00Z')).end)).toBe(
      '2026-02-28T10:30:15.123Z',
    );
    expect(iso(billingMonthAt(anchor, new Date('2026-03-01T00:00:00Z')).end)).toBe(
      '2026-03-31T10:30:15.123Z',
    );
    expect(iso(billingMonthAt(anchor, new Date('2026-04-05T00:00:00Z')).start)).toBe(
      '2026-03-31T10:30:15.123Z',
    );
    expect(iso(billingMonthAt(anchor, new Date('2026-04-05T00:00:00Z')).end)).toBe(
      '2026-04-30T10:30:15.123Z',
    );
  });
  it('année bissextile : le 29 février', () => {
    expect(
      iso(billingMonthAt(new Date('2027-12-31T00:00:00Z'), new Date('2028-02-15T00:00:00Z')).start),
    ).toBe('2028-01-31T00:00:00.000Z');
    expect(
      iso(billingMonthAt(new Date('2027-12-31T00:00:00Z'), new Date('2028-02-15T00:00:00Z')).end),
    ).toBe('2028-02-29T00:00:00.000Z');
  });
  it('à la milliseconde exacte de la fin, on est dans le mois suivant', () => {
    const m = billingMonthAt(anchor, new Date('2026-02-28T10:30:15.123Z'));
    expect(iso(m.start)).toBe('2026-02-28T10:30:15.123Z');
    expect(iso(billingMonthAt(anchor, new Date('2026-02-28T10:30:15.122Z')).start)).toBe(
      '2026-01-31T10:30:15.123Z',
    );
  });
  it('avant l’ancre : le premier mois ; passage d’année', () => {
    expect(iso(billingMonthAt(anchor, new Date('2025-06-01T00:00:00Z')).start)).toBe(
      '2026-01-31T10:30:15.123Z',
    );
    expect(
      iso(billingMonthAt(new Date('2026-11-15T00:00:00Z'), new Date('2027-01-20T00:00:00Z')).start),
    ).toBe('2027-01-15T00:00:00.000Z');
  });
  it('refuse une date illisible', () => {
    expect(() => billingMonthAt(new Date('x'), new Date())).toThrow(RangeError);
    expect(() => billingMonthAt(new Date(), new Date('x'))).toThrow(RangeError);
  });
});
