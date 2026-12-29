import { FakeSaspay, SaspayError, type SaspayPort } from '@pubeka/billing';
import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import { FakeClient } from '../fake-client.test-helper';
import { memberCtx, NOW, ok, WS } from '../meta/meta.test-helper';
import { checkoutRequestSchema, type CheckoutRequest } from './checkout-amount';
import { createCheckout } from './create-checkout';
import { confirmation, KEY, OLD, PAY, reservation, testDeps } from './payment.test-helper';

const SETTINGS = ok([
  { credit_price_xaf: 1000, trial_campaigns: 1, trial_visuals: 3, trial_days: 7 },
]);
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
]);
const PROFILE = ok([{ first_name: 'Awa', last_name: 'Sossou' }]);
const sub = (periodEnd = '2026-10-31T09:00:00.000Z') =>
  ok([
    {
      plan_code: 'starter',
      status: 'active',
      period_start: '2026-10-01T09:00:00.000Z',
      period_end: periodEnd,
    },
  ]);
const HOUR = 3600 * 1000;

const PAGES = (n: number) => ok(Array.from({ length: n }, (_, i) => ({ id: `page-${String(i)}` })));
const MEMBERS = (n: number) =>
  ok(Array.from({ length: n }, (_, i) => ({ profile_id: `member-${String(i)}` })));
const ONE_PAGE = PAGES(1);
const ONE_MEMBER = MEMBERS(1);
const PAGE_A = 'a1111111-1111-4111-8111-111111111111';
const MEMBER_A = 'b2222222-2222-4222-8222-222222222222';
const starterPlan = { purpose: 'subscription', plan_code: 'starter' } as const;

const credits20 = { purpose: 'credits', credits_qty: 20 } as const;
const proPlan = { purpose: 'subscription', plan_code: 'pro' } as const;

function run(
  request: CheckoutRequest,
  svc: FakeClient,
  over: {
    fake?: FakeSaspay;
    port?: SaspayPort;
    role?: 'owner' | 'editor' | 'viewer';
    access?: 'active' | 'suspended';
  } = {},
) {
  const fake = over.fake ?? new FakeSaspay({ now: () => NOW });
  const deps = testDeps(over.port ?? fake);
  const ctx = memberCtx(new FakeClient(), svc, over.role ?? 'owner', over.access ?? 'active');
  return { fake, deps, result: createCheckout(ctx, deps, request, KEY) };
}
const argsOf = (svc: FakeClient, target: string): unknown =>
  svc.calls.find((c) => c.target === target)?.ops.find(([op]) => op === 'args')?.[1];
const names = (svc: FakeClient): string[] => svc.calls.map((c) => c.target);
async function errorOf(promise: Promise<unknown>): Promise<AppError> {
  const error = await promise.catch((e: unknown) => e);
  if (!(error instanceof AppError)) throw new Error('AppError attendue');
  return error;
}

describe('TR-SEC-05 : créer une session de paiement', () => {
  it('crédits : le prix vient du serveur, la session est créée UNE fois, au bon montant, avec le retour vers l’écran de vérification', async () => {
    const svc = new FakeClient().reply(SETTINGS, reservation(), PROFILE, ok(true));
    const { fake, result } = run(credits20, svc);
    const { created, checkout } = await result;
    expect(created).toBe(true);
    expect(checkout).toMatchObject({ payment_id: PAY, amount_xaf: 20000 });
    expect(checkout.checkout_url).toMatch(/^https:\/\/pay\.saspay\.test\/checkout\//);
    expect(argsOf(svc, 'rpc:reserve_checkout')).toEqual({
      p_workspace: WS,
      p_purpose: 'credits',
      p_amount_xaf: 20000,
      p_idempotency_key: KEY,
      p_at: NOW.toISOString(),
      p_credits_qty: 20,
    });
    const session = fake.sessions()[0];
    expect(fake.sessions()).toHaveLength(1);
    expect(session).toMatchObject({ amountXaf: 20000, status: 'PENDING' });
    expect(fake.calls.filter((c) => c.operation === 'createCheckout')).toHaveLength(1);
    // La session vit 24 h ; l'adresse et son échéance sont rangées en base.
    expect(session?.expiresAt?.getTime()).toBe(NOW.getTime() + 24 * HOUR);
    expect(argsOf(svc, 'rpc:attach_checkout')).toMatchObject({
      p_payment: PAY,
      p_checkout_id: session?.id,
      p_expires_at: new Date(NOW.getTime() + 24 * HOUR).toISOString(),
    });
  });

  it('formule : le prix de la formule en base ; la page SasPay porte la description et le retour avec le paiement', async () => {
    // prix, limites de la formule visée, Pages actives (1), membres (1) : rien à choisir
    const svc = new FakeClient().reply(
      PLANS,
      PLANS,
      ONE_PAGE,
      ONE_MEMBER,
      reservation(),
      PROFILE,
      ok(true),
    );
    const calls: unknown[] = [];
    const fake = new FakeSaspay({ now: () => NOW });
    const spy: SaspayPort = {
      createCheckout: (i) => {
        calls.push(i);
        return fake.createCheckout(i);
      },
      getCheckoutStatus: (id) => fake.getCheckoutStatus(id),
      verifyTransaction: (id) => fake.verifyTransaction(id),
      cancelCheckout: (id) => fake.cancelCheckout(id),
    };
    const { result } = run(proPlan, svc, { port: spy });
    expect((await result).checkout.amount_xaf).toBe(12000);
    expect(calls[0]).toMatchObject({
      amountXaf: 12000,
      description: 'Pubeka Pro, un mois',
      customerEmail: 'awa@example.com',
      customerName: 'Awa Sossou',
      returnUrl: `https://app.pubeka.test/abonnement/verification?payment=${PAY}`,
      paymentId: PAY,
    });
  });

  it('TR-PAY-08 : montée Starter vers Pro, 7 000, session jamais payable au-delà de la fin de l’abonnement', async () => {
    const periodEnd = '2026-10-14T15:00:00.000Z';
    const svc = new FakeClient().reply(sub(periodEnd), PLANS, reservation(), PROFILE, ok(true));
    const { fake, result } = run({ purpose: 'upgrade', plan_code: 'pro' }, svc);
    expect((await result).checkout.amount_xaf).toBe(7000);
    expect(argsOf(svc, 'rpc:reserve_checkout')).toMatchObject({
      p_purpose: 'upgrade',
      p_amount_xaf: 7000,
      p_plan_code: 'pro',
    });
    expect(fake.sessions()[0]?.expiresAt?.toISOString()).toBe(periodEnd);
  });

  it('seul le propriétaire paie ; un espace suspendu ne paie pas', async () => {
    for (const role of ['editor', 'viewer'] as const) {
      const svc = new FakeClient();
      expect(await errorOf(run(credits20, svc, { role }).result)).toMatchObject({
        code: 'role_insufficient',
      });
      expect(svc.calls).toHaveLength(0);
    }
    const svc = new FakeClient();
    expect(await errorOf(run(credits20, svc, { access: 'suspended' }).result)).toMatchObject({
      code: 'workspace_suspended',
    });
  });
});

describe('EC-PAY-01 : le résultat incertain d’une création n’est jamais relancé', () => {
  it.each(['created', 'lost'] as const)(
    'SasPay incertain (%s) : 502 payment_provider_error, une seule tentative, rien d’attaché',
    async (mode) => {
      const fake = new FakeSaspay({ now: () => NOW });
      fake.uncertainNextCreate(mode);
      const svc = new FakeClient().reply(SETTINGS, reservation(), PROFILE);
      const { result } = run(credits20, svc, { fake: fake });
      const error = await errorOf(result);
      expect(error).toMatchObject({ code: 'payment_provider_error', status: 502 });
      expect(fake.calls.filter((c) => c.operation === 'createCheckout')).toHaveLength(1);
      expect(names(svc)).not.toContain('rpc:attach_checkout');
    },
  );

  it('la personne réessaie : la demande existe sans adresse, une nouvelle session est ouverte et attachée', async () => {
    const svc = new FakeClient().reply(
      SETTINGS,
      reservation({ outcome: 'existing' }),
      PROFILE,
      ok(true),
    );
    const { fake, result } = run(credits20, svc);
    expect((await result).created).toBe(true);
    expect(fake.sessions()).toHaveLength(1);
  });

  it('refus de SasPay : 502 aussi, le code de SasPay n’est jamais montré', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    fake.rejectNextCreate('api_key_scope_forbidden');
    const svc = new FakeClient().reply(SETTINGS, reservation(), PROFILE);
    const error = await errorOf(run(credits20, svc, { fake: fake }).result);
    expect(error).toMatchObject({
      code: 'payment_provider_error',
      opts: { meta: { reason: 'rejected' } },
    });
    expect(JSON.stringify(error.opts.meta)).not.toContain('api_key_scope_forbidden');
  });
});

describe('EC-PAY-02 : une seule session en attente par objet', () => {
  const live = async (fake: FakeSaspay) =>
    fake.createCheckout({
      amountXaf: 20000,
      description: 'x',
      customerEmail: 'a@b.c',
      customerName: 'A',
      returnUrl: 'https://app.pubeka.test/x',
      expiresAt: new Date(NOW.getTime() + 24 * HOUR),
    });

  it('même demande déjà connue : la même session, sans appeler SasPay', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const { checkoutId, checkoutUrl } = await live(fake);
    const svc = new FakeClient().reply(
      SETTINGS,
      reservation({
        outcome: 'existing',
        checkout_id: checkoutId,
        checkout_url: checkoutUrl,
        checkout_expires_at: new Date(NOW.getTime() + HOUR).toISOString(),
      }),
    );
    const before = fake.calls.length;
    const { created, checkout } = await run(credits20, svc, { fake: fake }).result;
    expect(created).toBe(false);
    expect(checkout).toMatchObject({
      payment_id: PAY,
      checkout_url: checkoutUrl,
      amount_xaf: 20000,
    });
    expect(fake.calls).toHaveLength(before);
  });

  it('même demande rejouée mais déjà réglée, échouée ou expirée : conflit payment_not_pending', async () => {
    for (const status of ['succeeded', 'failed', 'expired', 'manual']) {
      const svc = new FakeClient().reply(
        SETTINGS,
        reservation({ outcome: 'existing', payment_status: status }),
      );
      expect(await errorOf(run(credits20, svc).result)).toMatchObject({
        code: 'conflict',
        opts: { meta: { reason: 'payment_not_pending' } },
      });
    }
  });

  it('même clé rejouée après l’expiration de la session : conflit checkout_expired, nouvelle clé à prendre', async () => {
    const svc = new FakeClient().reply(
      SETTINGS,
      reservation({
        outcome: 'existing',
        checkout_id: 's',
        checkout_url: 'https://pay.saspay.test/checkout/s',
        checkout_expires_at: new Date(NOW.getTime() - 1000).toISOString(),
      }),
    );
    expect(await errorOf(run(credits20, svc).result)).toMatchObject({
      code: 'conflict',
      opts: { meta: { reason: 'checkout_expired' } },
    });
  });

  it('deux requêtes en même temps : la session perdante est annulée et la gagnante est rendue (200)', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const winner = await live(fake);
    const svc = new FakeClient().reply(
      SETTINGS,
      reservation({ outcome: 'existing' }),
      PROFILE,
      ok(false),
      reservation({
        outcome: 'existing',
        checkout_id: winner.checkoutId,
        checkout_url: winner.checkoutUrl,
        checkout_expires_at: new Date(NOW.getTime() + HOUR).toISOString(),
      }),
    );
    const { created, checkout } = await run(credits20, svc, { fake: fake }).result;
    expect(created).toBe(false);
    expect(checkout.checkout_url).toBe(winner.checkoutUrl);
    const sessions = fake.sessions();
    expect(sessions).toHaveLength(2);
    expect(sessions[0]?.status).toBe('PENDING');
    expect(sessions[1]?.status).toBe('CANCELLED');
  });

  it('remplacement : l’ancienne session payée est CONFIRMÉE, jamais annulée ni remplacée', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const old = await live(fake);
    fake.pay(old.checkoutId, 'success');
    const svc = new FakeClient().reply(
      SETTINGS,
      reservation({ outcome: 'replace', payment_id: OLD, checkout_id: old.checkoutId }),
      // onPaymentConfirmed de l'ancienne : lecture de la ligne, relecture marquée, confirmation, reçu
      ok([
        { id: OLD, status: 'pending', provider_checkout_id: old.checkoutId, review_reason: null },
      ]),
      ok(true),
      confirmation(),
      ok(true),
      // la nouvelle demande est alors refusée : une période payée est en cours
      reservation({
        outcome: 'refused',
        reason: 'period_in_progress',
        payment_id: null,
        payment_status: null,
      }),
    );
    const { deps, result } = run(credits20, svc, { fake });
    const error = await errorOf(result);
    expect(error).toMatchObject({
      code: 'conflict',
      opts: { meta: { reason: 'period_in_progress' } },
    });
    expect(names(svc)).toContain('rpc:confirm_payment');
    expect(names(svc)).not.toContain('rpc:expire_payment');
    expect(fake.sessions()).toHaveLength(1);
    expect(fake.session(old.checkoutId)?.status).toBe('PAID');
    expect(deps.receipts).toHaveLength(1);
  });

  it('remplacement : l’ancienne session en attente est annulée chez SasPay, expirée chez nous, puis la nouvelle est créée', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const old = await live(fake);
    const svc = new FakeClient().reply(
      SETTINGS,
      reservation({ outcome: 'replace', payment_id: OLD, checkout_id: old.checkoutId }),
      ok([
        { id: OLD, status: 'pending', provider_checkout_id: old.checkoutId, review_reason: null },
      ]),
      ok(true),
      ok(true), // expire_payment
      reservation(),
      PROFILE,
      ok(true),
    );
    const { created } = await run(credits20, svc, { fake: fake }).result;
    expect(created).toBe(true);
    expect(fake.session(old.checkoutId)?.status).toBe('CANCELLED');
    expect(fake.sessions()).toHaveLength(2);
    expect(argsOf(svc, 'rpc:expire_payment')).toEqual({ p_payment: OLD, p_at: NOW.toISOString() });
  });

  it('remplacement : un paiement mobile en cours de validation n’est pas coupé (conflit payment_in_progress)', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const old = await live(fake);
    fake.pay(old.checkoutId, 'pending');
    const svc = new FakeClient().reply(
      SETTINGS,
      reservation({ outcome: 'replace', payment_id: OLD, checkout_id: old.checkoutId }),
      ok([
        { id: OLD, status: 'pending', provider_checkout_id: old.checkoutId, review_reason: null },
      ]),
      ok(true),
    );
    const error = await errorOf(run(credits20, svc, { fake: fake }).result);
    expect(error).toMatchObject({
      code: 'conflict',
      opts: { meta: { reason: 'payment_in_progress' } },
    });
    expect(fake.session(old.checkoutId)?.status).toBe('PENDING');
    expect(names(svc)).not.toContain('rpc:expire_payment');
  });

  it('remplacement : payée entre la lecture et l’annulation, on relit et on confirme au lieu de remplacer', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const old = await live(fake);
    fake.pay(old.checkoutId, 'success');
    let reads = 0;
    const racing: SaspayPort = {
      createCheckout: (i) => fake.createCheckout(i),
      verifyTransaction: (id) => fake.verifyTransaction(id),
      // La première lecture voit encore une session en attente ; l'annulation arrive trop tard ; la relecture voit « payée ».
      getCheckoutStatus: (id) => {
        reads += 1;
        return reads === 1
          ? Promise.resolve({
              checkoutId: id,
              status: 'PENDING',
              transactionId: null,
              transactionStatus: null,
            })
          : fake.getCheckoutStatus(id);
      },
      cancelCheckout: () => Promise.resolve({ cancelled: false }),
    };
    const row = ok([
      { id: OLD, status: 'pending', provider_checkout_id: old.checkoutId, review_reason: null },
    ]);
    const svc = new FakeClient().reply(
      SETTINGS,
      reservation({ outcome: 'replace', payment_id: OLD, checkout_id: old.checkoutId }),
      row,
      ok(true),
      row,
      ok(true),
      confirmation(),
      ok(true),
      reservation({
        outcome: 'refused',
        reason: 'period_in_progress',
        payment_id: null,
        payment_status: null,
      }),
    );
    const error = await errorOf(run(credits20, svc, { port: racing }).result);
    expect(error).toMatchObject({
      code: 'conflict',
      opts: { meta: { reason: 'period_in_progress' } },
    });
    expect(names(svc)).toContain('rpc:confirm_payment');
    expect(names(svc)).not.toContain('rpc:expire_payment');
    expect(fake.session(old.checkoutId)?.status).toBe('PAID');
  });

  it('remplacement : SasPay injoignable pendant l’annulation, rien n’est remplacé (502)', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const old = await live(fake);
    const down: SaspayPort = {
      createCheckout: (i) => fake.createCheckout(i),
      getCheckoutStatus: (id) => fake.getCheckoutStatus(id),
      verifyTransaction: (id) => fake.verifyTransaction(id),
      cancelCheckout: () => Promise.reject(new SaspayError('unavailable', 'panne')),
    };
    const svc = new FakeClient().reply(
      SETTINGS,
      reservation({ outcome: 'replace', payment_id: OLD, checkout_id: old.checkoutId }),
      ok([
        { id: OLD, status: 'pending', provider_checkout_id: old.checkoutId, review_reason: null },
      ]),
      ok(true),
    );
    expect(await errorOf(run(credits20, svc, { port: down }).result)).toMatchObject({
      code: 'payment_provider_error',
    });
    expect(names(svc)).not.toContain('rpc:expire_payment');
  });

  it('remplacement sans session ouverte chez SasPay : la ligne est expirée puis la demande refaite', async () => {
    const svc = new FakeClient().reply(
      SETTINGS,
      reservation({ outcome: 'replace', payment_id: OLD }),
      ok([{ id: OLD, status: 'pending', provider_checkout_id: null, review_reason: null }]),
      ok(true),
      reservation(),
      PROFILE,
      ok(true),
    );
    const { created } = await run(credits20, svc).result;
    expect(created).toBe(true);
    expect(names(svc)).toContain('rpc:expire_payment');
  });

  it('une seconde demande de remplacement après la première : conflit, jamais de boucle', async () => {
    const svc = new FakeClient().reply(
      SETTINGS,
      reservation({ outcome: 'replace', payment_id: OLD }),
      ok([{ id: OLD, status: 'pending', provider_checkout_id: null, review_reason: null }]),
      ok(true),
      reservation({ outcome: 'replace', payment_id: OLD }),
    );
    expect(await errorOf(run(credits20, svc).result)).toMatchObject({ code: 'conflict' });
  });
});

describe('API_SPEC §4 : les refus de la base deviennent des codes de la liste fermée', () => {
  it.each([
    ['workspace_not_found', 'not_found'],
    ['key_conflict', 'idempotency_key_reused'],
    ['invalid_plan', 'validation_failed'],
    ['invalid_credits', 'validation_failed'],
    ['period_in_progress', 'conflict'],
    ['upgrade_period_too_long', 'conflict'],
    ['no_subscription', 'conflict'],
    ['not_higher_plan', 'conflict'],
    ['amount_mismatch', 'internal_error'],
  ])('%s → %s', async (reason, code) => {
    const svc = new FakeClient().reply(
      SETTINGS,
      reservation({ outcome: 'refused', reason, payment_id: null, payment_status: null }),
    );
    const error = await errorOf(run(credits20, svc).result);
    expect(error.code).toBe(code);
    if (code === 'conflict') expect(error.opts.meta).toEqual({ reason });
  });

  it('aucune session SasPay n’est créée quand la base refuse', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const svc = new FakeClient().reply(
      SETTINGS,
      reservation({ outcome: 'refused', reason: 'period_in_progress', payment_id: null }),
    );
    await errorOf(run(credits20, svc, { fake: fake }).result);
    expect(fake.calls).toEqual([]);
  });
});

describe('EC-CAMP-09, EC-TEAM-07, TR-PLA-08 : le client choisit ce qu’il garde AVANT de payer une formule plus petite', () => {
  it('EC-CAMP-09 : trop de Pages pour la formule visée et aucun choix → 402 page_limit_reached avec les nombres, rien n’est réservé ni créé', async () => {
    const svc = new FakeClient().reply(PLANS, PLANS, PAGES(3), MEMBERS(1));
    const { fake, result } = run(starterPlan, svc);
    const error = await errorOf(result);
    expect(error.code).toBe('page_limit_reached');
    expect(error.opts.meta).toEqual({
      reason: 'choice_required',
      pages_active: 3,
      pages_limit: 1,
      members: 1,
      members_limit: 1,
      pages_choice_required: true,
      members_choice_required: false,
    });
    expect(names(svc)).not.toContain('rpc:reserve_checkout');
    expect(fake.calls).toEqual([]);
  });

  it('EC-TEAM-07 : trop de membres et aucun choix → 402 member_limit_reached (les Pages sont déjà choisies)', async () => {
    const svc = new FakeClient().reply(PLANS, PLANS, PAGES(1), MEMBERS(2));
    const { result } = run(starterPlan, svc);
    const error = await errorOf(result);
    expect(error.code).toBe('member_limit_reached');
    expect(error.opts.meta).toMatchObject({
      reason: 'choice_required',
      members: 2,
      members_limit: 1,
      pages_choice_required: false,
      members_choice_required: true,
    });
  });

  it('les deux manquent : les Pages d’abord, mais le motif dit les deux', async () => {
    const svc = new FakeClient().reply(PLANS, PLANS, PAGES(2), MEMBERS(2));
    const error = await errorOf(run(starterPlan, svc).result);
    expect(error.code).toBe('page_limit_reached');
    expect(error.opts.meta).toMatchObject({
      pages_choice_required: true,
      members_choice_required: true,
    });
  });

  it('le choix est transmis à la base tel quel (Pubeka ne choisit jamais), le prix reste celui du serveur', async () => {
    const svc = new FakeClient().reply(
      PLANS,
      PLANS,
      PAGES(3),
      MEMBERS(2),
      reservation(),
      PROFILE,
      ok(true),
    );
    const { result } = run({ ...starterPlan, keep_page_ids: [PAGE_A], keep_member_ids: [] }, svc);
    expect((await result).created).toBe(true);
    expect(argsOf(svc, 'rpc:reserve_checkout')).toMatchObject({
      p_purpose: 'subscription',
      p_amount_xaf: 5000,
      p_keep_pages: [PAGE_A],
      p_keep_members: [],
    });
  });

  it('un choix donné alors qu’il n’était pas nécessaire est accepté et transmis (la base décide à la confirmation)', async () => {
    const svc = new FakeClient().reply(
      PLANS,
      PLANS,
      PAGES(1),
      MEMBERS(1),
      reservation(),
      PROFILE,
      ok(true),
    );
    const { result } = run(
      { ...proPlan, keep_page_ids: [PAGE_A], keep_member_ids: [MEMBER_A] },
      svc,
    );
    await result;
    expect(argsOf(svc, 'rpc:reserve_checkout')).toMatchObject({
      p_keep_pages: [PAGE_A],
      p_keep_members: [MEMBER_A],
    });
  });

  it('EC-META-03 : une Page perdue chez Meta dans le choix → 409 conflict page_lost, aucun paiement', async () => {
    const svc = new FakeClient().reply(
      PLANS,
      PLANS,
      PAGES(2),
      MEMBERS(1),
      reservation({
        outcome: 'refused',
        reason: 'page_lost',
        payment_id: null,
        payment_status: null,
      }),
    );
    const error = await errorOf(run({ ...starterPlan, keep_page_ids: [PAGE_A] }, svc).result);
    expect(error.code).toBe('conflict');
    expect(error.opts.meta).toEqual({ reason: 'page_lost' });
  });

  it.each([
    ['invalid_pages', 'keep_page_ids'],
    ['invalid_members', 'keep_member_ids'],
  ])('%s refusé par la base → 400 validation_failed sur %s', async (reason, field) => {
    const svc = new FakeClient().reply(
      PLANS,
      PLANS,
      PAGES(2),
      MEMBERS(1),
      reservation({ outcome: 'refused', reason, payment_id: null, payment_status: null }),
    );
    const error = await errorOf(run({ ...starterPlan, keep_page_ids: [PAGE_A] }, svc).result);
    expect(error.code).toBe('validation_failed');
    expect(error.opts.errors?.map((e) => e.field)).toEqual([field]);
  });

  it('une montée ou des crédits n’acceptent aucun choix (corps strict → 400)', () => {
    const upgrade = checkoutRequestSchema.safeParse({
      purpose: 'upgrade',
      plan_code: 'pro',
      keep_page_ids: [PAGE_A],
    });
    const credits = checkoutRequestSchema.safeParse({
      purpose: 'credits',
      credits_qty: 5,
      keep_member_ids: [],
    });
    expect(upgrade.success).toBe(false);
    expect(credits.success).toBe(false);
  });

  it('le choix de Pages ne peut être vide ni dépasser 10 ; les identifiants sont des UUID', () => {
    const base = { purpose: 'subscription', plan_code: 'starter' };
    expect(checkoutRequestSchema.safeParse({ ...base, keep_page_ids: [] }).success).toBe(false);
    expect(checkoutRequestSchema.safeParse({ ...base, keep_page_ids: ['x'] }).success).toBe(false);
    expect(checkoutRequestSchema.safeParse({ ...base, keep_member_ids: [] }).success).toBe(true);
  });
});
