// Routes « visuels » et solde de crédits contre la pile Supabase locale (vraie base, vraie RLS, vrai stockage privé). Aucun appel réel :
// fournisseurs et IA sont de faux objets. Chaque test crée son espace ; aucune table partagée n'est vidée.
import { randomUUID } from 'node:crypto';
import { describeRoute, na, seedWorkspace, type SeededWorkspace } from '@pubeka/testing';
import { afterAll, beforeAll, expect } from 'vitest';
import {
  balance,
  dropModels,
  fakeFal,
  fund,
  json,
  seedModels,
} from '../generations/generations-support';
import { overrideVisualDeps } from './services';
import {
  balanceOf,
  dropEditModel,
  EDIT_MODEL,
  seedEditModel,
  choose,
  detail,
  edit,
  fakeDesigner,
  format,
  list,
  seedVisual,
  svc,
} from './visuals-support';

let s: SeededWorkspace;
beforeAll(async () => {
  await seedModels();
  await seedEditModel();
  s = await seedWorkspace();
  await fund(s.workspace.id, 400);
});
afterAll(async () => {
  overrideVisualDeps(undefined);
  await dropEditModel();
  await dropModels();
});

interface V {
  id: string;
  status: string;
  chosen: boolean;
  rev: number | null;
  spec_version: number;
  formats: Record<string, string>;
  download_urls?: Record<string, string>;
  layers: { role: string; text?: string }[];
  overflow: { role: string; reason: string; min_font_px: number }[];
}
const as = async <T>(res: Response): Promise<T> => (await json(res)) as unknown as T;
const problem = (res: Response) => as<{ code: string; meta?: Record<string, unknown> }>(res);
/** Une réponse ne montre jamais un chemin de stockage : on retire les adresses signées puis on cherche les marques de chemin. */
function assertNoPath(body: unknown): void {
  const text = JSON.stringify(body).replaceAll(/https?:\/\/[^"]+/g, '');
  for (const mark of ['scene_path', 'render_paths', 'cutout', '.png', `${s.workspace.id}/`]) {
    expect(text).not.toContain(mark);
  }
}
const SET_CONTACT = { layers: [{ role: 'contact', op: 'set_text', value: '+237 6 99 00 11 22' }] };

describeRoute('listVisuals', {
  success: async () => {
    const mine = await seedWorkspace();
    const a = await seedVisual(mine);
    const res = await list(mine, mine.owner);
    expect(res.status).toBe(200);
    const body = await as<{ data: V[]; next_cursor: string | null }>(res);
    expect(body.data.map((v) => v.id)).toEqual([a.id]);
    expect(body.data[0]).toMatchObject({ status: 'ready', spec_version: 1, rev: 0 });
    expect(Object.keys(body.data[0]?.formats ?? {}).sort()).toEqual(['4:5', 'scene']);
    expect(body.next_cursor).toBeNull();
    assertNoPath(body);
    // Tout rôle lit, lecteur compris.
    expect((await list(mine, mine.viewer)).status).toBe(200);
  },
  unauthenticated: async () => {
    expect((await list(s, { headers: {} })).status).toBe(401);
  },
  otherWorkspace: async () => {
    expect((await list(s, s.stranger)).status).toBe(404);
  },
  forbiddenRole: na('lecture ouverte à tout membre, lecteur compris : aucun rôle n’est refusé'),
  invalidBody: async () => {
    for (const q of [
      '?filter=nope',
      '?limit=0',
      '?limit=101',
      '?limit=abc',
      '?cursor=%%%',
      '?x=1',
    ]) {
      expect((await list(s, s.owner, q)).status).toBe(400);
    }
  },
  extra: {
    'curseur opaque : deux pages sans doublon ni trou, chaque visuel une seule fois': async () => {
      const mine = await seedWorkspace();
      const base = Date.now();
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const made = await seedVisual(mine, {
          row: { created_at: new Date(base - i * 1000).toISOString() },
        });
        ids.push(made.id);
      }
      const first = await as<{ data: V[]; next_cursor: string | null }>(
        await list(mine, mine.owner, '?limit=2'),
      );
      expect(first.data.map((v) => v.id)).toEqual(ids.slice(0, 2));
      expect(first.next_cursor).not.toBeNull();
      expect(first.next_cursor).not.toContain(mine.workspace.id);
      const second = await as<{ data: V[]; next_cursor: string | null }>(
        await list(
          mine,
          mine.owner,
          `?limit=2&cursor=${encodeURIComponent(first.next_cursor ?? '')}`,
        ),
      );
      expect(second.data.map((v) => v.id)).toEqual(ids.slice(2));
      expect(second.next_cursor).toBeNull();
    },
    'filtres, visuels réservés par le ménage masqués sauf include_expired (alors expired, sans adresse)':
      async () => {
        const mine = await seedWorkspace();
        const plain = await seedVisual(mine);
        const picked = await seedVisual(mine, { row: { chosen: true } });
        const reserved = await seedVisual(mine, {
          row: { files_purge_claimed_at: new Date().toISOString() },
        });
        const ids = async (q: string) =>
          (await as<{ data: V[] }>(await list(mine, mine.owner, q))).data.map((v) => v.id).sort();
        expect(await ids('')).toEqual([plain.id, picked.id].sort());
        expect(await ids('?filter=chosen')).toEqual([picked.id]);
        expect(await ids('?filter=video')).toEqual([]);
        const all = await as<{ data: V[] }>(await list(mine, mine.owner, '?include_expired=true'));
        const gone = all.data.find((v) => v.id === reserved.id);
        expect(gone).toMatchObject({ status: 'expired', formats: {} });
      },
    'un visuel d’un autre espace n’apparaît jamais': async () => {
      const mine = await seedWorkspace();
      await seedVisual(mine);
      const other = await seedWorkspace();
      const body = await as<{ data: V[] }>(await list(other, other.owner));
      expect(body.data).toEqual([]);
    },
  },
});

describeRoute('getVisual', {
  success: async () => {
    const v = await seedVisual(s);
    const res = await detail(s, s.viewer, v.id);
    expect(res.status).toBe(200);
    const body = await as<V>(res);
    expect(body).toMatchObject({ id: v.id, status: 'ready', chosen: false });
    expect(Object.keys(body.download_urls ?? {}).sort()).toEqual(['4:5', 'scene']);
    expect(body.layers.map((l) => l.role)).toEqual(['headline', 'price', 'contact']);
    assertNoPath(body);
  },
  unauthenticated: async () => {
    expect((await detail(s, { headers: {} }, randomUUID())).status).toBe(401);
  },
  otherWorkspace: async () => {
    const v = await seedVisual(s);
    const res = await detail(s, s.stranger, v.id);
    expect(res.status).toBe(404);
    const mine = await seedWorkspace();
    expect((await detail(mine, mine.owner, v.id)).status).toBe(404);
  },
  forbiddenRole: na('lecture ouverte à tout membre, lecteur compris'),
  invalidBody: async () => {
    expect((await detail(s, s.owner, 'pas-un-uuid')).status).toBe(400);
  },
  extra: {
    '410 gone : fichiers réservés par le ménage, supprimés ou échus': async () => {
      for (const row of [
        { files_purge_claimed_at: new Date().toISOString() },
        { files_deleted_at: new Date().toISOString() },
        { files_expire_at: new Date(Date.now() - 1000).toISOString() },
      ]) {
        const v = await seedVisual(s, { row });
        const res = await detail(s, s.owner, v.id);
        expect(res.status).toBe(410);
        expect((await problem(res)).code).toBe('gone');
      }
    },
    'TR-VIS-CAMP visuel utilisé à échéance passée : 200 prêt, files_expire_at nul ; utilisé mais supprimé ou réservé : 410': async () => {
      const used = await seedVisual(s, {
        row: { used_in_campaign: true, files_expire_at: new Date(Date.now() - 1000).toISOString() },
      });
      const res = await detail(s, s.owner, used.id);
      expect(res.status).toBe(200);
      expect(await as<V & { files_expire_at: string | null }>(res)).toMatchObject({
        status: 'ready',
        files_expire_at: null,
      });
      const listed = await as<{ data: (V & { id: string })[] }>(await list(s, s.owner, ''));
      expect(listed.data.find((v) => v.id === used.id)).toMatchObject({ status: 'ready' });
      for (const row of [
        { files_purge_claimed_at: new Date().toISOString() },
        { files_deleted_at: new Date().toISOString() },
      ]) {
        const gone = await seedVisual(s, {
          row: { used_in_campaign: true, files_expire_at: null, ...row },
        });
        expect((await detail(s, s.owner, gone.id)).status).toBe(410);
      }
    },
    'visuel d’avant les calques : affiché, spec_version 0, sans calques': async () => {
      const v = await seedVisual(s, { specVersion: 0 });
      const body = await as<V>(await detail(s, s.owner, v.id));
      expect(body).toMatchObject({ spec_version: 0, rev: null, layers: [], overflow: [] });
    },
  },
});

describeRoute('chooseVisual', {
  success: async () => {
    const v = await seedVisual(s);
    const res = await choose(s, s.editor, v.id, { chosen: true });
    expect(res.status).toBe(200);
    const picked = await as<V>(res);
    expect(picked).toMatchObject({ id: v.id, chosen: true });
    assertNoPath(picked);
    // Idempotent : deux fois, même résultat.
    expect(await as<V>(await choose(s, s.owner, v.id, { chosen: true }))).toMatchObject({
      chosen: true,
    });
    expect(await as<V>(await choose(s, s.owner, v.id, { chosen: false }))).toMatchObject({
      chosen: false,
    });
  },
  unauthenticated: async () => {
    expect((await choose(s, { headers: {} }, randomUUID(), { chosen: true })).status).toBe(401);
  },
  otherWorkspace: async () => {
    const v = await seedVisual(s);
    expect((await choose(s, s.stranger, v.id, { chosen: true })).status).toBe(404);
    const row = await svc.from('visuals').select('chosen').eq('id', v.id).single();
    expect(row.data?.chosen).toBe(false);
  },
  forbiddenRole: async () => {
    const v = await seedVisual(s);
    const res = await choose(s, s.viewer, v.id, { chosen: true });
    expect(res.status).toBe(403);
    expect((await problem(res)).code).toBe('role_insufficient');
  },
  invalidBody: async () => {
    const v = await seedVisual(s);
    for (const bad of [{}, { chosen: 'oui' }, { chosen: true, used_in_campaign: true }]) {
      expect((await choose(s, s.owner, v.id, bad)).status).toBe(400);
    }
    expect((await choose(s, s.owner, 'pas-un-uuid', { chosen: true })).status).toBe(400);
  },
  extra: {
    '410 gone : visuel réservé par le ménage, rien n’est modifié': async () => {
      const v = await seedVisual(s, { row: { files_purge_claimed_at: new Date().toISOString() } });
      const res = await choose(s, s.owner, v.id, { chosen: true });
      expect(res.status).toBe(410);
      expect((await problem(res)).code).toBe('gone');
    },
  },
});

describeRoute('createVisualFormat', {
  success: async () => {
    const v = await seedVisual(s);
    const res = await format(s, s.owner, v.id, { format: '9:16' });
    expect(res.status).toBe(200);
    const body = await as<V>(res);
    expect(Object.keys(body.formats).sort()).toEqual(['4:5', '9:16', 'scene']);
    assertNoPath(body);
    // Idempotent : le même format deux fois ne crée rien de plus.
    const files = (await svc.from('visuals').select('render_paths').eq('id', v.id).single()).data;
    expect((await format(s, s.editor, v.id, { format: '9:16' })).status).toBe(200);
    const after = (await svc.from('visuals').select('render_paths').eq('id', v.id).single()).data;
    expect(after?.render_paths).toEqual(files?.render_paths);
  },
  unauthenticated: async () => {
    expect((await format(s, { headers: {} }, randomUUID(), { format: '1:1' })).status).toBe(401);
  },
  otherWorkspace: async () => {
    const v = await seedVisual(s);
    expect((await format(s, s.stranger, v.id, { format: '1:1' })).status).toBe(404);
  },
  forbiddenRole: async () => {
    const v = await seedVisual(s);
    const res = await format(s, s.viewer, v.id, { format: '1:1' });
    expect(res.status).toBe(403);
    expect((await problem(res)).code).toBe('role_insufficient');
  },
  invalidBody: async () => {
    const v = await seedVisual(s);
    for (const bad of [{}, { format: '16:9' }, { format: '1:1', extra: 1 }]) {
      expect((await format(s, s.owner, v.id, bad)).status).toBe(400);
    }
  },
  extra: {
    '0 crédit, 0 appel fournisseur ; 409 legacy_visual ; 410 gone': async () => {
      const mine = await seedWorkspace();
      await fund(mine.workspace.id, 10);
      const before = await balance(mine.workspace.id);
      const sent = fakeFal().received().length;
      const v = await seedVisual(mine);
      expect((await format(mine, mine.owner, v.id, { format: '1:1' })).status).toBe(200);
      expect(await balance(mine.workspace.id)).toBe(before);
      expect(fakeFal().received()).toHaveLength(sent);
      const legacy = await seedVisual(mine, { specVersion: 0 });
      const res = await format(mine, mine.owner, legacy.id, { format: '1:1' });
      expect(res.status).toBe(409);
      expect((await problem(res)).meta).toMatchObject({ reason: 'legacy_visual' });
      const gone = await seedVisual(mine, {
        row: { files_purge_claimed_at: new Date().toISOString() },
      });
      expect((await format(mine, mine.owner, gone.id, { format: '1:1' })).status).toBe(410);
    },
  },
});

describeRoute('editVisual', {
  success: async () => {
    // TR-MED-03 : un calque change, 0 crédit, 0 appel fournisseur, 0 appel IA.
    const mine = await seedWorkspace();
    await fund(mine.workspace.id, 50);
    const ai = fakeDesigner();
    const before = await balance(mine.workspace.id);
    const sent = fakeFal().received().length;
    const v = await seedVisual(mine);
    const res = await edit(mine, mine.owner, v.id, SET_CONTACT);
    expect(res.status).toBe(200);
    const body = await as<{ type: string; saved: boolean; overflow: unknown[]; visual: V }>(res);
    expect(body).toMatchObject({ type: 'layers', saved: true, overflow: [] });
    expect(body.visual.rev).toBe(1);
    expect(body.visual.layers).toContainEqual({ role: 'contact', text: '+237 6 99 00 11 22' });
    expect(await balance(mine.workspace.id)).toBe(before);
    expect(fakeFal().received()).toHaveLength(sent);
    expect(ai.gateway.calls).toHaveLength(0);
    assertNoPath(body);
    const jobs = await svc
      .from('generation_jobs')
      .select('id')
      .eq('workspace_id', mine.workspace.id);
    expect(jobs.data).toEqual([]);
  },
  unauthenticated: async () => {
    expect((await edit(s, { headers: {} }, randomUUID(), SET_CONTACT)).status).toBe(401);
  },
  otherWorkspace: async () => {
    const ai = fakeDesigner();
    const v = await seedVisual(s);
    for (const payload of [
      SET_CONTACT,
      { instruction: 'fond plus sombre' },
      { instruction: 'fond plus sombre', scene: { model_id: EDIT_MODEL, level: 'standard' } },
    ]) {
      expect((await edit(s, s.stranger, v.id, payload)).status).toBe(404);
    }
    expect(ai.gateway.calls).toHaveLength(0);
  },
  forbiddenRole: async () => {
    const ai = fakeDesigner();
    const v = await seedVisual(s);
    const res = await edit(s, s.viewer, v.id, { instruction: 'fond plus sombre' });
    expect(res.status).toBe(403);
    expect((await problem(res)).code).toBe('role_insufficient');
    expect(ai.gateway.calls).toHaveLength(0);
  },
  invalidBody: async () => {
    const v = await seedVisual(s);
    for (const bad of [
      {},
      { layers: [] },
      { layers: [{ role: 'contact', op: 'delete' }] },
      { layers: SET_CONTACT.layers, instruction: 'fond plus sombre' },
      { instruction: 'a' },
      { instruction: 'fond plus sombre', scene: { model_id: EDIT_MODEL, level: 'ultra' } },
      {
        instruction: 'fond plus sombre',
        scene: { model_id: EDIT_MODEL, level: 'standard', credits: 1 },
      },
    ]) {
      expect((await edit(s, s.owner, v.id, bad)).status).toBe(400);
    }
    expect((await edit(s, s.owner, v.id, SET_CONTACT, null)).status).toBe(400); // Idempotency-Key absente
    expect((await edit(s, s.owner, v.id, SET_CONTACT, 'pas-un-uuid')).status).toBe(400);
  },
  extra: {
    'EC-CRED-13 débordement : saved false, overflow, rien d’enregistré, 0 crédit': async () => {
      const v = await seedVisual(s);
      const before = (
        await svc.from('visuals').select('spec, layers, render_paths').eq('id', v.id).single()
      ).data;
      const res = await edit(s, s.owner, v.id, {
        layers: [{ role: 'headline', op: 'set_text', value: 'Supercalifragilistic'.repeat(6) }],
      });
      expect(res.status).toBe(200);
      const body = await as<{
        saved: boolean;
        overflow: { role: string; reason: string; min_font_px: number }[];
        visual: V;
      }>(res);
      expect(body.saved).toBe(false);
      expect(body.overflow[0]).toMatchObject({ role: 'headline', reason: 'too_long' });
      expect(body.visual.rev).toBe(0);
      const after = (
        await svc.from('visuals').select('spec, layers, render_paths').eq('id', v.id).single()
      ).data;
      expect(after).toEqual(before);
    },
    'instruction libre sur le numéro : calque appliqué, un appel IA (texte), 0 crédit':
      async () => {
        const ai = fakeDesigner();
        const v = await seedVisual(s);
        const before = await balance(s.workspace.id);
        const res = await edit(s, s.owner, v.id, {
          instruction: 'change le numéro en +237 6 99 00 11 22',
        });
        expect(res.status).toBe(200);
        expect(await as<{ type: string; saved: boolean }>(res)).toMatchObject({
          type: 'layers',
          saved: true,
        });
        expect(ai.gateway.calls).toHaveLength(1);
        expect(await balance(s.workspace.id)).toBe(before);
      },
    'scène sans confirmation : type scene, AUCUN crédit réservé, aucune génération, aucun envoi':
      async () => {
        const mine = await seedWorkspace();
        await fund(mine.workspace.id, 50);
        const ai = fakeDesigner();
        const v = await seedVisual(mine);
        const before = await balance(mine.workspace.id);
        const sent = fakeFal().received().length;
        const res = await edit(mine, mine.owner, v.id, { instruction: 'fond plus sombre' });
        expect(res.status).toBe(200);
        expect(await as<{ type: string; instruction: string }>(res)).toMatchObject({
          type: 'scene',
        });
        expect(ai.gateway.calls).toHaveLength(1);
        expect(await balance(mine.workspace.id)).toBe(before);
        expect(fakeFal().received()).toHaveLength(sent);
        const jobs = await svc
          .from('generation_jobs')
          .select('id')
          .eq('workspace_id', mine.workspace.id);
        expect(jobs.data).toEqual([]);
      },
    'instruction vague : une question, rien de modifié': async () => {
      fakeDesigner();
      const v = await seedVisual(s);
      const res = await edit(s, s.owner, v.id, { instruction: 'améliore-le' });
      expect(res.status).toBe(200);
      expect(await as<{ type: string; question: string }>(res)).toMatchObject({ type: 'question' });
    },
    'scène confirmée : 202 Generation, crédits réservés UNE fois, sans reclasser (0 appel IA), même clé = même génération':
      async () => {
        const mine = await seedWorkspace();
        await fund(mine.workspace.id, 50);
        const ai = fakeDesigner();
        const v = await seedVisual(mine);
        const before = await balance(mine.workspace.id);
        const key = randomUUID();
        const payload = {
          instruction: 'fond plus sombre',
          scene: { model_id: EDIT_MODEL, level: 'standard' },
        };
        const first = await edit(mine, mine.owner, v.id, payload, key);
        expect(first.status).toBe(202);
        const gen = await as<{
          id: string;
          status: string;
          credits_reserved: number;
          count: number;
        }>(first);
        expect(gen).toMatchObject({ credits_reserved: 4, count: 1 });
        expect(await balance(mine.workspace.id)).toBe(before - 4);
        const again = await edit(mine, mine.owner, v.id, payload, key);
        expect(again.status).toBe(202);
        expect((await as<{ id: string }>(again)).id).toBe(gen.id);
        expect(await balance(mine.workspace.id)).toBe(before - 4);
        expect(ai.gateway.calls).toHaveLength(0);
        const other = await edit(
          mine,
          mine.owner,
          v.id,
          { ...payload, instruction: 'fond plus clair' },
          key,
        );
        expect(other.status).toBe(409);
        expect((await problem(other)).code).toBe('idempotency_key_reused');
      },
    'scène confirmée sans crédits : 402 meta.credits_missing, rien d’écrit': async () => {
      const poor = await seedWorkspace();
      await fund(poor.workspace.id, 1);
      fakeDesigner();
      const v = await seedVisual(poor);
      const res = await edit(poor, poor.owner, v.id, {
        instruction: 'fond plus sombre',
        scene: { model_id: EDIT_MODEL, level: 'standard' },
      });
      expect(res.status).toBe(402);
      const p = await problem(res);
      expect(p.code).toBe('insufficient_credits');
      expect(p.meta).toMatchObject({ credits_missing: 3 });
      expect(await balance(poor.workspace.id)).toBe(1);
    },
    'TR-VIS-CAMP visuel utilisé à échéance passée : 200 (calque) ; utilisé mais réservé : 410': async () => {
      const used = await seedVisual(s, {
        row: { used_in_campaign: true, files_expire_at: new Date(Date.now() - 1000).toISOString() },
      });
      expect((await edit(s, s.owner, used.id, SET_CONTACT)).status).toBe(200);
      const claimed = await seedVisual(s, {
        row: { used_in_campaign: true, files_purge_claimed_at: new Date().toISOString() },
      });
      expect((await edit(s, s.owner, claimed.id, SET_CONTACT)).status).toBe(410);
    },
    'TR-VIS-CAMP visuel d’une publicité publiée : 409 visual_published, rien n’est écrit': async () => {
      const v = await seedVisual(s);
      const made = await svc
        .from('campaigns')
        .insert({ workspace_id: s.workspace.id, name: 'Publiée', visual_id: v.id })
        .select('id')
        .single();
      expect(made.error).toBeNull();
      const ad = await svc
        .from('ads')
        .insert({
          workspace_id: s.workspace.id,
          campaign_id: made.data?.id ?? '',
          format: '4:5',
          variant: 'A',
          status: 'active',
          visual_id: v.id,
        })
        .select('id')
        .single();
      expect(ad.error).toBeNull();
      const res = await edit(s, s.owner, v.id, SET_CONTACT);
      expect(res.status).toBe(409);
      expect((await problem(res)).meta).toMatchObject({ reason: 'visual_published' });
      const kept = await svc.from('visuals').select('spec, layers').eq('id', v.id).single();
      expect(JSON.stringify(kept.data?.layers)).not.toContain('+237 6 99 00 11 22');
      expect((kept.data?.spec as { rev: number }).rev).toBe(0);
    },
    '409 legacy_visual et 410 gone : rien n’est dépensé, aucun appel IA': async () => {
      const ai = fakeDesigner();
      const legacy = await seedVisual(s, { specVersion: 0 });
      const res = await edit(s, s.owner, legacy.id, { instruction: 'fond plus sombre' });
      expect(res.status).toBe(409);
      expect((await problem(res)).meta).toMatchObject({ reason: 'legacy_visual' });
      const gone = await seedVisual(s, {
        row: { files_purge_claimed_at: new Date().toISOString() },
      });
      for (const payload of [SET_CONTACT, { instruction: 'fond plus sombre' }]) {
        expect((await edit(s, s.owner, gone.id, payload)).status).toBe(410);
      }
      expect(ai.gateway.calls).toHaveLength(0);
    },
  },
});

describeRoute('getCreditBalance', {
  success: async () => {
    const mine = await seedWorkspace();
    await fund(mine.workspace.id, 37);
    for (const who of [mine.owner, mine.editor, mine.viewer]) {
      const res = await balanceOf(mine, who);
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({ credits: 37 });
    }
  },
  unauthenticated: async () => {
    expect((await balanceOf(s, { headers: {} })).status).toBe(401);
  },
  otherWorkspace: async () => {
    expect((await balanceOf(s, s.stranger)).status).toBe(404);
  },
  forbiddenRole: na(
    'lecture ouverte à tout membre, lecteur compris (le détail par catégorie est sur /billing)',
  ),
  invalidBody: na('aucun corps ni paramètre : GET sans entrée'),
});
