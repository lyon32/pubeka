// Modèle de vue de `/abonnement` (S24) : l'état, les prix, les limites, les libellés. Aucune valeur métier n'est codée en dur ici.
import { formatXaf } from '@pubeka/ui';
import { describe, expect, it } from 'vitest';
import type { Billing, BillingPlan } from './api';
import {
  billingState,
  canStartTrial,
  formatLongDate,
  formatShortDate,
  includedFeatures,
  lastUsableDay,
  ledgerLabelKey,
  meters,
  planAction,
  upgradeOffer,
  waitsForPeriodEnd,
  priceText,
  signedAmount,
} from './billing-model';

const NOW = new Date('2027-01-10T12:00:00.000Z');
const XAF = { xaf: 13000, local: null };

function plan(code: BillingPlan['code'], features: Record<string, boolean> = {}): BillingPlan {
  return {
    code,
    price: XAF,
    monthly_credits: 15,
    campaigns_per_period: 5,
    max_pages: 3,
    max_members: 2,
    features,
    upgrade: null,
  };
}

function billing(over: Partial<Billing> = {}): Billing {
  return {
    plan: null,
    status: null,
    period_start: null,
    period_end: null,
    grace_until: null,
    can_subscribe: true,
    trial: { available: true, campaigns: 1, visuals: 3, days: 7 },
    credits: { monthly: 0, bonus: 0, purchased: 0, total: 0 },
    credits_expire_at: null,
    credit_price: { xaf: 1000, local: null },
    quotas: {},
    plans: [plan('starter'), plan('pro'), plan('business')],
    fx_attribution: false,
    ...over,
  };
}

describe('état affiché (APPFLOW §15)', () => {
  it('aucun abonnement', () => {
    expect(billingState(billing(), 'active', NOW)).toBe('none');
  });
  it('essai en cours, puis terminé (date passée, statut, ou espace verrouillé)', () => {
    const trial = billing({
      plan: 'trial',
      status: 'trialing',
      period_end: '2027-01-15T00:00:00.000Z',
    });
    expect(billingState(trial, 'active', NOW)).toBe('trial');
    expect(billingState({ ...trial, period_end: '2027-01-09T00:00:00.000Z' }, 'active', NOW)).toBe(
      'trial_ended',
    );
    expect(billingState({ ...trial, status: 'canceled' }, 'active', NOW)).toBe('trial_ended');
    expect(billingState(trial, 'locked', NOW)).toBe('trial_ended');
  });
  it('formule active, grâce, lecture seule, terminée', () => {
    const paid = billing({ plan: 'pro', status: 'active' });
    expect(billingState(paid, 'active', NOW)).toBe('active');
    expect(billingState({ ...paid, status: 'grace' }, 'grace', NOW)).toBe('grace');
    expect(billingState({ ...paid, status: 'read_only' }, 'read_only', NOW)).toBe('read_only');
    expect(billingState({ ...paid, status: 'canceled' }, 'locked', NOW)).toBe('canceled');
  });
  it('la suspension de l’administration passe avant tout', () => {
    expect(billingState(billing({ plan: 'pro', status: 'active' }), 'suspended', NOW)).toBe(
      'suspended',
    );
    expect(billingState(billing(), 'suspended', NOW)).toBe('suspended');
  });
});

describe('[Commencer mon essai]', () => {
  it('seulement si le serveur l’autorise ET si l’espace est actif', () => {
    expect(canStartTrial(billing(), 'active')).toBe(true);
    expect(canStartTrial(billing(), 'suspended')).toBe(false);
    expect(canStartTrial(billing(), 'locked')).toBe(false);
    expect(
      canStartTrial(
        billing({ trial: { available: false, campaigns: 1, visuals: 3, days: 7 } }),
        'active',
      ),
    ).toBe(false);
  });
});

describe('dates (UTC)', () => {
  it('JJ/MM en français, MM/JJ en anglais', () => {
    expect(formatShortDate('2027-01-05T23:30:00.000Z', 'fr')).toBe('05/01');
    expect(formatShortDate('2027-01-05T23:30:00.000Z', 'en')).toBe('01/05');
    expect(formatShortDate(null, 'fr')).toBe('');
    expect(formatShortDate('pas une date', 'fr')).toBe('');
  });
  it('jour et mois en toutes lettres', () => {
    expect(formatLongDate('2027-01-05T23:30:00.000Z', 'fr')).toBe('5 janvier');
    expect(formatLongDate('2027-01-05T23:30:00.000Z', 'en')).toBe('January 5');
    expect(formatLongDate('x', 'en')).toBe('');
  });
});

describe('prix : FCFA facturé, équivalent local seulement s’il existe (EC-PAY-10)', () => {
  it('FCFA seul quand local est nul (taux absent, dollar, FCFA)', () => {
    expect(priceText(XAF, 'fr')).toEqual({
      main: formatXaf(13000, 'fr'),
      billed: null,
      converted: false,
    });
  });
  it('XOF : même montant, aucune conversion affichée', () => {
    const text = priceText(
      { xaf: 13000, local: { amount_minor: 13000, currency: 'XOF', converted: false } },
      'fr',
    );
    expect(text.converted).toBe(false);
    expect(text.billed).toBeNull();
  });
  it('monnaie convertie : la monnaie du client en grand, le FCFA facturé dessous', () => {
    const text = priceText(
      { xaf: 13000, local: { amount_minor: 3300, currency: 'GHS', converted: true } },
      'en',
    );
    expect(text.converted).toBe(true);
    expect(text.main).toContain('33.00');
    expect(text.billed).toBe(formatXaf(13000, 'en'));
  });
});

describe('limites', () => {
  it('utilisées sur la limite, plafonnées à 100 %, une limite absente n’est pas montrée', () => {
    const rows = meters({
      campaigns_used: 1,
      campaigns_limit: 2,
      pages_active: 3,
      pages_limit: 3,
      members: 1,
    });
    expect(rows.map((r) => [r.key, r.percent, r.full])).toEqual([
      ['campaigns', 50, false],
      ['pages', 100, true],
    ]);
  });
  it('limite 0 (aucun essai ni formule) : barre vide, pas « limite atteinte », pas de division par zéro', () => {
    expect(meters({ campaigns_used: 0, campaigns_limit: 0 })).toEqual([
      { key: 'campaigns', used: 0, limit: 0, percent: 0, full: false },
    ]);
    // Une limite exacte reste atteinte : 1 sur 1.
    expect(meters({ members: 1, members_limit: 1 })[0]).toMatchObject({ percent: 100, full: true });
  });
  it('dépassement : jamais plus de 100 %', () => {
    expect(meters({ members: 5, members_limit: 2 })[0]?.percent).toBe(100);
  });
});

describe('boutons des formules (aucun paiement d’avance)', () => {
  const UPGRADE = {
    amount: { xaf: 7000, local: null },
    savings: { xaf: 5000, local: null },
    extra_credits: 5,
    credits_now: 6,
    credits_after: 11,
    next_month_credits: 15,
    period_end: '2027-02-06T00:00:00.000Z',
  };
  const inPeriod = billing({ plan: 'starter', status: 'active', can_subscribe: false });
  const higher = { ...plan('pro'), upgrade: UPGRADE };

  it('sans formule payée : Payer partout', () => {
    expect(planAction(plan('pro'), billing(), 'none')).toBe('pay');
    expect(planAction(plan('starter'), billing(), 'canceled')).toBe('pay');
  });
  it('TR-PAY-08 : pendant une période payée, la montée seule : rien sur la même formule ni sur une moins chère', () => {
    expect(planAction(higher, inPeriod, 'active')).toBe('upgrade');
    expect(planAction(plan('starter'), inPeriod, 'active')).toBeNull();
    expect(planAction(plan('pro'), { ...inPeriod, plan: 'pro' }, 'active')).toBeNull();
    expect(planAction(plan('starter'), { ...inPeriod, plan: 'pro' }, 'active')).toBeNull();
  });
  it('période payée dont la fin dépasse le mois (le serveur ne propose pas la montée) : aucun bouton', () => {
    expect(planAction(plan('pro'), inPeriod, 'active')).toBeNull();
  });
  it('en grâce (période finie), la formule en cours se paie : renouvellement', () => {
    const grace = billing({ plan: 'pro', status: 'grace', can_subscribe: true });
    expect(planAction(plan('pro'), grace, 'grace')).toBe('pay');
    expect(planAction(plan('starter'), grace, 'grace')).toBe('pay');
  });
  it('pendant l’essai : Payer, et une montée envoyée par erreur n’est JAMAIS proposée', () => {
    const trial = billing({ plan: 'trial', status: 'trialing' });
    expect(planAction(higher, trial, 'trial')).toBe('pay');
    expect(upgradeOffer(higher, 'trial')).toBeNull();
  });
  it('abonnement terminé, en grâce ou verrouillé : jamais de montée affichée', () => {
    for (const state of ['canceled', 'grace', 'trial_ended', 'none', 'suspended'] as const) {
      expect(upgradeOffer(higher, state)).toBeNull();
    }
    expect(upgradeOffer(higher, 'active')).toBe(UPGRADE);
  });
  it('on dit « tu pourras choisir le … » seulement pendant une période payée', () => {
    expect(waitsForPeriodEnd(inPeriod, 'active')).toBe(true);
    expect(waitsForPeriodEnd(billing(), 'none')).toBe(false);
    expect(waitsForPeriodEnd({ ...inPeriod, can_subscribe: true }, 'active')).toBe(false);
  });
});

describe('contenu des formules', () => {
  it('seules les options vraies et connues sont listées', () => {
    expect(
      includedFeatures(plan('pro', { optimizer: true, pdf_export: false, inconnue: true })),
    ).toEqual(['optimizer']);
  });
});

describe('mouvements de crédits', () => {
  it('le libellé vient de `kind`, jamais de `reason`', () => {
    expect(ledgerLabelKey({ kind: 'consume' })).toBe('ledger.kind.consume');
  });
  it('signe explicite, vrai moins', () => {
    expect(signedAmount(5, 'fr')).toBe('+5');
    expect(signedAmount(-3, 'en')).toBe('\u22123');
    expect(signedAmount(0, 'fr')).toBe('0');
    expect(signedAmount(-1200, 'en')).toBe('\u22121,200');
  });
});

describe('dernier jour utilisable (UTC) : une seule date lue partout', () => {
  it('échéance à minuit UTC (borne exclusive) : la veille', () => {
    const last = lastUsableDay('2027-01-24T00:00:00.000Z');
    expect(formatLongDate(last, 'fr')).toBe('23 janvier');
    expect(formatShortDate(last, 'fr')).toBe('23/01');
    expect(formatLongDate(last, 'en')).toBe('January 23');
  });
  it('échéance en milieu de journée : le même jour', () => {
    const last = lastUsableDay('2027-01-24T12:30:00.000Z');
    expect(formatLongDate(last, 'fr')).toBe('24 janvier');
    expect(formatShortDate(last, 'fr')).toBe('24/01');
  });
  it('une seconde après minuit : encore ce jour', () => {
    expect(formatLongDate(lastUsableDay('2027-01-24T00:00:01.000Z'), 'fr')).toBe('24 janvier');
  });
  it('null et date illisible restent vides', () => {
    expect(lastUsableDay(null)).toBeNull();
    expect(lastUsableDay('x')).toBeNull();
  });
});
