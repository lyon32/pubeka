// S23 : PATCH `visual_id` contre la vraie base (verrou de `use_visual_in_campaign`, 0029). Les 5 cas de la route, puis les refus
// propres au choix d'un visuel. Aucun appel à un fournisseur.
import { randomUUID } from 'node:crypto';
import { seedWorkspace, testServiceClient, type SeededWorkspace } from '@pubeka/testing';
import { beforeAll, describe, expect, it } from 'vitest';
import { ensureTestFx, json, newDraft, patch } from './int-support';

const svc = testServiceClient();
let s: SeededWorkspace;
beforeAll(async () => {
  s = await seedWorkspace();
  await ensureTestFx();
});

async function visualOf(
  workspaceId: string,
  over: { files_deleted_at?: string } = {},
): Promise<string> {
  const made = await svc
    .from('visuals')
    .insert({
      workspace_id: workspaceId,
      kind: 'image' as const,
      spec: { version: 1 },
      scene_path: `${workspaceId}/s23-choice/${randomUUID()}.png`,
      files_expire_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      ...over,
    })
    .select('id')
    .single();
  expect(made.error).toBeNull();
  return made.data?.id ?? '';
}

const bodyOf = async (res: Response) =>
  (await json(res)) as unknown as {
    visual_id: string | null;
    version: number;
    code?: string;
    meta?: { reason?: string };
  };

describe('TR-VIS-CAMP PATCH visual_id : les 5 cas', () => {
  it('succès : le visuel est choisi, la version avance ; renvoyé à l’identique, rien ne change', async () => {
    const draft = await newDraft(s);
    const visualId = await visualOf(s.workspace.id);
    const res = await patch(s, s.owner, draft.id, { version: 1, visual_id: visualId });
    expect(res.status).toBe(200);
    const done = await bodyOf(res);
    expect(done).toMatchObject({ visual_id: visualId, version: 2 });
    const again = await patch(s, s.owner, draft.id, { version: 2, visual_id: visualId });
    expect(again.status).toBe(200);
    expect((await bodyOf(again)).version).toBe(2);
    const back = await patch(s, s.owner, draft.id, { version: 2, visual_id: null });
    expect(await bodyOf(back)).toMatchObject({ visual_id: null, version: 3 });
  });

  it('401 sans connexion', async () => {
    const draft = await newDraft(s);
    const res = await patch(s, { ...s.owner, headers: {} }, draft.id, {
      version: 1,
      visual_id: randomUUID(),
    });
    expect(res.status).toBe(401);
  });

  it('404 : campagne d’un autre espace, ou visuel d’un autre espace', async () => {
    const draft = await newDraft(s);
    const stranger = await seedWorkspace();
    const strangerVisual = await visualOf(stranger.workspace.id);
    const foreignCampaign = await patch(stranger, stranger.owner, draft.id, {
      version: 1,
      visual_id: strangerVisual,
    });
    expect(foreignCampaign.status).toBe(404);
    const foreignVisual = await patch(s, s.owner, draft.id, {
      version: 1,
      visual_id: strangerVisual,
    });
    expect(foreignVisual.status).toBe(404);
    const row = await svc.from('campaigns').select('visual_id').eq('id', draft.id).single();
    expect(row.data?.visual_id).toBeNull();
  });

  it('403 : un lecteur ne choisit pas', async () => {
    const draft = await newDraft(s);
    const visualId = await visualOf(s.workspace.id);
    const res = await patch(s, s.viewer, draft.id, { version: 1, visual_id: visualId });
    expect(res.status).toBe(403);
    expect((await bodyOf(res)).code).toBe('role_insufficient');
  });

  it('400 : mélangé à un autre champ, ou pas un identifiant', async () => {
    const draft = await newDraft(s);
    const visualId = await visualOf(s.workspace.id);
    const mixed = await patch(s, s.owner, draft.id, { version: 1, visual_id: visualId, name: 'x' });
    expect(mixed.status).toBe(400);
    expect((await bodyOf(mixed)).code).toBe('validation_failed');
    expect(
      (await patch(s, s.owner, draft.id, { version: 1, visual_id: 'pas-un-uuid' })).status,
    ).toBe(400);
    const row = await svc.from('campaigns').select('visual_id').eq('id', draft.id).single();
    expect(row.data?.visual_id).toBeNull();
  });

  it('410 : visuel dont les fichiers sont supprimés, rien n’est écrit', async () => {
    const draft = await newDraft(s);
    const gone = await visualOf(s.workspace.id, { files_deleted_at: new Date().toISOString() });
    const res = await patch(s, s.owner, draft.id, { version: 1, visual_id: gone });
    expect(res.status).toBe(410);
    expect((await bodyOf(res)).meta?.reason).toBe('visual_deleted');
    const row = await svc.from('campaigns').select('visual_id').eq('id', draft.id).single();
    expect(row.data?.visual_id).toBeNull();
  });

  it('409 : version périmée, même erreur que le PATCH existant', async () => {
    const draft = await newDraft(s);
    const visualId = await visualOf(s.workspace.id);
    const res = await patch(s, s.owner, draft.id, { version: 7, visual_id: visualId });
    expect(res.status).toBe(409);
    expect((await bodyOf(res)).meta).toMatchObject({ reason: 'stale_version', current_version: 1 });
  });
});
