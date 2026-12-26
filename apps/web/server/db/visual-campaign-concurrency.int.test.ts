// S23 — concurrence RÉELLE de `use_visual_in_campaign` (migration 0029) contre le ménage (`claim_expired_visuals`, 0025) sur la vraie
// base locale : chaque appel part sur sa propre connexion, au même instant. PGlite n'a qu'une connexion et ne peut pas le prouver
// (supabase/tests/visual-campaign.test.mjs prouve les règles, les droits et les refus). Aucun appel à un fournisseur.
// Les horloges de ces tests sont en 1999 : le ménage ne touche JAMAIS aux visuels de développement (échéances en 2026).
import { randomUUID } from 'node:crypto';
import {
  claimExpiredVisuals,
  confirmVisualsDeleted,
  creditBalances,
  listVisuals,
  replaceVisualWithPhoto,
  setVisualChosen,
  useVisualInCampaign,
  type ServiceClient,
  type VisualRow,
} from '@pubeka/db';
import { createTestUser, testServiceClient, type TestUser } from '@pubeka/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const svc: ServiceClient = testServiceClient();
const DAY = 86_400_000;
const T0 = Date.parse('1999-12-30T12:00:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const CLAIM_NOW = at(2 * DAY); // tout visuel de 1999-12-31 est échu pour le ménage
const CHOOSE_NOW = at(0); // …mais pas encore pour le choix : sans le ménage, le choix passerait

interface Space {
  workspaceId: string;
  owner: TestUser;
  editor: TestUser;
  viewer: TestUser;
}
const spaces: Space[] = [];
const visualIds: string[] = [];
const campaignIds: string[] = [];

async function freshSpace(): Promise<Space> {
  const owner = await createTestUser({ label: 'vc-o' });
  const editor = await createTestUser({ label: 'vc-e' });
  const viewer = await createTestUser({ label: 'vc-v' });
  const ws = await svc.from('workspaces').select('id').eq('owner_id', owner.id).single();
  expect(ws.error).toBeNull();
  const workspaceId = ws.data?.id ?? '';
  const members = await svc.from('workspace_members').insert([
    {
      workspace_id: workspaceId,
      profile_id: editor.id,
      role: 'editor' as const,
      invited_by: owner.id,
    },
    {
      workspace_id: workspaceId,
      profile_id: viewer.id,
      role: 'viewer' as const,
      invited_by: owner.id,
    },
  ]);
  expect(members.error).toBeNull();
  const space = { workspaceId, owner, editor, viewer };
  spaces.push(space);
  return space;
}

async function makeVisuals(
  sp: Space,
  n: number,
  o: { expire?: string | null; kind?: 'image' | 'video'; createdAt?: string } = {},
): Promise<string[]> {
  const res = await svc
    .from('visuals')
    .insert(
      Array.from({ length: n }, () => ({
        workspace_id: sp.workspaceId,
        kind: o.kind ?? ('image' as const),
        spec: { version: 1 },
        scene_path: `${sp.workspaceId}/s23/${randomUUID()}.png`,
        files_expire_at: o.expire === undefined ? at(DAY) : o.expire,
        ...(o.createdAt === undefined ? {} : { created_at: o.createdAt }),
      })),
    )
    .select('id');
  expect(res.error).toBeNull();
  const ids = (res.data ?? []).map((r) => r.id);
  visualIds.push(...ids);
  return ids;
}
async function makeCampaigns(sp: Space, n: number): Promise<string[]> {
  const res = await svc
    .from('campaigns')
    .insert(Array.from({ length: n }, () => ({ workspace_id: sp.workspaceId, name: 'S23 course' })))
    .select('id');
  expect(res.error).toBeNull();
  const ids = (res.data ?? []).map((r) => r.id);
  campaignIds.push(...ids);
  return ids;
}
async function visualRow(id: string): Promise<VisualRow> {
  const r = await svc.from('visuals').select('*').eq('id', id).single();
  expect(r.error).toBeNull();
  if (r.data === null) throw new Error('visuel absent');
  return r.data;
}
async function campaignVisual(id: string): Promise<string | null> {
  const r = await svc.from('campaigns').select('visual_id').eq('id', id).single();
  expect(r.error).toBeNull();
  return r.data?.visual_id ?? null;
}
const use = (sp: Space, campaignId: string, visualId: string | null, now = CHOOSE_NOW) =>
  useVisualInCampaign(svc, { workspaceId: sp.workspaceId, campaignId, visualId, now });

let main: Space;
let other: Space;
beforeAll(async () => {
  main = await freshSpace();
  other = await freshSpace();
});
afterAll(async () => {
  if (campaignIds.length > 0) await svc.from('campaigns').delete().in('id', campaignIds);
  if (visualIds.length > 0) await svc.from('visuals').delete().in('id', visualIds);
});

describe('S23 ménage contre choix, au même instant (vraie base)', () => {
  it('S23 ménage : réservé puis choisi = refus ; choisi puis réservé = exclu — jamais « utilisé » avec des fichiers réservés', async () => {
    // 8 vagues de 10 duels : dans chaque duel un choix et deux ménages partent ensemble (le ménage prend tout ce qui est échu).
    const duels: { v: string; c: string; choice: Awaited<ReturnType<typeof use>> }[] = [];
    for (let wave = 0; wave < 8; wave += 1) {
      const vs = await makeVisuals(main, 10, { expire: at(DAY) });
      const cs = await makeCampaigns(main, 10);
      const results = await Promise.all(
        vs.map(async (v, i) => {
          const c = cs[i] ?? '';
          const claims = () => claimExpiredVisuals(svc, CLAIM_NOW, 1000, 3600);
          // L'ordre de départ alterne : le choix part tantôt avant, tantôt après le ménage.
          const choice =
            i % 2 === 0
              ? (await Promise.all([use(main, c, v), claims(), claims()]))[0]
              : (await Promise.all([claims(), use(main, c, v), claims()]))[1];
          return { v, c, choice };
        }),
      );
      duels.push(...results);
    }
    const N = duels.length;
    const vs = duels.map((d) => d.v);
    const cs = duels.map((d) => d.c);
    const choices = duels.map((d) => d.choice);
    let used = 0;
    let gone = 0;
    for (const [i, v] of vs.entries()) {
      const row = await visualRow(v);
      const choice = choices[i];
      // Invariant central : jamais les deux.
      expect(row.used_in_campaign && row.files_purge_claimed_at !== null).toBe(false);
      expect(row.used_in_campaign && row.files_deleted_at !== null).toBe(false);
      if (choice?.outcome === 'done') {
        used += 1;
        expect(row.used_in_campaign).toBe(true);
        expect(row.files_purge_claimed_at).toBeNull();
        expect(await campaignVisual(cs[i] ?? '')).toBe(v);
      } else {
        gone += 1;
        expect(choice?.outcome).toBe('gone');
        expect(choice?.reason).toBe('reserved');
        expect(row.used_in_campaign).toBe(false);
        expect(row.files_purge_claimed_at).not.toBeNull();
        expect(await campaignVisual(cs[i] ?? '')).toBeNull();
      }
    }
    expect(used + gone).toBe(N);
    // Ce que le ménage a réservé n'est jamais confirmé supprimé pour un visuel utilisé.
    const marked = await confirmVisualsDeleted(svc, vs, CLAIM_NOW);
    const deleted = await svc
      .from('visuals')
      .select('id')
      .in('id', vs)
      .not('files_deleted_at', 'is', null);
    expect(marked).toBe(gone);
    expect(deleted.data?.length).toBe(gone);
  });

  it('S23 choisi puis réservé = exclu : le ménage ne réserve ni ne supprime un visuel utilisé', async () => {
    const vs = await makeVisuals(main, 6, { expire: at(DAY) });
    const cs = await makeCampaigns(main, 6);
    for (const [i, v] of vs.entries())
      expect((await use(main, cs[i] ?? '', v)).outcome).toBe('done');
    const claimed = await claimExpiredVisuals(svc, CLAIM_NOW, 1000, 3600);
    expect(claimed.some((c) => vs.includes(c.visualId))).toBe(false);
    expect(await confirmVisualsDeleted(svc, vs, CLAIM_NOW)).toBe(0);
  });

  it('S23 le même choix 15 fois au même instant : une seule écriture (done), les autres noop', async () => {
    const [v] = await makeVisuals(main, 1);
    const [c] = await makeCampaigns(main, 1);
    const results = await Promise.all(
      Array.from({ length: 15 }, () => use(main, c ?? '', v ?? '')),
    );
    expect(results.filter((r) => r.outcome === 'done')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'noop')).toHaveLength(14);
    expect(await campaignVisual(c ?? '')).toBe(v);
  });

  it('S23 deux campagnes échangent leurs visuels au même instant : aucun interblocage, aucun visuel perdu (20 répétitions)', async () => {
    const reps = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const [v1, v2] = await makeVisuals(main, 2);
        const [a, b] = await makeCampaigns(main, 2);
        expect((await use(main, a ?? '', v1 ?? '')).outcome).toBe('done');
        expect((await use(main, b ?? '', v2 ?? '')).outcome).toBe('done');
        return { v1: v1 ?? '', v2: v2 ?? '', a: a ?? '', b: b ?? '' };
      }),
    );
    const outcomes = await Promise.all(
      reps.flatMap((r) => [use(main, r.a, r.v2), use(main, r.b, r.v1)]),
    );
    // Une erreur « deadlock detected » (40P01) ferait rejeter Promise.all : arriver ici suffit, on vérifie aussi l'état.
    expect(outcomes.every((o) => o.outcome === 'done')).toBe(true);
    for (const r of reps) {
      expect(await campaignVisual(r.a)).toBe(r.v2);
      expect(await campaignVisual(r.b)).toBe(r.v1);
      expect((await visualRow(r.v1)).used_in_campaign).toBe(true);
      expect((await visualRow(r.v2)).used_in_campaign).toBe(true);
    }
  });

  it('S23 libérer un visuel pendant qu’une autre campagne le choisit : « utilisé » reste vrai tant qu’une campagne le garde', async () => {
    const reps = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const [v1, v2] = await makeVisuals(main, 2);
        const [a, c] = await makeCampaigns(main, 2);
        expect((await use(main, a ?? '', v1 ?? '')).outcome).toBe('done');
        return { v1: v1 ?? '', v2: v2 ?? '', a: a ?? '', c: c ?? '' };
      }),
    );
    await Promise.all(reps.flatMap((r) => [use(main, r.a, r.v2, at(DAY)), use(main, r.c, r.v1)]));
    for (const r of reps) {
      expect(await campaignVisual(r.c)).toBe(r.v1);
      const v1 = await visualRow(r.v1);
      expect(v1.used_in_campaign).toBe(true);
      expect(v1.files_purge_claimed_at).toBeNull();
    }
  });
});

async function makePhoto(sp: Space): Promise<string> {
  const res = await svc
    .from('sources')
    .insert({
      workspace_id: sp.workspaceId,
      type: 'image' as const,
      file_path: `${sp.workspaceId}/s23/${randomUUID()}.jpg`,
    })
    .select('id')
    .single();
  expect(res.error).toBeNull();
  return res.data?.id ?? '';
}
/** Publie une campagne brouillon par les transitions permises (le visuel est déjà rattaché). */
async function publishCampaign(id: string): Promise<void> {
  for (const status of ['publishing', 'in_review', 'active'] as const) {
    const r = await svc.from('campaigns').update({ status }).eq('id', id);
    expect(r.error).toBeNull();
  }
}
async function campaignVersion(id: string): Promise<number> {
  const r = await svc.from('campaigns').select('version').eq('id', id).single();
  expect(r.error).toBeNull();
  return r.data?.version ?? -1;
}

describe('S23 0030 : version attendue, remplacement par une photo, copie (vraie base)', () => {
  it('S23 12 choix différents avec la même version attendue au même instant : un seul passe, les autres stale_version', async () => {
    const [c = ''] = await makeCampaigns(main, 1);
    const vs = await makeVisuals(main, 12, { expire: at(30 * DAY) });
    const ver = await campaignVersion(c);
    const rs = await Promise.all(
      vs.map((v) =>
        useVisualInCampaign(svc, {
          workspaceId: main.workspaceId,
          campaignId: c,
          visualId: v,
          now: CHOOSE_NOW,
          expectedVersion: ver,
        }),
      ),
    );
    expect(rs.filter((r) => r.outcome === 'done')).toHaveLength(1);
    expect(rs.filter((r) => r.outcome === 'stale_version')).toHaveLength(11);
    const winner = vs[rs.findIndex((r) => r.outcome === 'done')] ?? '';
    expect(await campaignVisual(c)).toBe(winner);
    for (const v of vs) expect((await visualRow(v)).used_in_campaign).toBe(v === winner);
    expect(await campaignVersion(c)).toBe(ver + 1);
  });

  it('S23 le même remplacement par une photo 10 fois au même instant : une seule écriture, les autres noop', async () => {
    const [c = ''] = await makeCampaigns(main, 1);
    const [v = ''] = await makeVisuals(main, 1, { expire: at(30 * DAY) });
    const photo = await makePhoto(main);
    expect((await use(main, c, v)).outcome).toBe('done');
    const ad = await svc
      .from('ads')
      .insert({ workspace_id: main.workspaceId, campaign_id: c, visual_id: v });
    expect(ad.error).toBeNull();
    await publishCampaign(c);
    const rs = await Promise.all(
      Array.from({ length: 10 }, () =>
        replaceVisualWithPhoto(svc, {
          workspaceId: main.workspaceId,
          campaignId: c,
          sourceId: photo,
          now: CHOOSE_NOW,
        }),
      ),
    );
    expect(rs.filter((r) => r.outcome === 'done')).toHaveLength(1);
    expect(rs.filter((r) => r.outcome === 'noop')).toHaveLength(9);
    expect(rs.flatMap((r) => r.releasedVisualIds)).toEqual([v]);
    const row = await visualRow(v);
    expect(row.used_in_campaign).toBe(false);
    expect(Date.parse(row.files_expire_at ?? '')).toBe(Date.parse(CHOOSE_NOW) + 7 * DAY);
    expect(await campaignVisual(c)).toBeNull();
    const ads = await svc.from('ads').select('visual_id').eq('campaign_id', c);
    expect((ads.data ?? []).every((a) => a.visual_id === null)).toBe(true);
  });

  it('S23 copie contre remplacement par une photo, au même instant (20 duels) : le visuel de la copie reste utilisé', async () => {
    for (let round = 0; round < 20; round += 1) {
      const [orig = ''] = await makeCampaigns(main, 1);
      const [v = ''] = await makeVisuals(main, 1, { expire: at(30 * DAY) });
      const photo = await makePhoto(main);
      expect((await use(main, orig, v)).outcome).toBe('done');
      await publishCampaign(orig);
      const copyInsert = () =>
        svc
          .from('campaigns')
          .insert({ workspace_id: main.workspaceId, name: 'S23 copie', visual_id: v })
          .select('id')
          .single();
      const swap = () =>
        replaceVisualWithPhoto(svc, {
          workspaceId: main.workspaceId,
          campaignId: orig,
          sourceId: photo,
          now: CHOOSE_NOW,
        });
      const [copy, swapped] =
        round % 2 === 0
          ? await Promise.all([copyInsert(), swap()])
          : ((await Promise.all([swap(), copyInsert()])).reverse() as [
              Awaited<ReturnType<typeof copyInsert>>,
              Awaited<ReturnType<typeof swap>>,
            ]);
      expect(copy.error).toBeNull();
      if (copy.data !== null) campaignIds.push(copy.data.id);
      expect(swapped.outcome).toBe('done');
      expect(await campaignVisual(copy.data?.id ?? '')).toBe(v);
      expect(await campaignVisual(orig)).toBeNull();
      // Invariant : la copie garde le visuel, il reste « utilisé » (jamais de fenêtre où le ménage le prendrait).
      expect((await visualRow(v)).used_in_campaign).toBe(true);
      const claimed = await claimExpiredVisuals(svc, at(10 * DAY), 1000, 3600);
      expect(claimed.map((x) => x.visualId)).not.toContain(v);
    }
  });
});

describe('S23 droits et lectures sur la vraie base', () => {
  it('S23 le choix d’un visuel d’un autre espace, ou pour la campagne d’un autre espace, est refusé sans rien écrire', async () => {
    const [v] = await makeVisuals(main, 1);
    const [c] = await makeCampaigns(main, 1);
    const [vOther] = await makeVisuals(other, 1);
    const [cOther] = await makeCampaigns(other, 1);
    expect((await use(main, c ?? '', vOther ?? '')).outcome).toBe('visual_not_found');
    expect((await use(main, cOther ?? '', v ?? '')).outcome).toBe('campaign_not_found');
    expect(await campaignVisual(c ?? '')).toBeNull();
    expect(await campaignVisual(cOther ?? '')).toBeNull();
  });

  it('S23 un utilisateur ne peut appeler ni le choix ni la libération (service_role seulement)', async () => {
    const [v] = await makeVisuals(main, 1);
    const [c] = await makeCampaigns(main, 1);
    const call = await main.owner.db.rpc('use_visual_in_campaign', {
      p_workspace: main.workspaceId,
      p_campaign: c ?? '',
      p_visual: v ?? '',
      p_now: CHOOSE_NOW,
    });
    expect(call.error).not.toBeNull();
    expect(await campaignVisual(c ?? '')).toBeNull();
    const direct = await main.owner.db
      .from('campaigns')
      .update({ visual_id: v ?? '' })
      .eq('id', c ?? '')
      .select('id');
    expect(direct.error !== null || direct.data.length === 0).toBe(true);
    expect(await campaignVisual(c ?? '')).toBeNull();
  });

  it('S23 « chosen » : l’éditeur choisit ; le lecteur et un autre espace n’y arrivent pas ; un visuel réservé est refusé par la base', async () => {
    const [v, reserved] = await makeVisuals(main, 2, { expire: '2099-01-01T00:00:00Z' });
    expect((await setVisualChosen(main.editor.db, main.workspaceId, v ?? '', true)).outcome).toBe(
      'done',
    );
    expect((await setVisualChosen(main.viewer.db, main.workspaceId, v ?? '', false)).outcome).toBe(
      'not_found',
    );
    expect((await setVisualChosen(other.owner.db, main.workspaceId, v ?? '', false)).outcome).toBe(
      'not_found',
    );
    expect((await visualRow(v ?? '')).chosen).toBe(true);
    await svc
      .from('visuals')
      .update({ files_purge_claimed_at: CLAIM_NOW })
      .eq('id', reserved ?? '');
    expect(
      (await setVisualChosen(main.owner.db, main.workspaceId, reserved ?? '', true)).outcome,
    ).toBe('gone');
    expect((await visualRow(reserved ?? '')).chosen).toBe(false);
  });

  it('S23 solde : un lecteur lit le solde de son espace ; un autre espace ne voit rien', async () => {
    const fund = await svc.from('credit_ledger').insert({
      workspace_id: main.workspaceId,
      bucket: 'purchased',
      kind: 'purchase',
      amount: 12,
    });
    expect(fund.error).toBeNull();
    expect((await creditBalances(main.viewer.db, main.workspaceId)).total).toBe(12);
    expect((await creditBalances(other.owner.db, main.workspaceId)).total).toBe(0);
  });

  it('S23 liste : curseur stable même avec la même date de création, filtres chosen / used / expiring / video, autre espace vide', async () => {
    const sp = await freshSpace();
    const same = '2026-12-25T10:00:00.123456+00:00';
    const five = await makeVisuals(sp, 5, { createdAt: same, expire: '2099-01-01T00:00:00Z' });
    const [video] = await makeVisuals(sp, 1, {
      kind: 'video',
      createdAt: '2026-12-24T10:00:00+00:00',
      expire: '2099-01-01T00:00:00Z',
    });
    const [soon] = await makeVisuals(sp, 1, {
      createdAt: '2026-12-23T10:00:00+00:00',
      expire: '2026-12-26T00:00:00Z',
    });
    const seen: string[] = [];
    let cursor: Awaited<ReturnType<typeof listVisuals>>['nextCursor'] = null;
    for (let page = 0; page < 10; page += 1) {
      const res = await listVisuals(sp.viewer.db, {
        workspaceId: sp.workspaceId,
        limit: 2,
        cursor,
      });
      seen.push(...res.items.map((i) => i.id));
      cursor = res.nextCursor;
      if (cursor === null) break;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    expect(new Set(seen)).toEqual(new Set([...five, video, soon]));
    const videos = await listVisuals(sp.viewer.db, {
      workspaceId: sp.workspaceId,
      filter: { kind: 'video' },
    });
    expect(videos.items.map((i) => i.id)).toEqual([video]);
    const expiring = await listVisuals(sp.viewer.db, {
      workspaceId: sp.workspaceId,
      filter: { expiringBefore: '2026-12-27T00:00:00Z' },
    });
    expect(expiring.items.map((i) => i.id)).toEqual([soon]);
    await setVisualChosen(sp.owner.db, sp.workspaceId, five[0] ?? '', true);
    const chosen = await listVisuals(sp.viewer.db, {
      workspaceId: sp.workspaceId,
      filter: { chosen: true },
    });
    expect(chosen.items.map((i) => i.id)).toEqual([five[0]]);
    const stranger = await listVisuals(other.owner.db, { workspaceId: sp.workspaceId });
    expect(stranger.items).toEqual([]);
  });
});
