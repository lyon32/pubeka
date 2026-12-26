// S23 — course RÉELLE entre la modification du rendu d'un visuel (`update_visual_render`, migration 0031) et la publication d'une
// campagne qui l'utilise (bascule vers `publishing`), sur la vraie base locale : chaque côté a sa propre connexion. PGlite n'a qu'une
// connexion (supabase/tests/visual-render-lock.test.mjs prouve la règle, les refus et les droits). Aucun appel à un fournisseur.
// Un côté tient sa transaction ouverte (une seule requête multi-instructions) ; l'autre part pendant ce temps. Le test
// attend que le premier côté tienne VRAIMENT ses verrous avant de lancer le second, et ne les lâche que quand le second est bloqué
// par lui (pg_blocking_pids) : aucun délai à régler, aucune horloge.
import { randomUUID } from 'node:crypto';
import {
  claimExpiredVisuals,
  updateVisualRender,
  useVisualInCampaign,
  type ServiceClient,
} from '@pubeka/db';
import { createTestUser, queryTestDb, testServiceClient } from '@pubeka/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const svc: ServiceClient = testServiceClient();
const visualIds: string[] = [];
const campaignIds: string[] = [];
let workspaceId = '';
let ownerId = '';

const LAYERS = [{ role: 'headline', text: 'Ancien' }];
const NEW_LAYERS = [{ role: 'headline', text: 'Nouveau' }];

beforeAll(async () => {
  const owner = await createTestUser({ label: 'vr-o' });
  ownerId = owner.id;
  const ws = await svc.from('workspaces').select('id').eq('owner_id', owner.id).single();
  expect(ws.error).toBeNull();
  workspaceId = ws.data?.id ?? '';
});
afterAll(async () => {
  if (campaignIds.length > 0) await svc.from('campaigns').delete().in('id', campaignIds);
  if (visualIds.length > 0) await svc.from('visuals').delete().in('id', visualIds);
});

const paths = (tag: string) => ({ '4:5': `${workspaceId}/vr/${tag}.4x5.png` });
async function makeVisual(): Promise<string> {
  const res = await svc
    .from('visuals')
    .insert({
      workspace_id: workspaceId,
      kind: 'image' as const,
      spec: { version: 1, rev: 0 },
      layers: LAYERS,
      render_paths: paths('r0'),
      scene_path: `${workspaceId}/vr/${randomUUID()}.png`,
      files_expire_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    })
    .select('id')
    .single();
  expect(res.error).toBeNull();
  const id = res.data?.id ?? '';
  visualIds.push(id);
  return id;
}
async function makeCampaign(visualId: string | null): Promise<string> {
  const res = await svc
    .from('campaigns')
    .insert({
      workspace_id: workspaceId,
      name: 'S23 verrou',
      created_by: ownerId,
      visual_id: visualId,
    })
    .select('id')
    .single();
  expect(res.error).toBeNull();
  const id = res.data?.id ?? '';
  campaignIds.push(id);
  return id;
}
async function rendered(id: string): Promise<{ rev: number; text: string }> {
  const r = await svc.from('visuals').select('spec, layers').eq('id', id).single();
  expect(r.error).toBeNull();
  const spec = r.data?.spec as { rev: number };
  const layers = r.data?.layers as { text: string }[];
  return { rev: spec.rev, text: layers[0]?.text ?? '' };
}
const edit = (visualId: string, rev = 0) =>
  updateVisualRender(svc, visualId, workspaceId, rev, {
    spec: { version: 1, rev },
    layers: NEW_LAYERS,
    renderPaths: paths(`r${String(rev + 1)}`),
  });
const flip = async (campaignId: string) => {
  const r = await svc.from('campaigns').update({ status: 'publishing' }).eq('id', campaignId);
  expect(r.error).toBeNull();
};

/**
 * Lance une transaction qui prend ses verrous, puis les GARDE jusqu'à ce qu'une autre session soit réellement bloquée par elle
 * (`pg_blocking_pids`) — ou 20 s au plus. Aucune durée à régler : si l'autre côté n'attend jamais (verrou absent), la transaction
 * reste ouverte et l'autre côté finit AVANT le commit, ce que les assertions voient. Rend la main quand la transaction tient ses verrous.
 */
async function holdUntilBlocked(statements: string): Promise<{ done: Promise<unknown> }> {
  const marker = randomUUID();
  const sql = `begin; /* ${marker} */ ${statements};
    do $hold$ begin
      for i in 1..400 loop
        perform pg_stat_clear_snapshot();
        exit when exists (select 1 from pg_stat_activity w where pg_backend_pid() = any (pg_blocking_pids(w.pid)));
        perform pg_sleep(0.05);
      end loop;
    end $hold$;
    commit;`;
  const running = queryTestDb(sql).catch((e: unknown) => e);
  for (let i = 0; i < 400; i += 1) {
    const rows = await queryTestDb<{ n: number }>(
      `select count(*)::int n from pg_stat_activity where wait_event = 'PgSleep' and query like $1`,
      [`%${marker}%`],
    );
    if ((rows[0]?.n ?? 0) > 0) return { done: running };
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('la transaction de test ne tient pas ses verrous');
}

describe('S23 modifier le rendu contre publier, au même instant (vraie base)', () => {
  it('S23 modification commencée AVANT : la publication attend son commit puis lit le NOUVEAU rendu', async () => {
    const v = await makeVisual();
    const c = await makeCampaign(v);
    const held = await holdUntilBlocked(
      `update public.visuals set spec = '{"version":1,"rev":1}', layers = '[{"role":"headline","text":"Nouveau"}]'
         where id = '${v}'`,
    );
    // La modification dort sous son verrou, rien n'est validé : la bascule doit attendre.
    await flip(c);
    // La bascule n'a pu rendre « publishing » visible qu'APRÈS le commit : la tâche de publication lit donc le nouveau rendu.
    expect(await rendered(v)).toEqual({ rev: 1, text: 'Nouveau' });
    await held.done;
  });

  it('S23 publication validée AVANT : la modification qui suit est refusée (visual_published), rien n’est écrit', async () => {
    const v = await makeVisual();
    const c = await makeCampaign(v);
    const held = await holdUntilBlocked(
      `update public.campaigns set status = 'publishing' where id = '${c}'`,
    );
    // La bascule dort, non validée, avec le verrou de la campagne puis du visuel : la modification attend, puis voit « publishing ».
    await expect(edit(v)).rejects.toMatchObject({
      code: 'conflict',
      opts: { meta: { reason: 'visual_published' } },
    });
    expect(await rendered(v)).toEqual({ rev: 0, text: 'Ancien' });
    await held.done;
  });

  it('S23 publication échouée (publishing → error) : la modification est libérée', async () => {
    const v = await makeVisual();
    const c = await makeCampaign(v);
    await flip(c);
    await expect(edit(v)).rejects.toMatchObject({ code: 'conflict' });
    const failed = await svc.from('campaigns').update({ status: 'error' }).eq('id', c);
    expect(failed.error).toBeNull();
    expect(await edit(v)).toBe(true);
    expect(await rendered(v)).toEqual({ rev: 1, text: 'Nouveau' });
  });

  it('S23 deux modifications au même instant : une seule passe, jamais deux', async () => {
    const v = await makeVisual();
    const results = await Promise.all([edit(v), edit(v), edit(v), edit(v)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await rendered(v)).rev).toBe(1);
  });

  it('S23 aucun interblocage : modifier, publier, choisir et ménage ensemble sur les mêmes visuels', async () => {
    const vs = await Promise.all(Array.from({ length: 12 }, makeVisual));
    const cs = await Promise.all(vs.map((v) => makeCampaign(v)));
    const outcomes = await Promise.allSettled(
      vs.flatMap((v, i) => {
        const c = cs[i] ?? '';
        return [
          edit(v),
          flip(c),
          useVisualInCampaign(svc, {
            workspaceId,
            campaignId: c,
            visualId: v,
            now: new Date().toISOString(),
          }),
          claimExpiredVisuals(svc, '1999-12-31T12:00:00Z', 1000, 3600),
          edit(v),
        ];
      }),
    );
    for (const o of outcomes) {
      if (o.status === 'rejected') {
        // Seul refus attendu : la modification qui perd contre la publication.
        expect(o.reason).toMatchObject({ code: 'conflict' });
      }
    }
    // Chaque visuel est cohérent : modifié une fois au plus, jamais d'un état à moitié écrit.
    for (const v of vs) {
      const r = await rendered(v);
      expect(r.rev === 0 ? r.text === 'Ancien' : r.rev === 1 && r.text === 'Nouveau').toBe(true);
    }
  });
});
