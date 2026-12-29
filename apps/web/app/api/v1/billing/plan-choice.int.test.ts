// Le client choisit les Pages et les membres qu'il garde quand sa formule en permet moins (migration 0035, décisions du 28/12/2026) :
// VRAIE base locale, FAUX SasPay, FAUSSE Meta, tâche planifiée lancée `inline`. Aucun appel à un fournisseur.
// Preuves : le choix est exigé AVANT de payer (402, jamais décidé par Pubeka), appliqué UNE fois à la confirmation (webhook rejoué = rien de
// plus), les publicités des Pages quittées mises en pause par Meta d'abord et confirmé (serveur arrêté ou Meta en échec : la tâche rattrape),
// le changement de Page à tout moment sans jamais dépasser la formule, une montée ne retire rien, `choice_missing` laisse la publication refusée.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  createFullMetaConnector,
  FakeMetaConnector,
  sharedFakeSaspay,
  type CampaignControlDeps,
} from '@pubeka/core';
import { campaignLockPauseHandler } from '@pubeka/jobs';
import { getEnv } from '@pubeka/shared';
import {
  describeRoute,
  seedWorkspace,
  testServiceClient,
  type SeededWorkspace,
} from '@pubeka/testing';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetRateLimits } from '../campaigns/int-support';
import { publish, publishedCampaign, pause, resume } from '../campaigns/publish-support';
import { overrideControlDeps } from '../campaigns/services';
import { APP, call, json, ws } from '../meta/int-support';
import { PUT as replaceRoute } from '../workspaces/[workspaceId]/pages/active/route';
import { GET as pagesRoute } from '../workspaces/[workspaceId]/pages/route';
import { POST as checkoutRoute } from '../workspaces/[workspaceId]/checkout/route';
import { POST as resumeAllRoute } from '../workspaces/[workspaceId]/campaigns/resume-all/route';
import { GET as getPaymentRoute } from '../workspaces/[workspaceId]/payments/[paymentId]/route';
import { POST as webhookRoute } from '../webhooks/saspay/route';

const SECRET = `whsec_test_${randomBytes(16).toString('hex')}`;
process.env.SASPAY_WEBHOOK_SECRET = SECRET;

const DAY = 86_400_000;
const svc = () => testServiceClient();
const saspay = sharedFakeSaspay();
type Who = SeededWorkspace['owner'];

beforeEach(async () => {
  await resetRateLimits();
  overrideControlDeps(undefined);
});
afterAll(() => {
  overrideControlDeps(undefined);
});

function fakeMeta(): FakeMetaConnector {
  const connector = createFullMetaConnector(getEnv(), () => new Date());
  if (!(connector instanceof FakeMetaConnector)) {
    throw new Error('PUBEKA_FAKE_PROVIDERS doit contenir « meta » : ce test n’appelle jamais le vrai Meta');
  }
  return connector;
}

/** Abonnement de l'espace, remplacé : `endsInDays` négatif = échu depuis N jours (-1 : délai de grâce). */
async function subscribe(
  s: SeededWorkspace,
  plan: 'starter' | 'pro' | 'business',
  status: 'trialing' | 'active',
  endsInDays: number,
): Promise<void> {
  await svc().from('subscriptions').delete().eq('workspace_id', s.workspace.id);
  const end = Date.now() + endsInDays * DAY;
  const r = await svc()
    .from('subscriptions')
    .insert({
      workspace_id: s.workspace.id,
      plan_code: plan,
      status,
      period_start: new Date(end - 30 * DAY).toISOString(),
      period_end: new Date(end).toISOString(),
    });
  expect(r.error).toBeNull();
}

/** Ajoute `n` Pages ACTIVES directement en base (état d'avant la baisse) et rend leurs identifiants. */
async function addPages(s: SeededWorkspace, n: number, active = true): Promise<string[]> {
  // (le tableau rendu a toujours exactement `n` éléments, sinon le test s'arrête : voir `pair` et `single`)
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const r = await svc()
      .from('pages')
      .insert({
        workspace_id: s.workspace.id,
        meta_page_id: String(300_000_000_000 + Math.floor(Math.random() * 1e9)),
        name: `Page ${randomUUID().slice(0, 4)}`,
        active,
      })
      .select('id')
      .single();
    expect(r.error).toBeNull();
    if (r.data === null) throw new Error('préparation : Page non créée');
    ids.push(r.data.id);
  }
  return ids;
}

/** Deux Pages créées, ou une erreur claire (mauvaise préparation du test, jamais un identifiant vide qui passerait inaperçu). */
async function pair(s: SeededWorkspace, active: boolean): Promise<[string, string]> {
  const [a, b, ...rest] = await addPages(s, 2, active);
  if (a === undefined || b === undefined || a === '' || b === '' || rest.length > 0) {
    throw new Error('préparation : deux Pages étaient attendues');
  }
  return [a, b];
}
async function single(s: SeededWorkspace, active: boolean): Promise<string> {
  const [a, ...rest] = await addPages(s, 1, active);
  if (a === undefined || a === '' || rest.length > 0) {
    throw new Error('préparation : une Page était attendue');
  }
  return a;
}

async function checkoutIdOf(paymentId: string): Promise<string> {
  const r = await svc().from('payments').select('provider_checkout_id').eq('id', paymentId).single();
  const id = r.data?.provider_checkout_id;
  if (id === undefined || id === null) throw new Error('préparation : session de paiement absente');
  return id;
}

async function activePageIds(s: SeededWorkspace): Promise<string[]> {
  const r = await svc().from('pages').select('id').eq('workspace_id', s.workspace.id).eq('active', true);
  expect(r.error).toBeNull();
  return (r.data ?? []).map((p) => p.id).sort();
}
async function memberIds(s: SeededWorkspace): Promise<string[]> {
  const r = await svc().from('workspace_members').select('profile_id').eq('workspace_id', s.workspace.id);
  expect(r.error).toBeNull();
  return (r.data ?? []).map((m) => m.profile_id).sort();
}
async function row(campaignId: string) {
  const r = await svc()
    .from('campaigns')
    .select('status, pause_reason, page_id, meta_campaign_id, lock_pause_failures')
    .eq('id', campaignId)
    .single();
  expect(r.error).toBeNull();
  if (r.data === null) throw new Error('campagne introuvable');
  return r.data;
}
function metaStatusOf(metaCampaignId: string | null): string | undefined {
  return fakeMeta().campaigns.get(metaCampaignId ?? '')?.status;
}
async function events(campaignId: string) {
  const r = await svc()
    .from('campaign_status_events')
    .select('status, source, payload')
    .eq('campaign_id', campaignId)
    .eq('status', 'paused');
  expect(r.error).toBeNull();
  return r.data ?? [];
}

const sweep = () => campaignLockPauseHandler.run({}, { now: () => new Date(), runtime: 'inline' });

// ---- Appels de routes -------------------------------------------------------------------------------------------------------------

const put = (s: SeededWorkspace, who: Who, body: unknown, workspaceId = s.workspace.id) =>
  replaceRoute(call('PUT', `/workspaces/${workspaceId}/pages/active`, who.headers, body), ws(workspaceId));
const getPages = (s: SeededWorkspace, who: Who = s.owner) =>
  pagesRoute(call('GET', `/workspaces/${s.workspace.id}/pages`, who.headers), ws(s.workspace.id));
function postCheckout(
  s: SeededWorkspace,
  body: unknown,
  options: { key?: string; who?: Who } = {},
): Promise<Response> {
  const who = options.who ?? s.owner;
  return checkoutRoute(
    call(
      'POST',
      `/workspaces/${s.workspace.id}/checkout`,
      { ...who.headers, 'idempotency-key': options.key ?? randomUUID() },
      body,
    ),
    ws(s.workspace.id),
  );
}
const getPayment = (s: SeededWorkspace, paymentId: string) =>
  getPaymentRoute(call('GET', `/workspaces/${s.workspace.id}/payments/${paymentId}`, s.owner.headers), {
    params: Promise.resolve({ workspaceId: s.workspace.id, paymentId }),
  });
function postWebhook(checkoutId: string): Promise<Response> {
  const hook = saspay.signedWebhook(checkoutId, { secret: SECRET });
  return webhookRoute(
    new Request(`${APP}/api/v1/webhooks/saspay`, { method: 'POST', headers: { ...hook.headers }, body: hook.body }),
  );
}

interface Opened {
  paymentId: string;
  checkoutId: string;
}
/** Crée la session (201), le client paie chez le faux SasPay, le webhook arrive et confirme. */
async function payFor(s: SeededWorkspace, body: unknown): Promise<Opened> {
  const res = await postCheckout(s, body);
  expect(res.status).toBe(201);
  const paymentId = String((await json(res)).payment_id);
  const checkoutId = await checkoutIdOf(paymentId);
  saspay.pay(checkoutId, 'success');
  const hook = await postWebhook(checkoutId);
  expect(hook.status).toBe(200);
  return { paymentId, checkoutId };
}

/**
 * Espace en délai de grâce de Pro (donc payable pour toute formule), 3 Pages actives (Pro en permet 3) et 3 membres (propriétaire, éditeur,
 * lecteur). Une publicité vivante sur la Page A et une sur la Page B (Meta, fausse).
 */
async function proInGrace() {
  const s = await seedWorkspace();
  const first = await publishedCampaign(s);
  const second = await publishedCampaign(s);
  const [pageB, pageC] = await pair(s, true);
  const pageA = first.pageId;
  const moved = await svc().from('campaigns').update({ page_id: pageB }).eq('id', second.campaign.id);
  expect(moved.error).toBeNull();
  await svc().from('pages').update({ active: true }).eq('id', pageA);
  await subscribe(s, 'pro', 'active', -1);
  return {
    s,
    pageA,
    pageB,
    pageC,
    onA: first.campaign.id,
    onB: second.campaign.id,
  };
}

// ---- Choix avant de payer ---------------------------------------------------------------------------------------------------------

describe('EC-CAMP-09, EC-TEAM-07 : le choix est exigé AVANT de payer une formule plus petite', () => {
  it('sans choix : 402 page_limit_reached avec les nombres, aucune session SasPay, aucun paiement créé', async () => {
    const { s } = await proInGrace();
    const before = saspay.sessions().length;
    const res = await postCheckout(s, { purpose: 'subscription', plan_code: 'starter' });
    expect(res.status).toBe(402);
    const body = await json(res);
    expect(body.code).toBe('page_limit_reached');
    expect(body.meta).toMatchObject({
      reason: 'choice_required',
      pages_active: 3,
      pages_limit: 1,
      members: 3,
      members_limit: 1,
      pages_choice_required: true,
      members_choice_required: true,
    });
    expect(saspay.sessions().length).toBe(before);
    const rows = await svc().from('payments').select('id').eq('workspace_id', s.workspace.id);
    expect(rows.data).toEqual([]);
  });

  it('Pages choisies mais pas les membres : 402 member_limit_reached', async () => {
    const { s, pageA } = await proInGrace();
    const res = await postCheckout(s, { purpose: 'subscription', plan_code: 'starter', keep_page_ids: [pageA] });
    expect(res.status).toBe(402);
    expect((await json(res)).code).toBe('member_limit_reached');
  });

  it('choix invalides : 400 (Page d’un autre espace, trop de Pages, membre d’ailleurs, trop de membres), rien n’est créé', async () => {
    const { s, pageA, pageB } = await proInGrace();
    const other = await seedWorkspace();
    const foreign = await single(other, true);
    const cases: [unknown, string][] = [
      [{ keep_page_ids: [foreign], keep_member_ids: [] }, 'keep_page_ids'],
      [{ keep_page_ids: [pageA, pageB], keep_member_ids: [] }, 'keep_page_ids'],
      [{ keep_page_ids: [pageA], keep_member_ids: [other.owner.id] }, 'keep_member_ids'],
      [{ keep_page_ids: [pageA], keep_member_ids: [s.editor.id, s.viewer.id] }, 'keep_member_ids'],
    ];
    for (const [choice, field] of cases) {
      const res = await postCheckout(s, { purpose: 'subscription', plan_code: 'starter', ...(choice as object) });
      expect(res.status).toBe(400);
      const body = (await json(res)) as { errors?: { field: string }[] };
      expect(body.errors?.map((e) => e.field)).toEqual([field]);
    }
    const rows = await svc().from('payments').select('id').eq('workspace_id', s.workspace.id);
    expect(rows.data).toEqual([]);
  });

  it('un choix sur une montée ou des crédits : 400 (corps strict)', async () => {
    const { s, pageA } = await proInGrace();
    for (const body of [
      { purpose: 'upgrade', plan_code: 'business', keep_page_ids: [pageA] },
      { purpose: 'credits', credits_qty: 5, keep_member_ids: [] },
    ]) {
      expect((await postCheckout(s, body)).status).toBe(400);
    }
  });

  it('le montant reste celui du serveur : 5 000, jamais un prix envoyé', async () => {
    const { s, pageA } = await proInGrace();
    const res = await postCheckout(s, {
      purpose: 'subscription',
      plan_code: 'starter',
      keep_page_ids: [pageA],
      keep_member_ids: [],
    });
    expect(res.status).toBe(201);
    expect((await json(res)).amount_xaf).toBe(5000);
  });

  it('même clé, même choix : même réponse sans seconde session ; même clé, autre choix : refus (idempotency_key_reused)', async () => {
    const { s, pageA, pageB } = await proInGrace();
    const key = randomUUID();
    const body = { purpose: 'subscription', plan_code: 'starter', keep_page_ids: [pageA], keep_member_ids: [] };
    const first = await postCheckout(s, body, { key });
    expect(first.status).toBe(201);
    const sessions = saspay.sessions().length;
    const replay = await postCheckout(s, body, { key });
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect((await json(replay)).payment_id).toBe((await json(first)).payment_id);
    expect(saspay.sessions().length).toBe(sessions);
    const other = await postCheckout(s, { ...body, keep_page_ids: [pageB] }, { key });
    expect(other.status).toBe(409);
    expect((await json(other)).code).toBe('idempotency_key_reused');
  });

  it('deux onglets, même choix : une seule session (201 puis 200) ; deux onglets, choix différents : une seule demande en attente', async () => {
    const { s, pageA, pageB } = await proInGrace();
    const same = { purpose: 'subscription', plan_code: 'starter', keep_page_ids: [pageA], keep_member_ids: [] };
    const [a, b] = await Promise.all([postCheckout(s, same), postCheckout(s, same)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect((await json(a)).payment_id).toBe((await json(b)).payment_id);
    // Le second onglet choisit une autre Page : la première demande est remplacée, jamais deux demandes en attente.
    const changed = await postCheckout(s, { ...same, keep_page_ids: [pageB] });
    expect(changed.status).toBe(201);
    const pending = await svc()
      .from('payments')
      .select('id, keep_page_ids')
      .eq('workspace_id', s.workspace.id)
      .eq('status', 'pending');
    expect(pending.data).toHaveLength(1);
    expect(pending.data?.[0]?.keep_page_ids).toEqual([pageB]);
  });
});

// ---- Application à la confirmation ------------------------------------------------------------------------------------------------

describe('TR-PLA-08, EC-CAMP-09, EC-TEAM-07 : baisse payée en délai de grâce, Pages et membres choisis', () => {
  it('le webhook applique le choix UNE fois ; le rejeu ne change rien ; les pubs des Pages quittées restent à mettre en pause (serveur arrêté), la tâche les met en pause, rejouée sans double effet', async () => {
    const { s, pageB, onA, onB } = await proInGrace();
    const { paymentId, checkoutId } = await payFor(s, {
      purpose: 'subscription',
      plan_code: 'starter',
      keep_page_ids: [pageB],
      keep_member_ids: [],
    });
    // Starter = 1 Page, 1 membre : le propriétaire reste TOUJOURS ; garder l'éditeur en plus serait refusé (400) avant le paiement.
    expect(await activePageIds(s)).toEqual([pageB]);
    expect(await memberIds(s)).toEqual([s.owner.id]);
    // Le compte et le travail du membre retiré restent (retrait comme S06).
    const profile = await svc().from('profiles').select('id').eq('id', s.editor.id).single();
    expect(profile.data?.id).toBe(s.editor.id);
    // ARRÊT DU SERVEUR entre la confirmation et la pause : rien n'a encore été fait chez Meta.
    expect((await row(onA)).status).toBe('in_review');
    expect(metaStatusOf((await row(onA)).meta_campaign_id)).not.toBe('paused');
    const view = (await (await getPayment(s, paymentId)).json()) as Record<string, unknown>;
    expect(view).toMatchObject({ status: 'succeeded', pages_status: 'applied', members_status: 'applied' });

    // Webhook rejoué : aucun second effet (même résultat, un seul abonnement, un seul reçu).
    const replay = await postWebhook(checkoutId);
    expect(replay.status).toBe(200);
    expect(await activePageIds(s)).toEqual([pageB]);
    const subs = await svc().from('subscriptions').select('id').eq('workspace_id', s.workspace.id).eq('plan_code', 'starter');
    expect(subs.data).toHaveLength(1);
    const again = (await (await getPayment(s, paymentId)).json()) as Record<string, unknown>;
    expect(again).toMatchObject({ pages_status: 'applied', members_status: 'applied' });

    // La tâche planifiée rattrape : Meta d'abord et confirmé, la pub de la Page gardée n'est pas touchée.
    const before = fakeMeta().pauseAttempts;
    const report = await sweep();
    expect(report.paused).toBeGreaterThanOrEqual(1);
    const a = await row(onA);
    expect(a).toMatchObject({ status: 'paused', pause_reason: null });
    expect(metaStatusOf(a.meta_campaign_id)).toBe('paused');
    expect(await events(onA)).toMatchObject([{ source: 'poll', payload: { reason: 'page_inactive' } }]);
    expect((await row(onB)).status).toBe('in_review');
    // Rejouée : rien de plus, aucun second ordre à Meta pour cette pub.
    const attempts = fakeMeta().pauseAttempts;
    await sweep();
    expect(fakeMeta().pauseAttempts).toBe(attempts);
    expect(attempts).toBeGreaterThan(before);
    expect(await events(onA)).toHaveLength(1);

    // « Reprendre mes pubs » ne reprend pas une pub d'une Page inactive ; la reprise d'une seule pub est refusée (402) et Meta n'est pas appelé.
    const resumes = fakeMeta().resumeAttempts;
    const one = await resume(s, s.owner, onA);
    expect(one.status).toBe(402);
    expect((await json(one)).code).toBe('page_limit_reached');
    const all = await resumeAllRoute(
      call('POST', `/workspaces/${s.workspace.id}/campaigns/resume-all`, { ...s.owner.headers, 'idempotency-key': randomUUID() }, {}),
      ws(s.workspace.id),
    );
    expect(all.status).toBe(200);
    expect((await row(onA)).status).toBe('paused');
    expect(fakeMeta().resumeAttempts).toBe(resumes);
  });

  it('Meta en échec : le paiement RESTE réussi, la pub n’est PAS marquée en pause, la passe suivante (après le recul) réussit', async () => {
    const { s, pageB, onA } = await proInGrace();
    const { paymentId } = await payFor(s, {
      purpose: 'subscription',
      plan_code: 'starter',
      keep_page_ids: [pageB],
      keep_member_ids: [],
    });
    fakeMeta().simulateTransientError(1000);
    try {
      await sweep().catch(() => undefined);
    } finally {
      fakeMeta().simulateTransientError(0);
    }
    const stuck = await row(onA);
    expect(stuck.status).toBe('in_review');
    expect(stuck.lock_pause_failures).toBeGreaterThanOrEqual(1);
    expect(((await (await getPayment(s, paymentId)).json()) as { status: string }).status).toBe('succeeded');
    // Le recul de 10 minutes est écoulé.
    await svc().from('campaigns').update({ lock_pause_retry_at: null }).eq('id', onA);
    await sweep();
    expect((await row(onA)).status).toBe('paused');
  });

  it('un seul membre au-delà : le choix {propriétaire seul} retire les autres, la limite du déclencheur tient (jamais plus de membres que la formule)', async () => {
    const { s, pageA } = await proInGrace();
    await payFor(s, { purpose: 'subscription', plan_code: 'starter', keep_page_ids: [pageA], keep_member_ids: [] });
    expect(await memberIds(s)).toEqual([s.owner.id]);
    const insert = await svc()
      .from('workspace_members')
      .insert({ workspace_id: s.workspace.id, profile_id: s.editor.id, role: 'editor' });
    expect(insert.error?.code).toBe('23514');
  });
});

describe('TR-PLA-08 : essai vers Starter, montée, rien à choisir', () => {
  it('essai vers Starter : rien à choisir, rien n’est désactivé ni retiré ni mis en pause', async () => {
    const s = await seedWorkspace();
    await svc().from('workspace_members').delete().eq('workspace_id', s.workspace.id).neq('profile_id', s.owner.id);
    const made = await publishedCampaign(s);
    await subscribe(s, 'starter', 'trialing', -2);
    const { paymentId } = await payFor(s, { purpose: 'subscription', plan_code: 'starter' });
    expect(await activePageIds(s)).toEqual([made.pageId]);
    const view = (await (await getPayment(s, paymentId)).json()) as Record<string, unknown>;
    expect(view).toMatchObject({ status: 'succeeded', pages_status: 'not_needed', members_status: 'not_needed' });
    await sweep();
    expect((await row(made.campaign.id)).status).toBe('in_review');
  });

  it('montée Starter vers Pro : ne retire rien, ne met rien en pause', async () => {
    const s = await seedWorkspace();
    const made = await publishedCampaign(s);
    await subscribe(s, 'starter', 'active', 20);
    const { paymentId } = await payFor(s, { purpose: 'upgrade', plan_code: 'pro' });
    expect(await activePageIds(s)).toEqual([made.pageId]);
    expect(await memberIds(s)).toHaveLength(3);
    const view = (await (await getPayment(s, paymentId)).json()) as Record<string, unknown>;
    expect(view).toMatchObject({ status: 'succeeded', pages_status: 'not_needed', members_status: 'not_needed' });
    await sweep();
    expect((await row(made.campaign.id)).status).toBe('in_review');
  });

  it('crédits : rien à choisir (not_needed)', async () => {
    const s = await seedWorkspace();
    const { paymentId } = await payFor(s, { purpose: 'credits', credits_qty: 2 });
    const view = (await (await getPayment(s, paymentId)).json()) as Record<string, unknown>;
    expect(view).toMatchObject({ pages_status: 'not_needed', members_status: 'not_needed' });
  });
});

describe('EC-CAMP-09 : choice_missing après un paiement réussi, l’espace reste au-dessus de la limite', () => {
  it('l’API le signale (paiement, quotas), la publication reste refusée tant que le choix n’est pas fait, puis PUT /pages/active le règle', async () => {
    const s = await seedWorkspace();
    await svc().from('workspace_members').delete().eq('workspace_id', s.workspace.id).eq('profile_id', s.viewer.id);
    const made = await publishedCampaign(s);
    await subscribe(s, 'pro', 'active', -1);
    // Pro : 3 Pages. Rien à choisir à la demande de paiement (1 Page active) ; 3 Pages de plus s'activent AVANT la confirmation.
    const res = await postCheckout(s, { purpose: 'subscription', plan_code: 'pro' });
    expect(res.status).toBe(201);
    const paymentId = String((await json(res)).payment_id);
    await addPages(s, 3);
    const checkoutId = await checkoutIdOf(paymentId);
    saspay.pay(checkoutId, 'success');
    expect((await postWebhook(checkoutId)).status).toBe(200);

    expect((await activePageIds(s)).length).toBe(4);
    const view = (await (await getPayment(s, paymentId)).json()) as Record<string, unknown>;
    expect(view).toMatchObject({ status: 'succeeded', pages_status: 'choice_missing', members_status: 'not_needed' });
    const list = (await (await getPages(s)).json()) as { quotas: { pages_active: number; pages_limit: number } };
    expect(list.quotas).toEqual({ pages_active: 4, pages_limit: 3 });

    // La publication reste refusée tant que le choix n'est pas fait.
    const draft = await publishedCampaignDraft(s, made.pageId);
    const refused = await publish(s, s.owner, draft);
    expect(refused.status).toBe(402);
    const refusal = await json(refused);
    expect(refusal.code).toBe('page_limit_reached');
    expect(refusal.meta).toMatchObject({ reason: 'choice_required', pages_active: 4, pages_limit: 3 });

    // Le choix est fait : 3 Pages seulement ; la publication n'est plus refusée pour ce motif.
    // La Page du brouillon reste dans le choix (sinon la publication serait refusée pour une Page hors formule, EC-CAMP-03).
    const keep = [made.pageId, ...(await activePageIds(s)).filter((id) => id !== made.pageId)].slice(0, 3);
    expect((await put(s, s.owner, { page_ids: keep })).status).toBe(200);
    expect((await activePageIds(s)).length).toBe(3);
    const accepted = await publish(s, s.owner, draft);
    // Plus refusée pour le choix manquant (une autre règle, comme le quota de campagnes, peut encore répondre).
    expect(String((await json(accepted)).code)).not.toMatch(/^(page|member)_limit_reached$/);
  });
});

/** Un second brouillon publiable sur la Page donnée (la Page doit être active). */
async function publishedCampaignDraft(s: SeededWorkspace, pageId: string): Promise<string> {
  const { publishableCampaign } = await import('../campaigns/publish-support');
  const made = await publishableCampaign(s, { connected: true });
  const moved = await svc().from('campaigns').update({ page_id: pageId }).eq('id', made.campaign.id);
  expect(moved.error).toBeNull();
  return made.campaign.id;
}

// ---- PUT /pages/active -----------------------------------------------------------------------------------------------------------

/** Espace Pro actif (pas en grâce) avec 3 Pages et une publicité vivante sur la Page A. */
async function proWithThreePages() {
  const s = await seedWorkspace();
  const made = await publishedCampaign(s);
  const [pageB, pageC] = await pair(s, false);
  await subscribe(s, 'pro', 'active', 20);
  return { s, pageA: made.pageId, pageB, pageC, onA: made.campaign.id };
}

describeRoute('replacePagesActive', {
  success: async () => {
    const { s, pageA, pageB, pageC, onA } = await proWithThreePages();
    const res = await put(s, s.owner, { page_ids: [pageB, pageC] });
    expect(res.status).toBe(200);
    const body = (await json(res)) as {
      data: { id: string; active: boolean }[];
      quotas: { pages_active: number; pages_limit: number };
      deactivated_page_ids: string[];
      pause: { paused: number; pending: boolean };
    };
    expect(body.deactivated_page_ids).toEqual([pageA]);
    expect(body.quotas).toEqual({ pages_active: 2, pages_limit: 3 });
    expect(body.pause).toEqual({ paused: 1, pending: false });
    expect(body.data.filter((p) => p.active).map((p) => p.id).sort()).toEqual([pageB, pageC].sort());
    // La pub de la Page quittée est en pause chez Meta ET dans Pubeka, sans motif ; rien n'est repris tout seul.
    const a = await row(onA);
    expect(a).toMatchObject({ status: 'paused', pause_reason: null });
    expect(metaStatusOf(a.meta_campaign_id)).toBe('paused');
    expect(await events(onA)).toMatchObject([{ source: 'user', payload: { reason: 'page_inactive' } }]);
  },
  unauthenticated: async () => {
    const { s, pageA } = await proWithThreePages();
    expect((await put(s, { ...s.owner, headers: {} }, { page_ids: [pageA] })).status).toBe(401);
  },
  otherWorkspace: async () => {
    const { s, pageA, pageB } = await proWithThreePages();
    const other = await seedWorkspace();
    // L'espace d'un autre, avec ma session : 404.
    expect((await put(other, other.owner, { page_ids: [pageA] }, s.workspace.id)).status).toBe(404);
    // Une Page d'un autre espace dans MA liste : 404, rien ne change (atomique).
    const foreign = await single(other, false);
    const res = await put(s, s.owner, { page_ids: [pageB, foreign] });
    expect(res.status).toBe(404);
    expect(await activePageIds(s)).toEqual([pageA]);
  },
  forbiddenRole: async () => {
    const { s, pageA, pageB } = await proWithThreePages();
    for (const who of [s.editor, s.viewer]) {
      const res = await put(s, who, { page_ids: [pageB] });
      expect(res.status).toBe(403);
      expect((await json(res)).code).toBe('role_insufficient');
    }
    expect(await activePageIds(s)).toEqual([pageA]);
  },
  invalidBody: async () => {
    const { s, pageA } = await proWithThreePages();
    const tooMany = Array.from({ length: 11 }, () => randomUUID());
    for (const body of [{}, { page_ids: [] }, { page_ids: ['x'] }, { page_ids: tooMany }, { page_ids: [pageA], extra: 1 }, { page_ids: pageA }]) {
      expect((await put(s, s.owner, body)).status).toBe(400);
    }
    expect(await activePageIds(s)).toEqual([pageA]);
  },
  extra: {
    'jamais plus de Pages actives que la formule : 4 Pages sur Pro → 402 page_limit_reached, rien ne change': async () => {
      const { s, pageA, pageB, pageC } = await proWithThreePages();
      const pageD = await single(s, false);
      const res = await put(s, s.owner, { page_ids: [pageA, pageB, pageC, pageD] });
      expect(res.status).toBe(402);
      const body = await json(res);
      expect(body.code).toBe('page_limit_reached');
      expect(body.meta).toMatchObject({ pages_limit: 3, upgrade_to: 'business' });
      expect(await activePageIds(s)).toEqual([pageA]);
    },
    'EC-CAMP-03 (remplacé) : aucun verrou de période, même après une campagne lancée avec la Page': async () => {
      const { s, pageA, pageB, onA } = await proWithThreePages();
      const sub = await svc().from('subscriptions').select('period_start').eq('workspace_id', s.workspace.id).single();
      await svc().from('page_activations').insert({
        workspace_id: s.workspace.id,
        page_id: pageA,
        period_start: sub.data?.period_start ?? new Date().toISOString(),
        first_campaign_at: new Date().toISOString(),
      });
      expect((await put(s, s.owner, { page_ids: [pageB] })).status).toBe(200);
      expect(await activePageIds(s)).toEqual([pageB]);
      expect((await row(onA)).status).toBe('paused');
    },
    'même liste rejouée : aucun second ordre à Meta, aucun second historique': async () => {
      const { s, pageB, onA } = await proWithThreePages();
      expect((await put(s, s.owner, { page_ids: [pageB] })).status).toBe(200);
      const attempts = fakeMeta().pauseAttempts;
      const again = await put(s, s.owner, { page_ids: [pageB] });
      expect(again.status).toBe(200);
      expect(await json(again)).toMatchObject({ deactivated_page_ids: [], pause: { paused: 0, pending: false } });
      expect(fakeMeta().pauseAttempts).toBe(attempts);
      expect(await events(onA)).toHaveLength(1);
    },
    'deux changements en même temps : jamais plus de Pages actives que la formule': async () => {
      const { s, pageA, pageB, pageC } = await proWithThreePages();
      const more = await addPages(s, 3, false);
      const [a, b] = await Promise.all([
        put(s, s.owner, { page_ids: [pageA, pageB, pageC] }),
        put(s, s.owner, { page_ids: more }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect((await activePageIds(s)).length).toBeLessThanOrEqual(3);
    },
    'Meta en échec : le changement de Page est fait, `pause.pending` le dit, la pub n’est PAS marquée en pause ; la tâche rattrape': async () => {
      const { s, pageB, onA } = await proWithThreePages();
      fakeMeta().simulateTransientError(1000);
      let res: Response;
      try {
        res = await put(s, s.owner, { page_ids: [pageB] });
      } finally {
        fakeMeta().simulateTransientError(0);
      }
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ pause: { paused: 0, pending: true } });
      expect(await activePageIds(s)).toEqual([pageB]);
      expect((await row(onA)).status).toBe('in_review');
      await svc().from('campaigns').update({ lock_pause_retry_at: null }).eq('id', onA);
      await sweep();
      expect((await row(onA)).status).toBe('paused');
    },
    'espace en lecture seule : 403 workspace_read_only, rien ne change': async () => {
      const { s, pageA, pageB } = await proWithThreePages();
      await svc().from('workspaces').update({ status: 'read_only' }).eq('id', s.workspace.id);
      const res = await put(s, s.owner, { page_ids: [pageB] });
      expect(res.status).toBe(403);
      expect((await json(res)).code).toBe('workspace_read_only');
      expect(await activePageIds(s)).toEqual([pageA]);
    },
    'la pause d’une pub déjà en pause par le client n’est pas touchée (pas de second historique) et la reprise manuelle reste possible sur une Page active': async () => {
      const { s, pageA, pageB, onA } = await proWithThreePages();
      expect((await pause(s, s.owner, onA)).status).toBe(200);
      const attempts = fakeMeta().pauseAttempts;
      expect((await put(s, s.owner, { page_ids: [pageB] })).status).toBe(200);
      expect(fakeMeta().pauseAttempts).toBe(attempts);
      // La Page A est inactive : la reprise est refusée ; le client la réactive (échange de Page) puis reprend lui-même.
      expect((await resume(s, s.owner, onA)).status).toBe(402);
      expect((await put(s, s.owner, { page_ids: [pageA] })).status).toBe(200);
      expect((await resume(s, s.owner, onA)).status).toBe(200);
      expect((await row(onA)).status).toBe('active');
    },
  },
});

describe('PATCH /pages/{id} : désactiver une Page met aussi en pause ses publicités (même règle)', () => {
  it('désactiver la Page A met en pause sa pub chez Meta', async () => {
    const { s, pageA, onA } = await proWithThreePages();
    const { PATCH } = await import('../workspaces/[workspaceId]/pages/[pageId]/route');
    const res = await PATCH(
      call('PATCH', `/workspaces/${s.workspace.id}/pages/${pageA}`, s.owner.headers, { active: false }),
      { params: Promise.resolve({ workspaceId: s.workspace.id, pageId: pageA }) },
    );
    expect(res.status).toBe(200);
    expect((await row(onA)).status).toBe('paused');
  });
});

// Le contrôle `CampaignControlDeps` reste le seul chemin vers Meta : jamais un vrai fournisseur.
export type { CampaignControlDeps };

// ---- EC-META-03 : une Page perdue chez Meta ne se choisit nulle part ------------------------------------------------------------------

const lose = async (pageId: string): Promise<void> => {
  const r = await svc()
    .from('pages')
    .update({ lost_at: new Date().toISOString(), active: false })
    .eq('id', pageId);
  expect(r.error).toBeNull();
};

describe('EC-META-03 : Page perdue chez Meta', () => {
  it('avant de payer : une Page perdue dans le choix → 409 conflict page_lost, aucune session SasPay, aucun paiement', async () => {
    const { s, pageA, pageB } = await proInGrace();
    await lose(pageB);
    const before = saspay.sessions().length;
    const res = await postCheckout(s, {
      purpose: 'subscription',
      plan_code: 'starter',
      keep_page_ids: [pageB],
      keep_member_ids: [],
    });
    expect(res.status).toBe(409);
    const body = await json(res);
    expect(body.code).toBe('conflict');
    expect(body.meta).toMatchObject({ reason: 'page_lost' });
    expect(saspay.sessions().length).toBe(before);
    expect((await svc().from('payments').select('id').eq('workspace_id', s.workspace.id)).data).toEqual([]);
    // Le même choix avec une Page normale passe.
    const ok = await postCheckout(s, {
      purpose: 'subscription',
      plan_code: 'starter',
      keep_page_ids: [pageA],
      keep_member_ids: [],
    });
    expect(ok.status).toBe(201);
  });

  it('entre le choix payé et la confirmation : le paiement RÉUSSIT quand même, la Page perdue est écartée, personne ne choisit à la place', async () => {
    const { s, pageA, pageB, pageC } = await proInGrace();
    const res = await postCheckout(s, {
      purpose: 'subscription',
      plan_code: 'starter',
      keep_page_ids: [pageA],
      keep_member_ids: [],
    });
    expect(res.status).toBe(201);
    const paymentId = String((await json(res)).payment_id);
    const checkoutId = await checkoutIdOf(paymentId);
    await lose(pageA);
    saspay.pay(checkoutId, 'success');
    expect((await postWebhook(checkoutId)).status).toBe(200);
    const paid = await svc()
      .from('payments')
      .select('status, pages_outcome, deactivated_page_ids')
      .eq('id', paymentId)
      .single();
    expect(paid.data).toMatchObject({ status: 'succeeded', pages_outcome: 'choice_missing' });
    // Aucune Page n'a été désactivée à la place du client : B et C restent actives, A est perdue donc inactive.
    expect(await activePageIds(s)).toEqual([pageB, pageC].sort());
  });

  it('PUT /pages/active avec une Page perdue → 409 page_lost, rien ne change (aucune Page, aucune pub en pause)', async () => {
    const { s, pageA, pageB, pageC, onA } = await proWithThreePages();
    await lose(pageC);
    const before = await activePageIds(s);
    const res = await put(s, s.owner, { page_ids: [pageA, pageC] });
    expect(res.status).toBe(409);
    const body = await json(res);
    expect(body.code).toBe('conflict');
    expect(body.meta).toMatchObject({ reason: 'page_lost' });
    expect(await activePageIds(s)).toEqual(before);
    expect((await row(onA)).status).not.toBe('paused');
    // Une liste sans la Page perdue passe.
    expect((await put(s, s.owner, { page_ids: [pageA, pageB] })).status).toBe(200);
  });
});
