// S25 — concurrence RÉELLE de la migration 0034 sur la vraie base locale : chaque appel part sur sa propre connexion, au même
// instant, sans attente arbitraire. PGlite n'a qu'une connexion (supabase/tests/payments.test.mjs prouve les règles et les refus).
// TR-SEC-05 : une confirmation = un effet ; EC-PAY-03 : une seule session en attente ; TR-PAY-03 : une seule attribution du mois.
// Aucun appel à SasPay : seules les fonctions SQL sont appelées.
import { randomUUID } from 'node:crypto';
import {
  confirmPayment,
  reserveCheckout,
  settleWorkspaceCredits,
  recordSaspayWebhook,
} from '@pubeka/db';
import { createTestUser, testServiceClient } from '@pubeka/testing';
import { describe, expect, it } from 'vitest';

const svc = testServiceClient();
const DAY = 86_400_000;

async function space(label: string) {
  const owner = await createTestUser({ label });
  const ws = await svc.from('workspaces').select('id').eq('owner_id', owner.id).single();
  expect(ws.error).toBeNull();
  return { ownerId: owner.id, workspaceId: ws.data?.id ?? '' };
}

async function subscribe(workspaceId: string, plan: 'starter' | 'pro') {
  const now = Date.now();
  const res = await svc.from('subscriptions').insert({
    workspace_id: workspaceId,
    plan_code: plan,
    status: 'active',
    period_start: new Date(now - 3 * DAY).toISOString(),
    period_end: new Date(now + 27 * DAY).toISOString(),
  });
  expect(res.error).toBeNull();
}

async function reserved(
  workspaceId: string,
  args: {
    purpose: 'subscription' | 'upgrade' | 'credits';
    amountXaf: number;
    planCode?: string;
    creditsQty?: number;
  },
  at: string,
) {
  const r = await reserveCheckout(svc, {
    workspaceId,
    idempotencyKey: randomUUID(),
    at,
    ...args,
  });
  expect(r.outcome).toBe('created');
  return r.paymentId ?? '';
}

const monthly = async (workspaceId: string) => {
  const rows = await svc
    .from('credit_ledger')
    .select('amount, kind')
    .eq('workspace_id', workspaceId)
    .eq('bucket', 'monthly');
  expect(rows.error).toBeNull();
  return rows.data ?? [];
};

describe('TR-SEC-05 cinq confirmations du même paiement au même instant (vraie base)', () => {
  it('un seul effet : un abonnement, un mois de crédits, un seul « applied »', async () => {
    const { workspaceId } = await space('s25-confirm');
    const at = new Date().toISOString();
    const id = await reserved(
      workspaceId,
      { purpose: 'subscription', amountXaf: 5000, planCode: 'starter' },
      at,
    );
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        confirmPayment(svc, {
          paymentId: id,
          transactionId: 'tx_same_' + id,
          requestedAmount: 5000,
          currency: 'XAF',
          debitedAmount: 5150,
          feeMode: 'ADD_ON',
          at,
        }),
      ),
    );
    expect(results.filter((r) => r.outcome === 'applied')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'already_succeeded')).toHaveLength(4);
    expect(results.filter((r) => r.changed)).toHaveLength(1);
    const subs = await svc.from('subscriptions').select('id').eq('workspace_id', workspaceId);
    expect(subs.data).toHaveLength(1);
    const rows = await monthly(workspaceId);
    expect(rows.filter((r) => r.kind === 'grant_monthly')).toHaveLength(1);
    expect(rows.reduce((n, r) => n + r.amount, 0)).toBe(10);
  });

  it('un achat de crédits confirmé cinq fois crédite une seule fois', async () => {
    const { workspaceId } = await space('s25-credits');
    const at = new Date().toISOString();
    const id = await reserved(
      workspaceId,
      { purpose: 'credits', amountXaf: 3000, creditsQty: 3 },
      at,
    );
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        confirmPayment(svc, {
          paymentId: id,
          transactionId: 'tx_credits_' + id,
          requestedAmount: 3000,
          currency: 'XAF',
          debitedAmount: 3000,
          at,
        }),
      ),
    );
    expect(results.filter((r) => r.outcome === 'applied')).toHaveLength(1);
    const rows = await svc
      .from('credit_ledger')
      .select('amount')
      .eq('workspace_id', workspaceId)
      .eq('kind', 'purchase');
    expect(rows.data).toEqual([{ amount: 3 }]);
  });

  it('le même identifiant de transaction sur deux paiements simultanés : un seul passe, l’autre part en revue', async () => {
    const a = await space('s25-tx-a');
    const b = await space('s25-tx-b');
    const at = new Date().toISOString();
    const ia = await reserved(
      a.workspaceId,
      { purpose: 'credits', amountXaf: 1000, creditsQty: 1 },
      at,
    );
    const ib = await reserved(
      b.workspaceId,
      { purpose: 'credits', amountXaf: 1000, creditsQty: 1 },
      at,
    );
    const tx = 'tx_dup_' + ia;
    const confirmWith = (paymentId: string) =>
      confirmPayment(svc, {
        paymentId,
        transactionId: tx,
        requestedAmount: 1000,
        currency: 'XAF',
        debitedAmount: 1000,
        at,
      });
    const [ra, rb] = await Promise.all([confirmWith(ia), confirmWith(ib)]);
    const outcomes = [ra.outcome, rb.outcome].sort();
    expect(outcomes).toEqual(['applied', 'manual']);
    const manual = ra.outcome === 'manual' ? ra : rb;
    expect(manual.reason).toBe('transaction_already_used');
  });
});

describe('TR-PAY-03 confirmation et règlement des crédits au même instant (vraie base)', () => {
  it('montée + deux règlements simultanés : base attribuée une fois (10), puis +5 une fois, total 15', async () => {
    const { workspaceId } = await space('s25-upgrade-settle');
    await subscribe(workspaceId, 'starter');
    const at = new Date().toISOString();
    const id = await reserved(
      workspaceId,
      { purpose: 'upgrade', amountXaf: 7000, planCode: 'pro' },
      at,
    );
    const [confirmation] = await Promise.all([
      confirmPayment(svc, {
        paymentId: id,
        transactionId: 'tx_up_' + id,
        requestedAmount: 7000,
        currency: 'XAF',
        debitedAmount: 7000,
        at,
      }),
      settleWorkspaceCredits(svc, workspaceId, at),
      settleWorkspaceCredits(svc, workspaceId, at),
    ]);
    expect(confirmation.outcome).toBe('applied');
    expect(confirmation.creditsAdded).toBe(5);
    const rows = await monthly(workspaceId);
    expect(
      rows
        .filter((r) => r.kind === 'grant_monthly')
        .map((r) => r.amount)
        .sort((x, y) => x - y),
    ).toEqual([5, 10]);
    expect(rows.reduce((n, r) => n + r.amount, 0)).toBe(15);
    const sub = await svc
      .from('subscriptions')
      .select('plan_code')
      .eq('workspace_id', workspaceId)
      .single();
    expect(sub.data?.plan_code).toBe('pro');
  });

  it('première souscription + règlement simultané : un seul mois attribué', async () => {
    const { workspaceId } = await space('s25-sub-settle');
    const at = new Date().toISOString();
    const id = await reserved(
      workspaceId,
      { purpose: 'subscription', amountXaf: 12000, planCode: 'pro' },
      at,
    );
    await Promise.all([
      confirmPayment(svc, {
        paymentId: id,
        transactionId: 'tx_sub_' + id,
        requestedAmount: 12000,
        currency: 'XAF',
        debitedAmount: 12000,
        at,
      }),
      settleWorkspaceCredits(svc, workspaceId, at),
      settleWorkspaceCredits(svc, workspaceId, at),
    ]);
    const rows = await monthly(workspaceId);
    expect(rows.filter((r) => r.kind === 'grant_monthly')).toHaveLength(1);
    expect(rows.reduce((n, r) => n + r.amount, 0)).toBe(15);
  });
});

describe('EC-PAY-03 cinq demandes simultanées (vraie base)', () => {
  it('cinq demandes identiques avec des clés différentes = une seule session en attente', async () => {
    const { workspaceId } = await space('s25-reserve');
    const at = new Date().toISOString();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        reserveCheckout(svc, {
          workspaceId,
          purpose: 'subscription',
          planCode: 'starter',
          amountXaf: 5000,
          idempotencyKey: randomUUID(),
          at,
        }),
      ),
    );
    expect(results.filter((r) => r.outcome === 'created')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'existing')).toHaveLength(4);
    expect(new Set(results.map((r) => r.paymentId)).size).toBe(1);
    const rows = await svc.from('payments').select('id').eq('workspace_id', workspaceId);
    expect(rows.data).toHaveLength(1);
  });

  it('deux montées différentes demandées en même temps : une seule passe, l’autre est à remplacer', async () => {
    const { workspaceId } = await space('s25-reserve-mixed');
    await subscribe(workspaceId, 'starter');
    const at = new Date().toISOString();
    const [a, b] = await Promise.all([
      reserveCheckout(svc, {
        workspaceId,
        purpose: 'upgrade',
        planCode: 'pro',
        amountXaf: 7000,
        idempotencyKey: randomUUID(),
        at,
      }),
      reserveCheckout(svc, {
        workspaceId,
        purpose: 'upgrade',
        planCode: 'business',
        amountXaf: 20000,
        idempotencyKey: randomUUID(),
        at,
      }),
    ]);
    expect([a.outcome, b.outcome].sort()).toEqual(['created', 'replace']);
    const rows = await svc
      .from('payments')
      .select('id')
      .eq('workspace_id', workspaceId)
      .eq('status', 'pending');
    expect(rows.data).toHaveLength(1);
  });

  it('une formule demandée pendant une période payée est refusée (aucun paiement d’avance)', async () => {
    const { workspaceId } = await space('s25-reserve-refused');
    await subscribe(workspaceId, 'starter');
    const r = await reserveCheckout(svc, {
      workspaceId,
      purpose: 'subscription',
      planCode: 'starter',
      amountXaf: 5000,
      idempotencyKey: randomUUID(),
      at: new Date().toISOString(),
    });
    expect(r.outcome).toBe('refused');
    expect(r.reason).toBe('period_in_progress');
  });

  it('crédits et formule en attente en même temps : permis', async () => {
    const { workspaceId } = await space('s25-reserve-both');
    const at = new Date().toISOString();
    const [a, b] = await Promise.all([
      reserveCheckout(svc, {
        workspaceId,
        purpose: 'subscription',
        planCode: 'starter',
        amountXaf: 5000,
        idempotencyKey: randomUUID(),
        at,
      }),
      reserveCheckout(svc, {
        workspaceId,
        purpose: 'credits',
        creditsQty: 2,
        amountXaf: 2000,
        idempotencyKey: randomUUID(),
        at,
      }),
    ]);
    expect([a.outcome, b.outcome]).toEqual(['created', 'created']);
  });
});

describe('Webhooks SasPay : réception durable (vraie base)', () => {
  it('le même corps reçu cinq fois au même instant = une seule ligne « nouvelle »', async () => {
    const hash = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
    const at = new Date().toISOString();
    const res = await Promise.all(
      Array.from({ length: 5 }, () =>
        recordSaspayWebhook(svc, {
          bodySha256: hash,
          event: 'transaction.success',
          at,
          transactionId: 'tx_wh',
        }),
      ),
    );
    expect(res.filter((r) => r.isNew)).toHaveLength(1);
    expect(new Set(res.map((r) => r.id)).size).toBe(1);
  });
});
