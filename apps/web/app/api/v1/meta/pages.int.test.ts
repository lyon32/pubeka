// Pages Facebook contre la pile Supabase locale et la fausse Meta : les 5 cas de chaque route
// (API_SPEC §15), limite de la formule (TR-PLA-08), changement de Page sans verrou de période (EC-CAMP-03, 28/12/2026).
import { randomUUID } from 'node:crypto';
import { createFullMetaConnector, FakeMetaConnector } from '@pubeka/core';
import { getEnv } from '@pubeka/shared';
import {
  describeRoute,
  na,
  seedWorkspace,
  testServiceClient,
  type SeededWorkspace,
} from '@pubeka/testing';
import { beforeAll, expect } from 'vitest';
import { GET as listPages } from '../workspaces/[workspaceId]/pages/route';
import { PUT as replacePages } from '../workspaces/[workspaceId]/pages/active/route';
import { PATCH as updatePage } from '../workspaces/[workspaceId]/pages/[pageId]/route';
import { POST as healthCheck } from '../workspaces/[workspaceId]/meta/connections/[connectionId]/health-check/route';
import { call, conn, connectWorkspace, connectionRows, idOf, json, ws } from './int-support';

let seeded: SeededWorkspace;

beforeAll(async () => {
  seeded = await seedWorkspace();
});

const pageParams = (workspaceId: string, pageId: string) => ({
  params: Promise.resolve({ workspaceId, pageId }),
});

/** Espace connecté à Meta (la fausse Meta renvoie une Page, choisie d'office) + Pages ajoutées. */
async function connectedWith(extraPages: number, plan?: 'pro') {
  const s = await seedWorkspace();
  await connectWorkspace(s);
  const svc = testServiceClient();
  if (plan !== undefined) {
    const now = Date.now();
    const sub = await svc.from('subscriptions').insert({
      workspace_id: s.workspace.id,
      plan_code: plan,
      status: 'active',
      period_start: new Date(now - 86_400_000).toISOString(),
      period_end: new Date(now + 29 * 86_400_000).toISOString(),
    });
    expect(sub.error).toBeNull();
  }
  for (let i = 0; i < extraPages; i += 1) {
    const r = await svc.from('pages').insert({
      workspace_id: s.workspace.id,
      meta_page_id: `20000000010${String(i)}`,
      name: `Page ${String(i)}`,
    });
    expect(r.error).toBeNull();
  }
  const { data } = await svc
    .from('pages')
    .select('id, meta_page_id, active, name')
    .eq('workspace_id', s.workspace.id)
    .order('meta_page_id');
  const pages = data ?? [];
  const first = pages.find((p) => p.active);
  const others = pages.filter((p) => !p.active);
  if (first === undefined) throw new Error('Page active attendue');
  return { s, first, others };
}

function patch(s: SeededWorkspace, user: SeededWorkspace['owner'], pageId: string, body: unknown) {
  return updatePage(
    call('PATCH', `/workspaces/${s.workspace.id}/pages/${pageId}`, user.headers, body),
    pageParams(s.workspace.id, pageId),
  );
}

function replace(s: SeededWorkspace, user: SeededWorkspace['owner'], pageIds: string[]) {
  return replacePages(
    call('PUT', `/workspaces/${s.workspace.id}/pages/active`, user.headers, { page_ids: pageIds }),
    ws(s.workspace.id),
  );
}

describeRoute('listPages', {
  success: async () => {
    const { s, first } = await connectedWith(1);
    for (const user of [s.owner, s.editor, s.viewer]) {
      const res = await listPages(
        call('GET', `/workspaces/${s.workspace.id}/pages`, user.headers),
        ws(s.workspace.id),
      );
      expect(res.status).toBe(200);
      const body = (await json(res)) as {
        data: { id: string; active: boolean; ad_address: string }[];
        quotas: { pages_active: number; pages_limit: number };
      };
      expect(body.data).toHaveLength(2);
      expect(body.data.find((p) => p.id === first.id)).toMatchObject({
        active: true,
        ad_address: 'vous',
      });
      expect(body.quotas).toEqual({ pages_active: 1, pages_limit: 1 });
      expect(JSON.stringify(body)).not.toMatch(/token|sealed/i);
    }
  },
  unauthenticated: async () => {
    const id = seeded.workspace.id;
    expect((await listPages(call('GET', `/workspaces/${id}/pages`, {}), ws(id))).status).toBe(401);
  },
  otherWorkspace: async () => {
    const id = seeded.strangerWorkspace.id;
    const res = await listPages(
      call('GET', `/workspaces/${id}/pages`, seeded.owner.headers),
      ws(id),
    );
    expect(res.status).toBe(404);
  },
  forbiddenRole: na('tout membre voit les Pages (SECURITY_NOTES §2.3)'),
  invalidBody: na('GET sans corps'),
  extra: {
    'EC-META-03 : GET rend lost et out_of_plan calculés par le serveur (perdue ≠ hors formule, jamais les deux)':
      async () => {
        const { s, first, others } = await connectedWith(2);
        const lostId = others[0]?.id ?? '';
        const idleId = others[1]?.id ?? '';
        await testServiceClient()
          .from('pages')
          .update({ lost_at: new Date().toISOString() })
          .eq('id', lostId);
        const res = await listPages(
          call('GET', `/workspaces/${s.workspace.id}/pages`, s.viewer.headers),
          ws(s.workspace.id),
        );
        const body = (await json(res)) as {
          data: { id: string; active: boolean; lost: boolean; out_of_plan: boolean }[];
        };
        const by = (id: string) => body.data.find((p) => p.id === id);
        expect(by(first.id)).toMatchObject({ active: true, lost: false, out_of_plan: false });
        expect(by(lostId)).toMatchObject({ active: false, lost: true, out_of_plan: false });
        expect(by(idleId)).toMatchObject({ active: false, lost: false, out_of_plan: true });
        expect(JSON.stringify(body)).not.toContain('lost_at');
      },
    'EC-META-03 : le client ne peut ni poser ni retirer la marque de perte (colonne en lecture seule)':
      async () => {
        const { first } = await connectedWith(0);
        const mine = await seedWorkspace();
        await connectWorkspace(mine);
        const page = await testServiceClient()
          .from('pages')
          .select('id')
          .eq('workspace_id', mine.workspace.id)
          .single();
        const attempt = await mine.owner.db
          .from('pages')
          .update({ lost_at: new Date().toISOString() })
          .eq('id', page.data?.id ?? '');
        expect(attempt.error).not.toBeNull();
        const row = await testServiceClient()
          .from('pages')
          .select('lost_at')
          .eq('id', first.id)
          .single();
        expect(row.data?.lost_at).toBeNull();
      },
    'EC-CAMP-03 : plus de verrou de période, même après une campagne lancée avec la Page':
      async () => {
        const { s, first } = await connectedWith(0);
        const day = 24 * 60 * 60 * 1000;
        const { data: sub } = await testServiceClient()
          .from('subscriptions')
          .insert({
            workspace_id: s.workspace.id,
            plan_code: 'starter',
            status: 'active',
            period_start: new Date(Date.now() - 5 * day).toISOString(),
            period_end: new Date(Date.now() + 25 * day).toISOString(),
          })
          .select('period_start')
          .single();
        await testServiceClient()
          .from('page_activations')
          .insert({
            workspace_id: s.workspace.id,
            page_id: first.id,
            period_start: sub?.period_start ?? '',
            first_campaign_at: new Date(Date.now() - 4 * day).toISOString(),
          });
        const res = await listPages(
          call('GET', `/workspaces/${s.workspace.id}/pages`, s.owner.headers),
          ws(s.workspace.id),
        );
        const body = (await json(res)) as { data: Record<string, unknown>[] };
        expect(body.data.find((p) => p.id === first.id)).not.toHaveProperty('locked_for_period');
      },
  },
});

describeRoute('updatePage', {
  success: async () => {
    const { s, first, others } = await connectedWith(1);
    const second = others[0]?.id ?? '';
    // Changer de Page : désactiver l'actuelle, activer l'autre (Starter : une seule Page).
    const off = await patch(s, s.owner, first.id, { active: false });
    expect(off.status).toBe(200);
    expect(await json(off)).toMatchObject({ id: first.id, active: false });
    const on = await patch(s, s.owner, second, { active: true });
    expect(on.status).toBe(200);
    expect(await json(on)).toMatchObject({ id: second, active: true });
    // L'éditeur règle la langue et le ton des pubs, pas l'activation.
    const settings = await patch(s, s.editor, second, { ad_language: 'en', ad_address: 'tu' });
    expect(settings.status).toBe(200);
    expect(await json(settings)).toMatchObject({
      ad_language: 'en',
      ad_address: 'tu',
      active: true,
    });
  },
  unauthenticated: async () => {
    const id = seeded.workspace.id;
    const pageId = randomUUID();
    const res = await updatePage(
      call('PATCH', `/workspaces/${id}/pages/${pageId}`, {}, { active: true }),
      pageParams(id, pageId),
    );
    expect(res.status).toBe(401);
  },
  otherWorkspace: async () => {
    const { s, first } = await connectedWith(0);
    // Page d'un autre espace, dans mon espace ou dans le sien : toujours 404, rien ne change.
    const mine = await patch(s, s.stranger, first.id, { ad_language: 'en' });
    expect(mine.status).toBe(404);
    const res = await updatePage(
      call('PATCH', `/workspaces/${s.strangerWorkspace.id}/pages/${first.id}`, s.stranger.headers, {
        ad_language: 'en',
      }),
      pageParams(s.strangerWorkspace.id, first.id),
    );
    expect(res.status).toBe(404);
    const row = await testServiceClient()
      .from('pages')
      .select('ad_language')
      .eq('id', first.id)
      .single();
    expect(row.data?.ad_language).toBe('fr');
  },
  forbiddenRole: async () => {
    const { s, first, others } = await connectedWith(1);
    expect((await patch(s, s.viewer, first.id, { ad_language: 'en' })).status).toBe(403);
    // L'éditeur ne peut pas activer ni désactiver une Page (propriétaire seulement).
    const res = await patch(s, s.editor, others[0]?.id ?? '', { active: true });
    expect(res.status).toBe(403);
    expect((await json(res)).code).toBe('role_insufficient');
    expect((await patch(s, s.editor, first.id, { active: false })).status).toBe(403);
  },
  invalidBody: async () => {
    const { s, first } = await connectedWith(0);
    for (const body of [
      {},
      { active: 'oui' },
      { ad_language: 'de' },
      { ad_address: 'on' },
      { inconnu: 1 },
    ]) {
      expect((await patch(s, s.owner, first.id, body)).status).toBe(400);
    }
    const bad = await updatePage(
      call('PATCH', `/workspaces/${s.workspace.id}/pages/pas-un-uuid`, s.owner.headers, {
        active: true,
      }),
      pageParams(s.workspace.id, 'pas-un-uuid'),
    );
    expect(bad.status).toBe(400);
  },
  extra: {
    'TR-PLA-08 : au-delà de la limite de la formule → 402 page_limit_reached avec la formule à proposer':
      async () => {
        const { s, others } = await connectedWith(1);
        const second = others[0]?.id ?? '';
        const res = await patch(s, s.owner, second, { active: true });
        expect(res.status).toBe(402);
        const body = await json(res);
        expect(body.code).toBe('page_limit_reached');
        expect(body.meta).toMatchObject({ pages_limit: 1, upgrade_to: 'pro' });
        const row = await testServiceClient()
          .from('pages')
          .select('active')
          .eq('id', second)
          .single();
        expect(row.data?.active).toBe(false);
      },
    'la formule Pro permet 3 Pages actives, pas 4': async () => {
      const { s, others } = await connectedWith(3, 'pro');
      for (const page of others.slice(0, 2)) {
        expect((await patch(s, s.owner, page.id, { active: true })).status).toBe(200);
      }
      const res = await patch(s, s.owner, others[2]?.id ?? '', { active: true });
      expect(res.status).toBe(402);
      expect((await json(res)).meta).toMatchObject({ pages_limit: 3, upgrade_to: 'business' });
    },
    'EC-CAMP-03 (remplacé le 28/12/2026) : une Page se quitte tout de suite, même après une campagne de la période (plus de 409 page_locked)':
      async () => {
        const { s, first, others } = await connectedWith(1, 'pro');
        const { data: sub } = await testServiceClient()
          .from('subscriptions')
          .select('period_start')
          .eq('workspace_id', s.workspace.id)
          .single();
        await testServiceClient()
          .from('page_activations')
          .insert({
            workspace_id: s.workspace.id,
            page_id: first.id,
            period_start: sub?.period_start ?? '',
            first_campaign_at: new Date().toISOString(),
          });
        const res = await patch(s, s.owner, first.id, { active: false });
        expect(res.status).toBe(200);
        expect(await json(res)).toMatchObject({ id: first.id, active: false });
        const second = await patch(s, s.owner, others[0]?.id ?? '', { active: true });
        expect(second.status).toBe(200);
      },
    'EC-META-03 : activer une Page perdue → 409 conflict page_lost, rien n’est écrit (la désactiver reste permis)':
      async () => {
        const { s, others } = await connectedWith(1, 'pro');
        const lostId = others[0]?.id ?? '';
        await testServiceClient()
          .from('pages')
          .update({ lost_at: new Date().toISOString() })
          .eq('id', lostId);
        const res = await patch(s, s.owner, lostId, { active: true, ad_language: 'en' });
        expect(res.status).toBe(409);
        const body = await json(res);
        expect(body.code).toBe('conflict');
        expect(body.meta).toMatchObject({ reason: 'page_lost' });
        const row = await testServiceClient()
          .from('pages')
          .select('active, ad_language')
          .eq('id', lostId)
          .single();
        expect(row.data).toEqual({ active: false, ad_language: 'fr' });
        expect((await patch(s, s.owner, lostId, { active: false })).status).toBe(200);
      },
    'EC-META-06 : activer une Page sans droit de publicité → 409 conflict page_no_ads_right, rien n’est écrit ; droit inconnu (null) : permis ; la liste dit le droit':
      async () => {
        const { s, others } = await connectedWith(2, 'pro');
        const [denied, unknown] = [others[0]?.id ?? '', others[1]?.id ?? ''];
        await testServiceClient().from('pages').update({ can_advertise: false }).eq('id', denied);
        const refused = await patch(s, s.owner, denied, { active: true });
        expect(refused.status).toBe(409);
        const body = await json(refused);
        expect(body.code).toBe('conflict');
        expect(body.meta).toMatchObject({ reason: 'page_no_ads_right' });
        const row = await testServiceClient()
          .from('pages')
          .select('active')
          .eq('id', denied)
          .single();
        expect(row.data).toEqual({ active: false });
        expect((await patch(s, s.owner, unknown, { active: true })).status).toBe(200);
        const list = await listPages(
          call('GET', `/workspaces/${s.workspace.id}/pages`, s.owner.headers),
          ws(s.workspace.id),
        );
        const view = (await json(list)) as {
          data: { id: string; can_advertise: boolean | null }[];
        };
        expect(view.data.find((p) => p.id === denied)?.can_advertise).toBe(false);
        expect(view.data.find((p) => p.id === unknown)?.can_advertise).toBeNull();
      },
    'EC-META-06 : remplacer les Pages actives par une Page sans droit → 409 page_no_ads_right ; une Page déjà active qui a perdu le droit peut y rester':
      async () => {
        const { s, first, others } = await connectedWith(1, 'pro');
        await testServiceClient()
          .from('pages')
          .update({ can_advertise: false })
          .eq('id', others[0]?.id ?? '');
        const refused = await replace(s, s.owner, [others[0]?.id ?? '']);
        expect(refused.status).toBe(409);
        expect((await json(refused)).meta).toMatchObject({ reason: 'page_no_ads_right' });
        await testServiceClient().from('pages').update({ can_advertise: false }).eq('id', first.id);
        expect((await replace(s, s.owner, [first.id])).status).toBe(200);
      },
    'EC-META-03 : sans pages_show_list (ou autorisations inconnues) une liste de Pages ne prouve rien : aucune Page marquée ni désactivée ; avec, la Page non rendue est perdue':
      async () => {
        const { s, others } = await connectedWith(1);
        const gone = others[0]?.id ?? '';
        const [connection] = await connectionRows(s.workspace.id);
        const fake = createFullMetaConnector(getEnv(), () => new Date());
        if (!(fake instanceof FakeMetaConnector)) throw new Error('fausse Meta attendue');
        const run = () =>
          healthCheck(
            call(
              'POST',
              `/workspaces/${s.workspace.id}/meta/connections/${idOf(connection)}/health-check`,
              s.owner.headers,
            ),
            conn(s.workspace.id, idOf(connection)),
          );
        const row = async () =>
          (
            await testServiceClient()
              .from('pages')
              .select('active, lost_at')
              .eq('id', gone)
              .single()
          ).data;
        await testServiceClient().from('pages').update({ active: true }).eq('id', gone);
        try {
          fake.simulateGrantedPermissions(['ads_management', 'ads_read']);
          expect((await run()).status).toBe(200);
          expect(await row()).toEqual({ active: true, lost_at: null });
          fake.simulateGrantedPermissions(['pages_show_list', 'ads_read']);
          expect((await run()).status).toBe(200);
          expect((await row())?.active).toBe(false);
          expect((await row())?.lost_at).not.toBeNull();
        } finally {
          fake.simulateGrantedPermissions([
            'pages_show_list',
            'ads_management',
            'ads_read',
            'business_management',
            'pages_read_engagement',
          ]);
        }
      },
    'EC-META-03 : sans ads_read ni ads_management, un compte publicitaire connu n’est ni supprimé ni désactivé':
      async () => {
        const { s } = await connectedWith(0);
        const [connection] = await connectionRows(s.workspace.id);
        const svc = testServiceClient();
        const extra = await svc
          .from('ad_accounts')
          .insert({
            workspace_id: s.workspace.id,
            meta_connection_id: idOf(connection),
            meta_ad_account_id: 'act_100000000777',
            name: 'Compte absent de la liste',
          })
          .select('id')
          .single();
        expect(extra.error).toBeNull();
        const fake = createFullMetaConnector(getEnv(), () => new Date());
        if (!(fake instanceof FakeMetaConnector)) throw new Error('fausse Meta attendue');
        const run = () =>
          healthCheck(
            call(
              'POST',
              `/workspaces/${s.workspace.id}/meta/connections/${idOf(connection)}/health-check`,
              s.owner.headers,
            ),
            conn(s.workspace.id, idOf(connection)),
          );
        const exists = async () =>
          (
            await svc
              .from('ad_accounts')
              .select('id')
              .eq('id', extra.data?.id ?? '')
          ).data?.length === 1;
        try {
          fake.simulateGrantedPermissions(['pages_show_list']);
          expect((await run()).status).toBe(200);
          expect(await exists()).toBe(true);
          fake.simulateGrantedPermissions(['pages_show_list', 'ads_read']);
          expect((await run()).status).toBe(200);
          expect(await exists()).toBe(false);
        } finally {
          fake.simulateGrantedPermissions([
            'pages_show_list',
            'ads_management',
            'ads_read',
            'business_management',
            'pages_read_engagement',
          ]);
        }
      },
    'EC-META-03 : une synchronisation complète marque la Page que Meta ne rend plus (désactivée), et la rétablit quand Meta la rend':
      async () => {
        const { s, first, others } = await connectedWith(1);
        const gone = others[0]?.id ?? '';
        const [connection] = await connectionRows(s.workspace.id);
        const run = () =>
          healthCheck(
            call(
              'POST',
              `/workspaces/${s.workspace.id}/meta/connections/${idOf(connection)}/health-check`,
              s.owner.headers,
            ),
            conn(s.workspace.id, idOf(connection)),
          );
        const lostAt = async (id: string) =>
          (await testServiceClient().from('pages').select('lost_at, active').eq('id', id).single())
            .data;
        // La fausse Meta ne rend que la Page « 200000000001 » : l'autre est perdue ; celle rendue ne l'est pas.
        await testServiceClient().from('pages').update({ active: true }).eq('id', gone);
        expect((await run()).status).toBe(200);
        expect((await lostAt(gone))?.active).toBe(false);
        expect((await lostAt(gone))?.lost_at).not.toBeNull();
        expect((await lostAt(first.id))?.lost_at).toBeNull();
        // Rejouer ne change pas la date de la perte.
        const dated = (await lostAt(gone))?.lost_at;
        expect((await run()).status).toBe(200);
        expect((await lostAt(gone))?.lost_at).toBe(dated);
        // Meta la rend de nouveau (même identifiant que la fausse Meta) : elle redevient normale, mais reste inactive.
        const svc = testServiceClient();
        await svc.from('pages').update({ lost_at: new Date().toISOString() }).eq('id', first.id);
        expect((await run()).status).toBe(200);
        expect((await lostAt(first.id))?.lost_at).toBeNull();
      },
    'EC-META-03 (29/12/2026) : une Page perdue puis retrouvée seule redevient normale mais reste inactive, à deux synchronisations de suite':
      async () => {
        const { s, first } = await connectedWith(0);
        const [connection] = await connectionRows(s.workspace.id);
        const run = () =>
          healthCheck(
            call(
              'POST',
              `/workspaces/${s.workspace.id}/meta/connections/${idOf(connection)}/health-check`,
              s.owner.headers,
            ),
            conn(s.workspace.id, idOf(connection)),
          );
        const state = async () =>
          (
            await testServiceClient()
              .from('pages')
              .select('lost_at, active')
              .eq('id', first.id)
              .single()
          ).data;
        // La fausse Meta ne rend que cette Page : elle est perdue et inactive, puis Meta la rend de nouveau.
        await testServiceClient()
          .from('pages')
          .update({ active: false, lost_at: new Date().toISOString() })
          .eq('id', first.id);
        expect((await run()).status).toBe(200);
        expect(await state()).toEqual({ lost_at: null, active: false });
        expect((await run()).status).toBe(200);
        expect(await state()).toEqual({ lost_at: null, active: false });
      },
    'un espace en lecture seule refuse la modification (403 workspace_read_only)': async () => {
      const { s, first } = await connectedWith(0);
      await testServiceClient()
        .from('workspaces')
        .update({ status: 'read_only' })
        .eq('id', s.workspace.id);
      const res = await patch(s, s.owner, first.id, { ad_language: 'en' });
      expect(res.status).toBe(403);
      expect((await json(res)).code).toBe('workspace_read_only');
    },
    'activation refusée : la langue demandée dans la même requête n’est pas appliquée':
      async () => {
        const { s, others } = await connectedWith(1);
        const second = others[0]?.id ?? '';
        const res = await patch(s, s.owner, second, { active: true, ad_language: 'en' });
        expect(res.status).toBe(402);
        const row = await testServiceClient()
          .from('pages')
          .select('ad_language')
          .eq('id', second)
          .single();
        expect(row.data?.ad_language).toBe('fr');
      },
  },
});
