// S25 : paiement SasPay sur la VRAIE base locale, avec le FAUX SasPay (jamais le vrai) : checkout, historique, lecture d'un paiement, webhook.
// Les 5 cas de chaque route, l'argent reçu qui active UNE fois, un webhook rejoué ou faux qui n'active rien, le client qui paie sans être
// connecté (webhook seul), l'espace verrouillé ou en grâce qui peut payer, la suspension qui refuse. Aucun appel à un fournisseur.
import { randomBytes, randomUUID } from 'node:crypto';
import { sharedFakeSaspay } from '@pubeka/core';
import { billingSettings, saspayWebhooksToRetry } from '@pubeka/db';
import {
  describeRoute,
  na,
  seedWorkspace,
  testServiceClient,
  type SeededWorkspace,
} from '@pubeka/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetRateLimits } from '../campaigns/int-support';
import { fakeOutbox } from '../invitations/invitation-services';
import { APP, call, json, ws } from '../meta/int-support';
import { POST as checkoutRoute } from '../workspaces/[workspaceId]/checkout/route';
import { GET as listRoute } from '../workspaces/[workspaceId]/payments/route';
import { GET as getRoute } from '../workspaces/[workspaceId]/payments/[paymentId]/route';
import { POST as webhookRoute } from '../webhooks/saspay/route';

// Secret de signature jetable de ce fichier (jamais un vrai secret) : lu par la route à chaque requête.
const SECRET = `whsec_test_${randomBytes(16).toString('hex')}`;
process.env.SASPAY_WEBHOOK_SECRET = SECRET;

const DAY = 86_400_000;
const svc = () => testServiceClient();
const fake = sharedFakeSaspay();
type Who = SeededWorkspace['owner'];

beforeEach(async () => {
  await resetRateLimits();
});

// Un espace seedé a 3 membres : Starter n'en permet qu'un, le propriétaire reste toujours, les autres sont retirés (choix fait avant de payer).
const STARTER = { purpose: 'subscription', plan_code: 'starter', keep_member_ids: [] };

function postCheckout(
  s: SeededWorkspace,
  who: Who,
  options: { body?: unknown; key?: string | null; workspaceId?: string } = {},
): Promise<Response> {
  const id = options.workspaceId ?? s.workspace.id;
  const key = options.key === undefined ? randomUUID() : options.key;
  return checkoutRoute(
    call(
      'POST',
      `/workspaces/${id}/checkout`,
      key === null ? who.headers : { ...who.headers, 'idempotency-key': key },
      options.body ?? STARTER,
    ),
    ws(id),
  );
}
function getPayments(s: SeededWorkspace, who: Who, query = '', workspaceId = s.workspace.id) {
  return listRoute(
    call('GET', `/workspaces/${workspaceId}/payments${query}`, who.headers),
    ws(workspaceId),
  );
}
function getOne(s: SeededWorkspace, who: Who, paymentId: string, workspaceId = s.workspace.id) {
  return getRoute(
    call('GET', `/workspaces/${workspaceId}/payments/${paymentId}`, who.headers),
    { params: Promise.resolve({ workspaceId, paymentId }) },
  );
}
function postWebhook(rawBody: string, headers: Record<string, string>): Promise<Response> {
  return webhookRoute(
    new Request(`${APP}/api/v1/webhooks/saspay`, { method: 'POST', headers, body: rawBody }),
  );
}
/** Le corps et les en-têtes signés que SasPay enverrait pour cette session (ni session ni metadata dedans). */
function signed(checkoutId: string, secret = SECRET, at?: Date) {
  const hook = fake.signedWebhook(checkoutId, { secret, ...(at === undefined ? {} : { at }) });
  return { body: hook.body, headers: { ...hook.headers } };
}

interface CheckoutBody {
  payment_id: string;
  checkout_url: string;
  amount_xaf: number;
  expires_at: string | null;
}
const checkoutOf = async (res: Response): Promise<CheckoutBody> =>
  (await json(res)) as unknown as CheckoutBody;
const codeOf = async (res: Response): Promise<string> => String((await json(res)).code);

async function paymentRow(paymentId: string) {
  const r = await svc()
    .from('payments')
    .select('status, provider_checkout_id, fees_xaf, debited_xaf, receipt_sent_at, workspace_id')
    .eq('id', paymentId)
    .single();
  expect(r.error).toBeNull();
  if (r.data === null) throw new Error('paiement introuvable');
  return r.data;
}
async function checkoutIdOf(paymentId: string): Promise<string> {
  const id = (await paymentRow(paymentId)).provider_checkout_id;
  if (id === null) throw new Error('session absente');
  return id;
}
async function subscriptionsOf(s: SeededWorkspace) {
  const r = await svc()
    .from('subscriptions')
    .select('plan_code, status, period_start, period_end')
    .eq('workspace_id', s.workspace.id);
  expect(r.error).toBeNull();
  return r.data ?? [];
}
async function monthlyGrants(s: SeededWorkspace): Promise<number[]> {
  const r = await svc()
    .from('credit_ledger')
    .select('amount, kind, bucket')
    .eq('workspace_id', s.workspace.id)
    .eq('bucket', 'monthly')
    .gt('amount', 0);
  expect(r.error).toBeNull();
  return (r.data ?? []).map((row) => row.amount);
}
const receiptsOf = (paymentId: string) =>
  fakeOutbox.filter((m) => m.idempotencyKey === `payment-receipt/${paymentId}`);

async function subscribe(
  s: SeededWorkspace,
  plan: 'starter' | 'pro' | 'business',
  startedDaysAgo: number,
  endsInDays: number,
): Promise<void> {
  const r = await svc()
    .from('subscriptions')
    .insert({
      workspace_id: s.workspace.id,
      plan_code: plan,
      status: 'active',
      period_start: new Date(Date.now() - startedDaysAgo * DAY).toISOString(),
      period_end: new Date(Date.now() + endsInDays * DAY).toISOString(),
    });
  expect(r.error).toBeNull();
}

/** Crée la session puis rend le paiement et l'identifiant de session chez le faux SasPay. */
async function openCheckout(s: SeededWorkspace, body?: unknown) {
  const res = await postCheckout(s, s.owner, body === undefined ? {} : { body });
  expect(res.status).toBe(201);
  const checkout = await checkoutOf(res);
  return { paymentId: checkout.payment_id, checkoutId: await checkoutIdOf(checkout.payment_id), checkout };
}

describeRoute('createCheckout', {
  success: async () => {
    const s = await seedWorkspace();
    const key = randomUUID();
    const res = await postCheckout(s, s.owner, { key });
    expect(res.status).toBe(201);
    const body = await checkoutOf(res);
    // Le prix vient du serveur (Starter = 5 000), jamais du navigateur.
    expect(body).toMatchObject({ amount_xaf: 5000 });
    expect(body.checkout_url).toMatch(/^https:\/\//);
    const row = await paymentRow(body.payment_id);
    expect(row.status).toBe('pending');
    expect(fake.session(row.provider_checkout_id ?? '')?.amountXaf).toBe(5000);
    // Même clé rejouée : même réponse, aucune seconde session chez SasPay (TR-SEC-05).
    const sessionsBefore = fake.sessions().length;
    const replay = await postCheckout(s, s.owner, { key });
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect((await checkoutOf(replay)).payment_id).toBe(body.payment_id);
    expect(fake.sessions().length).toBe(sessionsBefore);
  },
  unauthenticated: async () => {
    const s = await seedWorkspace();
    expect((await postCheckout(s, { ...s.owner, headers: {} })).status).toBe(401);
  },
  otherWorkspace: async () => {
    const s = await seedWorkspace();
    const other = await seedWorkspace();
    expect((await postCheckout(other, other.owner, { workspaceId: s.workspace.id })).status).toBe(404);
    const rows = await svc().from('payments').select('id').eq('workspace_id', s.workspace.id);
    expect(rows.data).toEqual([]);
  },
  forbiddenRole: async () => {
    const s = await seedWorkspace();
    for (const who of [s.editor, s.viewer]) {
      const res = await postCheckout(s, who);
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('role_insufficient');
    }
  },
  invalidBody: async () => {
    const s = await seedWorkspace();
    // Un prix, des frais ou un identifiant envoyés par le navigateur : refusés (schéma strict), rien n'est créé chez SasPay.
    const before = fake.sessions().length;
    for (const body of [
      { purpose: 'subscription', plan_code: 'pro', amount_xaf: 1 },
      { purpose: 'subscription', plan_code: 'gratuit' },
      { purpose: 'credits', credits_qty: 0 },
      { purpose: 'credits', credits_qty: 5, plan_code: 'pro' },
      { purpose: 'upgrade' },
      {},
    ]) {
      const res = await postCheckout(s, s.owner, { body });
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe('validation_failed');
    }
    const noKey = await postCheckout(s, s.owner, { key: null });
    expect(noKey.status).toBe(400);
    expect(fake.sessions().length).toBe(before);
  },
  extra: {
    'EC-PAY-03 : deux onglets, deux clés différentes : une seule session, 201 puis 200, le même paiement': async () => {
      const s = await seedWorkspace();
      const [a, b] = await Promise.all([postCheckout(s, s.owner), postCheckout(s, s.owner)]);
      expect([a.status, b.status].sort()).toEqual([200, 201]);
      expect((await checkoutOf(a)).payment_id).toBe((await checkoutOf(b)).payment_id);
      const rows = await svc().from('payments').select('id').eq('workspace_id', s.workspace.id);
      expect(rows.data).toHaveLength(1);
    },
    'TR-PAY-08 : aucun paiement d’avance : pendant la période payée, toute formule est refusée (409 period_in_progress), la montée est permise': async () => {
      const s = await seedWorkspace();
      await subscribe(s, 'starter', 3, 27);
      const same = await postCheckout(s, s.owner, { body: STARTER });
      expect(same.status).toBe(409);
      expect(((await json(same)).meta as { reason: string }).reason).toBe('period_in_progress');
      const up = await postCheckout(s, s.owner, { body: { purpose: 'upgrade', plan_code: 'pro' } });
      expect(up.status).toBe(201);
      expect((await checkoutOf(up)).amount_xaf).toBe(7000);
    },
    'en grâce, verrouillé ou en lecture seule le client PEUT payer ; suspendu : 403 workspace_suspended': async () => {
      const grace = await seedWorkspace();
      await subscribe(grace, 'starter', 31, -1);
      expect((await postCheckout(grace, grace.owner, { body: { purpose: 'subscription', plan_code: 'pro', keep_member_ids: [] } })).status).toBe(201);
      const locked = await seedWorkspace();
      await subscribe(locked, 'starter', 40, -10);
      const pay = await postCheckout(locked, locked.owner, { body: { purpose: 'subscription', plan_code: 'business', keep_member_ids: [] } });
      expect(pay.status).toBe(201);
      expect((await checkoutOf(pay)).amount_xaf).toBe(25000);
      const readOnly = await seedWorkspace({ status: 'read_only' });
      expect((await postCheckout(readOnly, readOnly.owner)).status).toBe(201);
      const suspended = await seedWorkspace({ status: 'suspended' });
      const res = await postCheckout(suspended, suspended.owner);
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('workspace_suspended');
    },
    'achat de crédits : la quantité est multipliée par le prix du serveur': async () => {
      const s = await seedWorkspace();
      const res = await postCheckout(s, s.owner, { body: { purpose: 'credits', credits_qty: 3 } });
      expect(res.status).toBe(201);
      const { creditPriceXaf } = await billingSettings(svc());
      expect((await checkoutOf(res)).amount_xaf).toBe(3 * creditPriceXaf);
    },
    'SasPay incertain à la création : 502 payment_provider_error, UNE seule tentative, aucune relance automatique': async () => {
      const s = await seedWorkspace();
      const before = fake.calls.filter((c) => c.operation === 'createCheckout').length;
      fake.uncertainNextCreate('lost');
      const res = await postCheckout(s, s.owner);
      expect(res.status).toBe(502);
      expect(await codeOf(res)).toBe('payment_provider_error');
      expect(fake.calls.filter((c) => c.operation === 'createCheckout').length).toBe(before + 1);
    },
  },
});

describeRoute('listPayments', {
  success: async () => {
    const s = await seedWorkspace();
    const { paymentId } = await openCheckout(s);
    const res = await getPayments(s, s.owner);
    expect(res.status).toBe(200);
    const body = (await json(res)) as { data: { id: string; status: string; fees_xaf: number | null }[]; next_cursor: string | null };
    expect(body.data.map((p) => [p.id, p.status, p.fees_xaf])).toEqual([[paymentId, 'pending', null]]);
    expect(body.next_cursor).toBeNull();
    // Jamais un identifiant SasPay, une clé d'idempotence ni un motif interne.
    expect(JSON.stringify(body)).not.toMatch(/checkout|idempotency|review_reason|raw_webhook|provider/);
  },
  unauthenticated: async () => {
    const s = await seedWorkspace();
    expect((await getPayments(s, { ...s.owner, headers: {} })).status).toBe(401);
  },
  otherWorkspace: async () => {
    const s = await seedWorkspace();
    const other = await seedWorkspace();
    expect((await getPayments(other, other.owner, '', s.workspace.id)).status).toBe(404);
  },
  forbiddenRole: async () => {
    const s = await seedWorkspace();
    for (const who of [s.editor, s.viewer]) {
      const res = await getPayments(s, who);
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('role_insufficient');
    }
  },
  invalidBody: async () => {
    const s = await seedWorkspace();
    for (const query of ['?limit=0', '?limit=101', '?cursor=pas-un-curseur', '?inconnu=1']) {
      expect((await getPayments(s, s.owner, query)).status).toBe(400);
    }
  },
  extra: {
    'espace verrouillé ou suspendu : le propriétaire voit quand même ses paiements': async () => {
      const locked = await seedWorkspace();
      await subscribe(locked, 'starter', 40, -10);
      expect((await getPayments(locked, locked.owner)).status).toBe(200);
      const suspended = await seedWorkspace({ status: 'suspended' });
      expect((await getPayments(suspended, suspended.owner)).status).toBe(200);
    },
  },
});

describeRoute('getPayment', {
  success: async () => {
    const s = await seedWorkspace();
    const { paymentId, checkoutId } = await openCheckout(s);
    const pending = await getOne(s, s.owner, paymentId);
    expect(pending.status).toBe(200);
    expect(await json(pending)).toMatchObject({ id: paymentId, status: 'pending', fees_xaf: null, debited_xaf: null });
    // Le client paie sur la page SasPay : la lecture suivante relit chez SasPay et confirme (au plus une fois toutes les 15 secondes).
    fake.pay(checkoutId, 'success');
    await svc().from('payments').update({ last_checked_at: new Date(Date.now() - 60_000).toISOString() }).eq('id', paymentId);
    const paid = await getOne(s, s.owner, paymentId);
    expect(await json(paid)).toMatchObject({ id: paymentId, status: 'succeeded', amount_xaf: 5000, fees_xaf: 125, debited_xaf: 5125 });
    expect((await subscriptionsOf(s))[0]).toMatchObject({ plan_code: 'starter', status: 'active' });
    expect(await monthlyGrants(s)).toEqual([10]);
  },
  unauthenticated: async () => {
    const s = await seedWorkspace();
    const { paymentId } = await openCheckout(s);
    expect((await getOne(s, { ...s.owner, headers: {} }, paymentId)).status).toBe(401);
  },
  otherWorkspace: async () => {
    const s = await seedWorkspace();
    const other = await seedWorkspace();
    const { paymentId } = await openCheckout(s);
    // Le paiement d'un autre espace : 404, jamais 403 ; et il n'est pas relu chez SasPay.
    const reads = fake.calls.length;
    expect((await getOne(other, other.owner, paymentId, other.workspace.id)).status).toBe(404);
    expect((await getOne(other, other.owner, paymentId, s.workspace.id)).status).toBe(404);
    expect(fake.calls.length).toBe(reads);
  },
  forbiddenRole: async () => {
    const s = await seedWorkspace();
    const { paymentId } = await openCheckout(s);
    for (const who of [s.editor, s.viewer]) {
      const res = await getOne(s, who, paymentId);
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('role_insufficient');
    }
  },
  invalidBody: na('GET sans corps ni paramètre : un identifiant mal formé ou inconnu est un 404 (cas ci-dessous)'),
  extra: {
    'identifiant mal formé ou inconnu : 404 not_found': async () => {
      const s = await seedWorkspace();
      expect((await getOne(s, s.owner, 'pas-un-uuid')).status).toBe(404);
      expect((await getOne(s, s.owner, randomUUID())).status).toBe(404);
    },
    'EC-PAY-02 : la relecture chez SasPay est limitée à une fois toutes les 15 secondes (l’écran peut interroger sans saturer les 300 requêtes par minute)': async () => {
      const s = await seedWorkspace();
      const { paymentId, checkoutId } = await openCheckout(s);
      const reads = () => fake.calls.filter((c) => c.operation === 'getCheckoutStatus' && c.id === checkoutId).length;
      const before = reads();
      for (let i = 0; i < 5; i += 1) expect((await getOne(s, s.owner, paymentId)).status).toBe(200);
      expect(reads() - before).toBe(1);
    },
    'SasPay en panne : la lecture rend quand même 200 avec l’état connu (jamais 502 à l’écran)': async () => {
      const s = await seedWorkspace();
      const { paymentId } = await openCheckout(s);
      fake.breakReads(5);
      const res = await getOne(s, s.owner, paymentId);
      fake.breakReads(0);
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ status: 'pending' });
    },
    'cas 4 : l’adresse de retour ouverte sans payer n’active rien': async () => {
      const s = await seedWorkspace();
      const { paymentId } = await openCheckout(s);
      await svc().from('payments').update({ last_checked_at: null }).eq('id', paymentId);
      expect(await json(await getOne(s, s.owner, paymentId))).toMatchObject({ status: 'pending' });
      expect(await subscriptionsOf(s)).toEqual([]);
    },
  },
});

describeRoute('saspayWebhook', {
  success: async () => {
    const s = await seedWorkspace();
    const { paymentId, checkoutId } = await openCheckout(s);
    fake.pay(checkoutId, 'success');
    const hook = signed(checkoutId);
    const res = await postWebhook(hook.body, hook.headers);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ status: 'processed' });
    expect((await paymentRow(paymentId)).status).toBe('succeeded');
    expect(await subscriptionsOf(s)).toHaveLength(1);
    expect(await monthlyGrants(s)).toEqual([10]);
    expect(receiptsOf(paymentId)).toHaveLength(1);
    // Le client n'a jamais rouvert l'application : l'activation s'est faite sans lui (cas 8).
    // Le MÊME corps relivré : 200, rien n'est refait (EC-PAY-03).
    const again = await postWebhook(hook.body, hook.headers);
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual({ status: 'duplicate' });
    expect(await subscriptionsOf(s)).toHaveLength(1);
    expect(await monthlyGrants(s)).toEqual([10]);
    expect(receiptsOf(paymentId)).toHaveLength(1);
  },
  unauthenticated: async () => {
    const s = await seedWorkspace();
    const { paymentId, checkoutId } = await openCheckout(s);
    fake.pay(checkoutId, 'success');
    const good = signed(checkoutId);
    const attempts: [string, Record<string, string>][] = [
      ['autre secret', signed(checkoutId, 'secret-d-un-autre').headers],
      ['signature absente', { ...good.headers, 'x-webhook-signature': '' }],
      ['horodatage absent', { ...good.headers, 'x-webhook-timestamp': '' }],
      ['horodatage trop vieux', signed(checkoutId, SECRET, new Date(Date.now() - 10 * 60_000)).headers],
      ['corps modifié', good.headers],
    ];
    for (const [label, headers] of attempts) {
      const body = label === 'corps modifié' ? good.body.replace('transaction.success', 'transaction.succes2') : good.body;
      const res = await postWebhook(body, headers);
      expect(res.status, label).toBe(401);
      expect(await codeOf(res), label).toBe('webhook_signature_invalid');
    }
    // Cas 1 : aucun effet, rien n'a même été lu chez SasPay à cause d'un faux webhook.
    expect((await paymentRow(paymentId)).status).toBe('pending');
    expect(await subscriptionsOf(s)).toEqual([]);
  },
  otherWorkspace: na('webhook : aucun espace dans l’adresse, la signature fait foi'),
  forbiddenRole: na('webhook : aucun rôle, la signature fait foi'),
  invalidBody: async () => {
    // Signé mais illisible : 200 ignoré (SasPay ne doit pas réessayer pour rien). Non signé et illisible : 401.
    const body = 'ceci n’est pas du JSON';
    const ts = String(Math.floor(Date.now() / 1000));
    const { signSaspayWebhook } = await import('@pubeka/core');
    const headers = {
      'content-type': 'application/json',
      'x-webhook-timestamp': ts,
      'x-webhook-signature': signSaspayWebhook(SECRET, ts, body),
    };
    const ok = await postWebhook(body, headers);
    expect(ok.status).toBe(200);
    expect(await json(ok)).toEqual({ status: 'ignored' });
    expect((await postWebhook(body, { ...headers, 'x-webhook-signature': 'a'.repeat(64) })).status).toBe(401);
  },
  extra: {
    'cas 3 : webhook signé « succès » mais la session n’est PAS payée chez SasPay : rien n’est activé, réception gardée (200)': async () => {
      const s = await seedWorkspace();
      const { paymentId, checkoutId } = await openCheckout(s);
      fake.pay(checkoutId, 'success');
      const hook = signed(checkoutId);
      // La session est ensuite « dépayée » chez le faux : le corps dit succès, SasPay (relu) dit non.
      const session = fake.session(checkoutId);
      if (session === undefined) throw new Error('session absente');
      session.status = 'PENDING';
      session.transactionId = null;
      const res = await postWebhook(hook.body, hook.headers);
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({ status: 'deferred' });
      expect((await paymentRow(paymentId)).status).toBe('pending');
      expect(await subscriptionsOf(s)).toEqual([]);
    },
    'webhook.test et événements inconnus : 200 sans aucun effet ni lecture chez SasPay': async () => {
      const reads = fake.calls.length;
      for (const event of ['webhook.test', 'transaction.refunded']) {
        const body = JSON.stringify({ event, data: { id: 'x', msisdn: '22990000000' } });
        const ts = String(Math.floor(Date.now() / 1000));
        const { signSaspayWebhook } = await import('@pubeka/core');
        const res = await postWebhook(body, {
          'content-type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': signSaspayWebhook(SECRET, ts, body),
        });
        expect(res.status).toBe(200);
        expect(await json(res)).toEqual({ status: 'ignored' });
      }
      expect(fake.calls.length).toBe(reads);
    },
    'aucune donnée personnelle gardée : une réception en attente ne porte qu’une empreinte, l’événement, la transaction et la référence': async () => {
      const s = await seedWorkspace();
      const { checkoutId } = await openCheckout(s);
      fake.pay(checkoutId, 'success');
      const base = signed(checkoutId);
      const parsed = JSON.parse(base.body) as { event: string; data: Record<string, unknown> };
      const body = JSON.stringify({ ...parsed, data: { ...parsed.data, msisdn: '+22990000000' } });
      // Session « dépayée » : la réception reste à reprendre, donc lisible par la tâche.
      const session = fake.session(checkoutId);
      if (session === undefined) throw new Error('session absente');
      session.status = 'PENDING';
      session.transactionId = null;
      const ts = String(Math.floor(Date.now() / 1000));
      const { signSaspayWebhook } = await import('@pubeka/core');
      const res = await postWebhook(body, {
        'content-type': 'application/json',
        'x-webhook-timestamp': ts,
        'x-webhook-signature': signSaspayWebhook(SECRET, ts, body),
      });
      expect(res.status).toBe(200);
      const kept = await saspayWebhooksToRetry(svc(), { before: new Date(Date.now() + 60_000).toISOString(), limit: 1000 });
      const mine = kept.filter((w) => w.transactionId === String(parsed.data.id));
      expect(mine.length).toBeGreaterThan(0);
      expect(JSON.stringify(mine)).not.toContain('22990000000');
      expect(Object.keys(mine[0] ?? {}).sort()).toEqual(['attempts', 'event', 'id', 'reference', 'transactionId']);
    },
  },
});

describe('EC-PAY-03 : l’écran, le webhook et la tâche en même temps : un seul effet', () => {
  it('trois chemins en parallèle sur le même paiement payé : un abonnement, un seul octroi de crédits, un seul paiement succeeded', async () => {
    const { sweepPayments } = await import('@pubeka/core');
    const { paymentDeps } = await import('./payment-services');
    const s = await seedWorkspace();
    const { paymentId, checkoutId } = await openCheckout(s);
    fake.pay(checkoutId, 'success');
    await svc().from('payments').update({ last_checked_at: null, created_at: new Date(Date.now() - 5 * 60_000).toISOString() }).eq('id', paymentId);
    const hook = signed(checkoutId);
    const sweepCtx = { requestId: 'req_sweep', svc: svc(), now: () => new Date() };
    const results = await Promise.all([
      postWebhook(hook.body, hook.headers),
      getOne(s, s.owner, paymentId),
      sweepPayments(sweepCtx, paymentDeps(svc())),
      getOne(s, s.owner, paymentId),
    ]);
    expect(results[0].status).toBe(200);
    expect((await paymentRow(paymentId)).status).toBe('succeeded');
    expect(await subscriptionsOf(s)).toHaveLength(1);
    expect(await monthlyGrants(s)).toEqual([10]);
    // Reçu : au moins un, toujours avec la MÊME clé d'idempotence (Resend n'en envoie qu'un en 24 h).
    expect(receiptsOf(paymentId).length).toBeGreaterThanOrEqual(1);
    expect(new Set(receiptsOf(paymentId).map((m) => m.idempotencyKey)).size).toBe(1);
  });
});
