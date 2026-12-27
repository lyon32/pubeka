import { describe, expect, it } from 'vitest';
import { AppError } from '@pubeka/contracts';
import { FakeClient } from '../fake-client.test-helper';
import { memberCtx, ok } from '../meta/meta.test-helper';
import { checkoutAmount, checkoutRequestSchema } from './checkout-amount';

const PLANS = ok([
  {
    code: 'starter',
    price_xaf: 5000,
    monthly_credits: 10,
    campaigns_per_period: 2,
    max_pages: 1,
    max_members: 1,
    features: {},
  },
  {
    code: 'pro',
    price_xaf: 12000,
    monthly_credits: 15,
    campaigns_per_period: 5,
    max_pages: 3,
    max_members: 2,
    features: {},
  },
  {
    code: 'business',
    price_xaf: 25000,
    monthly_credits: 30,
    campaigns_per_period: 20,
    max_pages: 10,
    max_members: 5,
    features: {},
  },
]);
const SETTINGS = ok([
  { credit_price_xaf: 1000, trial_campaigns: 1, trial_visuals: 3, trial_days: 7 },
]);
const sub = (over: object = {}) =>
  ok([
    {
      plan_code: 'starter',
      status: 'active',
      period_start: '2026-10-01T09:00:00.000Z',
      period_end: '2026-11-01T09:00:00.000Z',
      ...over,
    },
  ]);

function ctxWith(...replies: ReturnType<typeof ok>[]) {
  const svc = new FakeClient().reply(...replies);
  return { ctx: memberCtx(new FakeClient(), svc), svc };
}

async function codeOf(promise: Promise<unknown>): Promise<AppError> {
  const error = await promise.catch((e: unknown) => e);
  if (!(error instanceof AppError)) throw new Error('AppError attendue');
  return error;
}

describe('TR-SEC-05 : le montant d’un paiement vient du serveur, jamais du navigateur', () => {
  it('formule : le prix de la formule en base', async () => {
    const { ctx } = ctxWith(PLANS);
    expect(await checkoutAmount(ctx, { purpose: 'subscription', plan_code: 'pro' })).toEqual({
      purpose: 'subscription',
      planCode: 'pro',
      creditsQty: null,
      amountXaf: 12000,
      periodEnd: null,
    });
  });

  it('TR-PAY-08 : montée de Starter vers Pro, la différence 7 000, fin de période gardée', async () => {
    const { ctx } = ctxWith(sub(), PLANS);
    expect(await checkoutAmount(ctx, { purpose: 'upgrade', plan_code: 'pro' })).toEqual({
      purpose: 'upgrade',
      planCode: 'pro',
      creditsQty: null,
      amountXaf: 7000,
      periodEnd: '2026-11-01T09:00:00.000Z',
    });
  });

  it('crédits : quantité fois le prix du crédit en base', async () => {
    const { ctx } = ctxWith(SETTINGS);
    expect(await checkoutAmount(ctx, { purpose: 'credits', credits_qty: 20 })).toMatchObject({
      purpose: 'credits',
      planCode: null,
      creditsQty: 20,
      amountXaf: 20000,
    });
  });

  it('montée sans abonnement payé en cours : conflit no_subscription (essai, fin, aucun)', async () => {
    for (const row of [
      ok([]),
      sub({ status: 'trialing' }),
      sub({ period_end: '2026-10-01T09:00:00.000Z' }),
      sub({ period_start: '2026-10-20T09:00:00.000Z' }),
    ]) {
      const { ctx } = ctxWith(row, PLANS);
      const error = await codeOf(checkoutAmount(ctx, { purpose: 'upgrade', plan_code: 'pro' }));
      expect(error).toMatchObject({
        code: 'conflict',
        opts: { meta: { reason: 'no_subscription' } },
      });
    }
  });

  it('montée vers la même formule ou une moins chère : conflit not_higher_plan', async () => {
    for (const plan_code of ['starter'] as const) {
      const { ctx } = ctxWith(sub(), PLANS);
      const error = await codeOf(checkoutAmount(ctx, { purpose: 'upgrade', plan_code }));
      expect(error).toMatchObject({
        code: 'conflict',
        opts: { meta: { reason: 'not_higher_plan' } },
      });
    }
  });

  it('formule inconnue ou inactive : validation_failed sur plan_code', async () => {
    const { ctx } = ctxWith(ok([]));
    const error = await codeOf(checkoutAmount(ctx, { purpose: 'subscription', plan_code: 'pro' }));
    expect(error).toMatchObject({ code: 'validation_failed' });
    expect(error.opts.errors?.[0]?.field).toBe('plan_code');
  });
});

describe('TR-SEC-05 : la demande de paiement, schéma strict', () => {
  const accepted = [
    { purpose: 'subscription', plan_code: 'starter' },
    { purpose: 'upgrade', plan_code: 'business' },
    { purpose: 'credits', credits_qty: 1 },
    { purpose: 'credits', credits_qty: 1000 },
  ];
  it.each(accepted)('accepte %j', (body) => {
    expect(checkoutRequestSchema.safeParse(body).success).toBe(true);
  });

  const refused: [string, unknown][] = [
    ['aucun objet', {}],
    ['objet inconnu', { purpose: 'refund' }],
    ['un prix envoyé par le navigateur', { purpose: 'credits', credits_qty: 2, amount_xaf: 1 }],
    [
      'des frais envoyés par le navigateur',
      { purpose: 'subscription', plan_code: 'pro', fees_xaf: 0 },
    ],
    ['formule absente', { purpose: 'subscription' }],
    ['formule inconnue', { purpose: 'upgrade', plan_code: 'gold' }],
    ['quantité avec une formule', { purpose: 'subscription', plan_code: 'pro', credits_qty: 3 }],
    ['formule avec des crédits', { purpose: 'credits', credits_qty: 3, plan_code: 'pro' }],
    ['quantité nulle', { purpose: 'credits', credits_qty: 0 }],
    ['quantité trop grande', { purpose: 'credits', credits_qty: 1001 }],
    ['quantité décimale', { purpose: 'credits', credits_qty: 1.5 }],
    ['quantité en texte', { purpose: 'credits', credits_qty: '5' }],
  ];
  it.each(refused)('refuse : %s', (_name, body) => {
    expect(checkoutRequestSchema.safeParse(body).success).toBe(false);
  });
});
