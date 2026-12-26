// S23 : « Créer avec l'IA » dans l'assistant reprend la photo de l'étape Sources de la campagne (vraie base, vrai stockage privé,
// faux fournisseurs). Le client n'envoie aucun chemin ; le serveur le prend, et ne le renvoie jamais.
import { randomUUID } from 'node:crypto';
import {
  fakeMediaProviders,
  fakeOpaquePng,
  parseStoredRequest,
  resetFakeMediaProviders,
} from '@pubeka/core';
import { seedWorkspace, type SeededWorkspace } from '@pubeka/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  create as createCampaign,
  json as campaignJson,
  seedPage,
  seedReadyAnalysis,
} from '../campaigns/int-support';
import {
  attemptsOf,
  balance,
  body,
  create,
  dropModels,
  fund,
  jobRow,
  json,
  MODEL_FAL,
  seedModels,
  svc,
} from './generations-support';

const C2 = 'c2_reference_to_image';
let s: SeededWorkspace;
let other: SeededWorkspace;
let campaignId = '';
let photoPath = '';

async function addPhoto(workspace: SeededWorkspace, analysisId: string, expiresAt: string | null) {
  const path = `${workspace.workspace.id}/${randomUUID()}.png`;
  const stored = await svc.storage
    .from('sources')
    .upload(path, fakeOpaquePng(), { contentType: 'image/png' });
  expect(stored.error).toBeNull();
  const source = await svc
    .from('sources')
    .insert({
      workspace_id: workspace.workspace.id,
      type: 'image',
      file_path: path,
      ...(expiresAt === null ? {} : { expires_at: expiresAt }),
    })
    .select('id')
    .single();
  expect(source.error).toBeNull();
  const linked = await svc
    .from('analyses')
    .update({ source_ids: [source.data?.id ?? ''] })
    .eq('id', analysisId);
  expect(linked.error).toBeNull();
  return path;
}

async function campaignWithPhoto(workspace: SeededWorkspace, expiresAt: string | null = null) {
  const pageId = await seedPage(workspace);
  const analysisId = await seedReadyAnalysis(workspace, pageId);
  const path = await addPhoto(workspace, analysisId, expiresAt);
  const res = await createCampaign(workspace, workspace.owner, {
    analysis_id: analysisId,
    page_id: pageId,
    platform: 'meta',
  });
  expect(res.status).toBe(201);
  return { id: String((await campaignJson(res)).id), path };
}

/** Chemin de la photo gardé dans la demande de la génération (jamais renvoyé au navigateur). */
async function storedPath(jobId: string): Promise<string | undefined> {
  const job = await jobRow(jobId);
  if (job === null) throw new Error(`génération ${jobId} absente de la base`);
  return parseStoredRequest(job.request)?.request.product_image_path;
}

const withCampaign = (id: string, over: Record<string, unknown> = {}) =>
  body({ capability: C2, campaign_id: id, count: 1, ...over });

beforeAll(async () => {
  // Le détourage de la photo se termine seul (2 s), comme en développement. La livraison des visuels est sans effet ici.
  resetFakeMediaProviders();
  fakeMediaProviders({
    autoComplete: true,
    deliverFetch: () => Promise.resolve(new Response(null, { status: 200 })),
  });
  await seedModels();
  const caps = await svc
    .from('media_models')
    .update({ capabilities: [C2, 'c1_text_to_image'] })
    .eq('id', MODEL_FAL);
  expect(caps.error).toBeNull();
  const params = await svc
    .from('model_quality_levels')
    .update({ provider_params: { promptField: 'prompt', referenceField: 'image_urls' } })
    .eq('model_id', MODEL_FAL);
  expect(params.error).toBeNull();
  s = await seedWorkspace();
  other = await seedWorkspace();
  await fund(s.workspace.id, 400);
  const made = await campaignWithPhoto(s);
  campaignId = made.id;
  photoPath = made.path;
});
afterAll(async () => {
  resetFakeMediaProviders();
  await dropModels();
});

describe('POST /generations : la photo de la campagne (S23)', () => {
  it('TR-VIS-PHOTO reprend la photo de la campagne, ne la renvoie pas, et un rejeu ne réserve qu’une fois', async () => {
    const key = randomUUID();
    const before = await balance(s.workspace.id);
    const first = await create(s, s.owner, withCampaign(campaignId), key);
    expect(first.status).toBe(202);
    const view = await json(first);
    expect(await storedPath(String(view.id))).toBe(photoPath);
    expect(JSON.stringify(view)).not.toContain(photoPath);
    // Première photo de l'espace, donc aucun détourage en cache dans le vrai stockage : l'envoi doit partir quand même.
    expect((await attemptsOf(s, String(view.id))).map((a) => a.state)).toEqual(['sent']);
    const spent = before - (await balance(s.workspace.id));
    expect(spent).toBeGreaterThan(0);

    const again = await create(s, s.owner, withCampaign(campaignId), key);
    expect(again.status).toBe(202);
    expect((await json(again)).id).toBe(view.id);
    expect(before - (await balance(s.workspace.id))).toBe(spent);
  });

  it('le chemin envoyé par le client l’emporte', async () => {
    const mine = await addPhotoPath();
    const res = await create(s, s.owner, withCampaign(campaignId, { product_image_path: mine }));
    expect(res.status).toBe(202);
    expect(await storedPath(String((await json(res)).id))).toBe(mine);
  });

  it('une campagne d’un autre espace : 404, rien n’est réservé', async () => {
    const foreign = await campaignWithPhoto(other);
    const before = await balance(s.workspace.id);
    const res = await create(s, s.owner, withCampaign(foreign.id));
    expect(res.status).toBe(404);
    expect(await balance(s.workspace.id)).toBe(before);
  });

  it('une photo expirée : 400, rien n’est réservé', async () => {
    const expired = await campaignWithPhoto(s, '2020-01-01T00:00:00Z');
    const before = await balance(s.workspace.id);
    const res = await create(s, s.owner, withCampaign(expired.id));
    expect(res.status).toBe(400);
    expect(await balance(s.workspace.id)).toBe(before);
  });
});

async function addPhotoPath(): Promise<string> {
  const path = `${s.workspace.id}/${randomUUID()}.png`;
  const stored = await svc.storage
    .from('sources')
    .upload(path, fakeOpaquePng(), { contentType: 'image/png' });
  expect(stored.error).toBeNull();
  return path;
}
