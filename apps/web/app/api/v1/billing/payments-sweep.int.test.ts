// S25 : la tâche des paiements (`payments.sweep`) sur la VRAIE base locale, avec le FAUX SasPay. Elle suffit seule à ne perdre aucun
// paiement : webhook perdu, client déconnecté, argent reçu après la fermeture, session à fermer, reçu non parti. Les paiements laissés par
// d'autres fichiers (sessions inconnues de ce faux SasPay) font échouer leurs lectures : on prouve donc des EFFETS précis, pas un bilan vide.
import { randomBytes, randomUUID } from 'node:crypto';
import { paymentDeps } from './payment-services';
import {
  expirePayment,
  paymentsToReview,
  recordSaspayWebhook,
  reserveCheckout,
  saspayWebhooksToRetry,
} from '@pubeka/db';
import {
  CANDIDATE_WINDOW_MS,
  CLOSED_LIMIT,
  MIN_AGE_MS,
  NOTICE_LIMIT,
  PENDING_LIMIT,
  sharedFakeSaspay,
  sweepPayments,
  WEBHOOK_LIMIT,
} from '@pubeka/core';
import { seedWorkspace, testServiceClient, type SeededWorkspace } from '@pubeka/testing';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resetRateLimits } from '../campaigns/int-support';
import { fakeOutbox } from '../invitations/invitation-services';
import { call, json, ws } from '../meta/int-support';
import { POST as checkoutRoute } from '../workspaces/[workspaceId]/checkout/route';

const svc = () => testServiceClient();
const fake = sharedFakeSaspay();
const HOUR = 3_600_000;

// File chargée À CHAQUE TEST : PENDING_LIMIT + 1 paiements en attente, sans session, plus anciens que celui du test et jamais relus. Ils
// remplissent à eux seuls le premier lot de la tâche, comme les restes d'autres parcours sur une base locale partagée : le paiement du test
// n'est traité qu'à la passe suivante. Ils expirent à la première passe (aucune session depuis plus de 10 minutes) : rien ne reste.
// Un seul paiement en attente par espace et par objet (EC-PAY-03) : deux fillers (crédits, formule) par espace.
const FILLERS = PENDING_LIMIT + 1;
const fillerIds: string[] = [];
const fillerWorkspaces: SeededWorkspace[] = [];

beforeAll(async () => {
  for (let n = 0; n < Math.ceil(FILLERS / 2); n += 1) fillerWorkspaces.push(await seedWorkspace());
});

beforeEach(async () => {
  await resetRateLimits();
  // Un test précédent arrêté en route aurait pu en laisser : on ferme NOS lignes seulement.
  if (fillerIds.length > 0) {
    await svc()
      .from('payments')
      .update({ status: 'expired' })
      .in('id', fillerIds)
      .eq('status', 'pending');
  }
  fillerIds.length = 0;
  for (let n = 0; n < FILLERS; n += 1) {
    const id = randomUUID();
    const owner = fillerWorkspaces[Math.floor(n / 2)];
    if (owner === undefined) throw new Error('espace de file absent');
    const common = {
      id,
      workspace_id: owner.workspace.id,
      idempotency_key: randomUUID(),
      status: 'pending' as const,
      created_at: new Date(Date.now() - 2 * HOUR + n * 1000).toISOString(),
    };
    const inserted = await svc()
      .from('payments')
      .insert(
        n % 2 === 0
          ? { ...common, purpose: 'credits', credits_qty: 2, amount_xaf: 2000 }
          : { ...common, purpose: 'subscription', plan_code: 'starter', amount_xaf: 5000 },
      );
    expect(inserted.error).toBeNull();
    fillerIds.push(id);
  }
});

// Un espace seedé a 3 membres : Starter n'en permet qu'un, le propriétaire reste toujours, les autres sont retirés (choix fait avant de payer).
const STARTER = { purpose: 'subscription', plan_code: 'starter', keep_member_ids: [] };

async function openCheckout(s: SeededWorkspace) {
  const res = await checkoutRoute(
    call(
      'POST',
      `/workspaces/${s.workspace.id}/checkout`,
      { ...s.owner.headers, 'idempotency-key': randomUUID() },
      STARTER,
    ),
    ws(s.workspace.id),
  );
  expect(res.status).toBe(201);
  const paymentId = String((await json(res)).payment_id);
  const row = await svc()
    .from('payments')
    .select('provider_checkout_id')
    .eq('id', paymentId)
    .single();
  return { paymentId, checkoutId: row.data?.provider_checkout_id ?? '' };
}
async function row(paymentId: string) {
  const r = await svc()
    .from('payments')
    .select('status, receipt_sent_at, last_checked_at')
    .eq('id', paymentId)
    .single();
  expect(r.error).toBeNull();
  if (r.data === null) throw new Error('paiement introuvable');
  return r.data;
}
const sweepOnce = () =>
  sweepPayments({ requestId: 'req_sweep', svc: svc(), now: () => new Date() }, paymentDeps(svc()));
const countRows = async (query: PromiseLike<{ count: number | null; error: unknown }>) => {
  const r = await query;
  expect(r.error).toBeNull();
  return r.count ?? 0;
};
/**
 * Enchaîne autant de passes que la tâche planifiée en a besoin pour VIDER la file telle qu'elle est au départ : chaque passe ne traite
 * qu'un lot borné, et ce qui est relu passe derrière (jamais relu à moins d'une minute). Le nombre de passes vient donc de la taille de la
 * file : paiements en attente / PENDING_LIMIT, fermés des 72 dernières heures / CLOSED_LIMIT, webhooks à reprendre / WEBHOOK_LIMIT,
 * reçus non partis / NOTICE_LIMIT, au plus grand de ces quotients. Jamais une relance « jusqu'à ce que ça passe » : les assertions des
 * tests (une activation, un reçu, aucun double effet) valent après TOUTES les passes, et elles échouent si une ligne n'a pas été traitée.
 */
async function sweep(): Promise<number> {
  const before = new Date(Date.now() - MIN_AGE_MS).toISOString();
  const pending = (await paymentsToReview(svc(), { before, limit: 1000 })).length;
  const closed = await countRows(
    svc()
      .from('payments')
      .select('id', { count: 'exact', head: true })
      .in('status', ['expired', 'failed'])
      .not('provider_checkout_id', 'is', null)
      .gte('created_at', new Date(Date.now() - CANDIDATE_WINDOW_MS).toISOString()),
  );
  const hooks = (
    await saspayWebhooksToRetry(svc(), {
      before: new Date(Date.now() - 2 * MIN_AGE_MS).toISOString(),
      limit: 1000,
    })
  ).length;
  const notices = await countRows(
    svc()
      .from('payments')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'succeeded')
      .is('receipt_sent_at', null),
  );
  const passes = Math.max(
    1,
    Math.ceil(pending / PENDING_LIMIT),
    Math.ceil(closed / CLOSED_LIMIT),
    Math.ceil(hooks / WEBHOOK_LIMIT),
    Math.ceil(notices / NOTICE_LIMIT),
  );
  for (let n = 0; n < passes; n += 1) await sweepOnce();
  return passes;
}
const age = (paymentId: string, ms: number) =>
  svc()
    .from('payments')
    .update({ created_at: new Date(Date.now() - ms).toISOString(), last_checked_at: null })
    .eq('id', paymentId);
const subscriptions = async (s: SeededWorkspace) =>
  (await svc().from('subscriptions').select('plan_code, status').eq('workspace_id', s.workspace.id))
    .data ?? [];
const receipts = (paymentId: string) =>
  fakeOutbox.filter((m) => m.idempotencyKey === `payment-receipt/${paymentId}`);

describe('EC-PAY-02 : la tâche seule ne laisse perdre aucun paiement', () => {
  it('cas 8 : webhook perdu et client déconnecté après son code : la tâche relit, active UNE fois, envoie le reçu', async () => {
    const s = await seedWorkspace();
    const { paymentId, checkoutId } = await openCheckout(s);
    fake.pay(checkoutId, 'success');
    await age(paymentId, 5 * 60_000);
    await sweep();
    expect((await row(paymentId)).status).toBe('succeeded');
    expect(await subscriptions(s)).toEqual([{ plan_code: 'starter', status: 'active' }]);
    expect(receipts(paymentId)).toHaveLength(1);
    await sweep();
    expect(await subscriptions(s)).toHaveLength(1);
    expect(receipts(paymentId)).toHaveLength(1);
  });

  it('EC-PAY-02 : plus de paiements en attente que le lot : un paiement payé en fin de file reste en attente après la 1re passe, activé UNE fois à la 2e', async () => {
    const s = await seedWorkspace();
    const { paymentId, checkoutId } = await openCheckout(s);
    fake.pay(checkoutId, 'success');
    await age(paymentId, 5 * 60_000);
    // La file chargée (PENDING_LIMIT + 1 plus anciens) remplit le premier lot : le paiement du test attend, sans être perdu.
    const first = await sweepOnce();
    expect(first.more).toBe(true);
    expect((await row(paymentId)).status).toBe('pending');
    expect(await subscriptions(s)).toEqual([]);
    const second = await sweepOnce();
    expect((await row(paymentId)).status).toBe('succeeded');
    expect(second.settled).toBeGreaterThanOrEqual(1);
    expect(await subscriptions(s)).toEqual([{ plan_code: 'starter', status: 'active' }]);
    expect(receipts(paymentId)).toHaveLength(1);
    await sweepOnce();
    expect(await subscriptions(s)).toHaveLength(1);
    expect(receipts(paymentId)).toHaveLength(1);
  });

  it('cas 15 : session fermée chez nous, argent reçu ensuite chez SasPay : relu pendant 72 h, activé, jamais perdu', async () => {
    const s = await seedWorkspace();
    const { paymentId, checkoutId } = await openCheckout(s);
    expect(await expirePayment(svc(), paymentId, new Date().toISOString())).toBe(true);
    expect((await row(paymentId)).status).toBe('expired');
    fake.pay(checkoutId, 'success');
    await age(paymentId, 40 * HOUR);
    await sweep();
    expect((await row(paymentId)).status).toBe('succeeded');
    expect(await subscriptions(s)).toHaveLength(1);
  });

  it('au-delà de 72 h un paiement fermé n’est plus relu (borne)', async () => {
    const s = await seedWorkspace();
    const { paymentId, checkoutId } = await openCheckout(s);
    await expirePayment(svc(), paymentId, new Date().toISOString());
    fake.pay(checkoutId, 'success');
    await age(paymentId, 80 * HOUR);
    await sweep();
    expect((await row(paymentId)).status).toBe('expired');
  });

  it('à 24 h la session est ANNULÉE chez SasPay d’abord, puis la ligne expire ; le client ne peut plus payer', async () => {
    const s = await seedWorkspace();
    const { paymentId, checkoutId } = await openCheckout(s);
    await age(paymentId, 25 * HOUR);
    await sweep();
    expect(fake.session(checkoutId)?.status).toBe('CANCELLED');
    expect((await row(paymentId)).status).toBe('expired');
    expect(() => {
      fake.pay(checkoutId, 'success');
    }).toThrow();
  });

  it('à 24 h, annulation refusée parce que le client vient de payer : la tâche relit et ACTIVE au lieu d’expirer', async () => {
    const s = await seedWorkspace();
    const { paymentId, checkoutId } = await openCheckout(s);
    fake.pay(checkoutId, 'success');
    await age(paymentId, 25 * HOUR);
    await sweep();
    expect((await row(paymentId)).status).toBe('succeeded');
    expect(await subscriptions(s)).toHaveLength(1);
  });

  it('ligne sans session depuis plus de 10 minutes (le serveur a planté avant de la lier) : expirée, la place est libérée', async () => {
    const s = await seedWorkspace();
    const reserved = await reserveCheckout(svc(), {
      workspaceId: s.workspace.id,
      purpose: 'subscription',
      amountXaf: 5000,
      planCode: 'starter',
      idempotencyKey: randomUUID(),
      at: new Date().toISOString(),
    });
    const paymentId = reserved.paymentId ?? '';
    await age(paymentId, 11 * 60_000);
    await sweep();
    expect((await row(paymentId)).status).toBe('expired');
  });

  it('un webhook gardé (introuvable à sa réception) est retraité quand le paiement existe, puis clos', async () => {
    const s = await seedWorkspace();
    const { paymentId, checkoutId } = await openCheckout(s);
    fake.pay(checkoutId, 'success');
    const transactionId = fake.session(checkoutId)?.transactionId ?? '';
    await recordSaspayWebhook(svc(), {
      bodySha256: randomBytes(32).toString('hex'),
      event: 'transaction.success',
      at: new Date(Date.now() - 10 * 60_000).toISOString(),
      transactionId,
    });
    await sweep();
    expect((await row(paymentId)).status).toBe('succeeded');
    const left = await saspayWebhooksToRetry(svc(), {
      before: new Date(Date.now() + 60_000).toISOString(),
      limit: 1000,
    });
    expect(left.filter((w) => w.transactionId === transactionId)).toEqual([]);
  });

  it('EC-PAY-12 : un reçu non parti (arrêt entre l’activation et l’e-mail) repart, marqué après l’envoi', async () => {
    const s = await seedWorkspace();
    const { paymentId, checkoutId } = await openCheckout(s);
    fake.pay(checkoutId, 'success');
    await age(paymentId, 5 * 60_000);
    await sweep();
    expect((await row(paymentId)).status).toBe('succeeded');
    // L'arrêt simulé : le paiement est activé, mais ni l'envoi ni son marquage n'ont eu lieu.
    await svc()
      .from('payments')
      .update({ receipt_sent_at: null, paid_at: new Date(Date.now() - 5 * 60_000).toISOString() })
      .eq('id', paymentId);
    const before = receipts(paymentId).length;
    await sweep();
    expect(receipts(paymentId).length).toBe(before + 1);
    expect((await row(paymentId)).receipt_sent_at).not.toBeNull();
    // Rien de plus ensuite : le reçu est marqué.
    await sweep();
    expect(receipts(paymentId).length).toBe(before + 1);
  });

  it('EC-PAY-12 : plus de messages en échec que le lot, puis un bon : en deux passes le bon message est parti', async () => {
    const s = await seedWorkspace();
    const mine: string[] = [];
    // 21 reçus que le fournisseur refuse toujours (plus que le lot de 20), puis un bon : tous plus anciens que les autres lignes.
    for (let n = 0; n < 22; n += 1) {
      const id = randomUUID();
      mine.push(id);
      const inserted = await svc()
        .from('payments')
        .insert({
          id,
          workspace_id: s.workspace.id,
          purpose: 'credits',
          credits_qty: 2,
          amount_xaf: 2000,
          idempotency_key: randomUUID(),
          status: 'succeeded',
          paid_at: new Date(Date.UTC(2000, 0, 1, 0, n)).toISOString(),
        });
      expect(inserted.error).toBeNull();
    }
    const good = mine[21] ?? '';
    const sent: string[] = [];
    const deps = {
      ...paymentDeps(svc()),
      sendReceipt: (r: { paymentId: string }) => {
        if (!mine.includes(r.paymentId)) return Promise.resolve();
        if (r.paymentId !== good) return Promise.reject(new Error('Resend : adresse refusée'));
        sent.push(r.paymentId);
        return Promise.resolve();
      },
    };
    const run = () =>
      sweepPayments({ requestId: 'req_sweep', svc: svc(), now: () => new Date() }, deps);
    await run();
    expect(sent).toEqual([]);
    await run();
    expect(sent).toEqual([good]);
    const after = await svc().from('payments').select('receipt_sent_at').eq('id', good).single();
    expect(after.data?.receipt_sent_at).not.toBeNull();
  });
});
