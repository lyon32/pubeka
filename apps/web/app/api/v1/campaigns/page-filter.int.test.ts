// Filtre par Page du menu (29/12/2026) contre la vraie base locale : la liste et l'accueil montrent la Page choisie ET les brouillons
// sans Page ; une Page d'un autre espace est 404 ; sans `page_id`, rien ne change. Chiffres et taux D'ESSAI.
import { randomUUID } from 'node:crypto';
import { calendarDateIn } from '@pubeka/shared';
import { seedWorkspace, testServiceClient, type SeededWorkspace } from '@pubeka/testing';
import { beforeAll, describe, expect, it } from 'vitest';

type Step = 'publishing' | 'in_review' | 'active' | 'paused';
import { call, ws } from '../meta/int-support';
import { GET as overviewRoute } from '../workspaces/[workspaceId]/overview/route';
import { GET as listRoute } from '../workspaces/[workspaceId]/campaigns/route';
import { ensureTestFx, json, seedPage } from './int-support';

const CONVERSATION = 'onsite_conversion.messaging_conversation_started_7d';
let s: SeededWorkspace;
let pageA = '';
let pageB = '';
const ids: Record<string, string> = {};

/** Une campagne en base (le garde de statut impose le chemin brouillon, publication, revue, puis le statut voulu). */
async function campaign(
  name: string,
  pageId: string | null,
  status: 'draft' | 'active' | 'paused',
  createdAt: string,
): Promise<string> {
  const svc = testServiceClient();
  const inserted = await svc
    .from('campaigns')
    .insert({
      workspace_id: s.workspace.id,
      name,
      page_id: pageId,
      created_at: createdAt,
      ...(status === 'draft' ? {} : { meta_campaign_id: String(Math.floor(1e12 + Math.random() * 9e12)) }),
    })
    .select('id')
    .single();
  expect(inserted.error).toBeNull();
  const id = inserted.data?.id ?? '';
  const steps: Step[] =
    status === 'draft'
      ? []
      : status === 'active'
        ? ['publishing', 'in_review', 'active']
        : ['publishing', 'in_review', 'paused'];
  for (const step of steps) {
    const moved = await svc.from('campaigns').update({ status: step }).eq('id', id);
    expect(moved.error).toBeNull();
  }
  return id;
}

async function stats(campaignId: string, spendUsdCents: number): Promise<void> {
  const today = calendarDateIn(new Date(), 'Africa/Douala');
  const inserted = await testServiceClient().from('stats_daily').insert({
    workspace_id: s.workspace.id,
    campaign_id: campaignId,
    ad_id: null,
    date: today,
    spend_usd_cents: spendUsdCents,
    impressions: 1000,
    reach: 800,
    clicks: 30,
    results: 10,
    result_type: CONVERSATION,
  });
  expect(inserted.error).toBeNull();
}

const list = (query = '', who = s.owner, workspaceId = s.workspace.id) =>
  listRoute(call('GET', `/workspaces/${workspaceId}/campaigns${query}`, who.headers), ws(workspaceId));
const overview = (query = '', who = s.owner, workspaceId = s.workspace.id) =>
  overviewRoute(call('GET', `/workspaces/${workspaceId}/overview${query}`, who.headers), ws(workspaceId));
const namesOf = async (res: Response): Promise<string[]> =>
  ((await json(res)) as unknown as { data: { name: string }[] }).data.map((c) => c.name).sort();

beforeAll(async () => {
  s = await seedWorkspace();
  await ensureTestFx('XAF', 600);
  pageA = await seedPage(s);
  pageB = await seedPage(s);
  const at = '2026-10-05T10:00:00.000Z';
  // Trois campagnes de A et trois brouillons sans Page créés au MÊME instant (le curseur ne doit en sauter aucune).
  ids.a1 = await campaign('A1', pageA, 'active', at);
  ids.a2 = await campaign('A2', pageA, 'paused', at);
  ids.a3 = await campaign('A3', pageA, 'draft', at);
  ids.b1 = await campaign('B1', pageB, 'active', at);
  ids.b2 = await campaign('B2', pageB, 'draft', at);
  ids.n1 = await campaign('N1', null, 'draft', at);
  ids.n2 = await campaign('N2', null, 'draft', at);
  await stats(ids.a1, 3000);
  await stats(ids.b1, 5000);
});

describe('GET campaigns?page_id : le menu des Pages', () => {
  it('rend les campagnes de la Page ET les brouillons sans Page, jamais celles d’une autre Page', async () => {
    const res = await list(`?page_id=${pageA}`);
    expect(res.status).toBe(200);
    expect(await namesOf(res)).toEqual(['A1', 'A2', 'A3', 'N1', 'N2']);
    expect(await namesOf(await list(`?page_id=${pageB}`))).toEqual(['B1', 'B2', 'N1', 'N2']);
  });

  it('sans page_id : toutes les campagnes, comme avant', async () => {
    expect(await namesOf(await list())).toEqual(['A1', 'A2', 'A3', 'B1', 'B2', 'N1', 'N2']);
  });

  it('avec un statut : seulement ce statut ; les brouillons sans Page ne passent que si le statut est « draft »', async () => {
    expect(await namesOf(await list(`?page_id=${pageA}&status=paused`))).toEqual(['A2']);
    expect(await namesOf(await list(`?page_id=${pageA}&status=draft`))).toEqual(['A3', 'N1', 'N2']);
  });

  it('un brouillon sans Page n’est jamais une campagne publiée : une campagne publiée sans Page n’apparaît pas', async () => {
    const svc = testServiceClient();
    const orphan = await campaign('ORPHELINE', null, 'draft', '2026-10-05T10:00:00.000Z');
    // Page supprimée après publication (ON DELETE SET NULL) : la campagne reste, sans Page.
    const moved = await svc.from('campaigns').update({ meta_campaign_id: '999000111' }).eq('id', orphan);
    expect(moved.error).toBeNull();
    for (const step of ['publishing', 'in_review', 'active'] as const) {
      expect((await svc.from('campaigns').update({ status: step }).eq('id', orphan)).error).toBeNull();
    }
    expect(await namesOf(await list(`?page_id=${pageA}`))).not.toContain('ORPHELINE');
    expect(await namesOf(await list())).toContain('ORPHELINE');
    await svc.from('campaigns').delete().eq('id', orphan);
  });

  it('curseur : avec le filtre, chaque ligne est lue exactement une fois (créées au même instant)', async () => {
    const seen: string[] = [];
    let cursor = '';
    for (let page = 0; page < 10; page += 1) {
      const res = await list(`?page_id=${pageA}&limit=2${cursor}`);
      expect(res.status).toBe(200);
      const body = (await json(res)) as unknown as {
        data: { name: string }[];
        next_cursor: string | null;
      };
      seen.push(...body.data.map((c) => c.name));
      if (body.next_cursor === null) break;
      cursor = `&cursor=${encodeURIComponent(body.next_cursor)}`;
    }
    expect([...seen].sort()).toEqual(['A1', 'A2', 'A3', 'N1', 'N2']);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('404 pour une Page inconnue ou d’un autre espace, 400 pour un identifiant mal formé', async () => {
    const stranger = await seedWorkspace();
    const foreign = await seedPage(stranger);
    expect((await list(`?page_id=${randomUUID()}`)).status).toBe(404);
    expect((await list(`?page_id=${foreign}`)).status).toBe(404);
    expect((await list('?page_id=pas-un-uuid')).status).toBe(400);
    expect((await list(`?page_id=${encodeURIComponent('x),status.eq.draft')}`)).status).toBe(400);
    // La Page de mon espace, dans l'espace d'un autre : 404 (l'espace lui-même n'est pas le sien).
    expect((await list(`?page_id=${pageA}`, stranger.owner, s.workspace.id)).status).toBe(404);
  });

  it('un lecteur peut filtrer (lecture seule), sans session : 401', async () => {
    expect((await list(`?page_id=${pageA}`, s.viewer)).status).toBe(200);
    expect((await list(`?page_id=${pageA}`, { ...s.owner, headers: {} })).status).toBe(401);
  });
});

describe('GET overview?page_id : l’accueil suit la Page', () => {
  interface Overview {
    counts: { active: number; in_review: number; paused: number; stopped: number; other: number };
    spent_month: { usd_cents: number };
    chart: { results: number; spend_usd_cents: number }[];
    campaigns: { name: string }[];
  }
  const read = async (query = ''): Promise<Overview> => {
    const res = await overview(query);
    expect(res.status).toBe(200);
    return (await json(res)) as unknown as Overview;
  };

  it('compteurs, dépensé du mois, graphique et tableau ne portent que sur la Page choisie (plus les brouillons sans Page)', async () => {
    const a = await read(`?range=month&page_id=${pageA}`);
    expect(a.counts).toEqual({ active: 1, in_review: 0, paused: 1, stopped: 0, other: 3 });
    expect(a.spent_month.usd_cents).toBe(3000);
    expect(a.chart.reduce((sum, d) => sum + d.spend_usd_cents, 0)).toBe(3000);
    expect(a.campaigns.map((c) => c.name).sort()).toEqual(['A1', 'A2', 'A3', 'N1', 'N2']);
    const b = await read(`?range=month&page_id=${pageB}`);
    expect(b.counts).toEqual({ active: 1, in_review: 0, paused: 0, stopped: 0, other: 3 });
    expect(b.spent_month.usd_cents).toBe(5000);
  });

  it('sans page_id : tout l’espace, comme avant', async () => {
    const all = await read('?range=month');
    expect(all.counts).toEqual({ active: 2, in_review: 0, paused: 1, stopped: 0, other: 4 });
    expect(all.spent_month.usd_cents).toBe(8000);
    expect(all.campaigns).toHaveLength(7);
  });

  it('404 pour une Page inconnue ou d’un autre espace, 400 pour un identifiant mal formé', async () => {
    const stranger = await seedWorkspace();
    const foreign = await seedPage(stranger);
    expect((await overview(`?page_id=${randomUUID()}`)).status).toBe(404);
    expect((await overview(`?page_id=${foreign}`)).status).toBe(404);
    expect((await overview('?page_id=pas-un-uuid')).status).toBe(400);
    expect((await overview(`?page_id=${pageA}`, stranger.owner, s.workspace.id)).status).toBe(404);
    expect((await overview(`?page_id=${pageA}`, { ...s.owner, headers: {} })).status).toBe(401);
    expect((await overview(`?page_id=${pageA}`, s.viewer)).status).toBe(200);
  });
});
