// Aide des tests d'intégration des routes « visuels » : vrais fichiers dans le stockage privé local, vraie base, faux fournisseurs.
// Aucun appel réel. Un visuel semé a une scène, un détourage, trois calques et un rendu 4:5 ; il est du même type que ceux de S22.
import { randomUUID } from 'node:crypto';
import { fakeCutoutPng, fakeDesignDeps, fakeScenePng } from '@pubeka/core';
import { testServiceClient, type SeededWorkspace } from '@pubeka/testing';
import { expect } from 'vitest';
import { call, ws } from '../meta/int-support';
import { mediaRuntime } from '../generations/services';
import { GET as balanceRoute } from '../workspaces/[workspaceId]/credits/balance/route';
import { POST as editRoute } from '../workspaces/[workspaceId]/visuals/[visualId]/edit/route';
import { POST as formatRoute } from '../workspaces/[workspaceId]/visuals/[visualId]/formats/route';
import {
  GET as getRoute,
  PATCH as patchRoute,
} from '../workspaces/[workspaceId]/visuals/[visualId]/route';
import { GET as listRoute } from '../workspaces/[workspaceId]/visuals/route';
import { overrideVisualDeps } from './services';

export const svc = testServiceClient();
export const EDIT_MODEL = `fal:s23-edit-${randomUUID().slice(0, 8)}`;

/** Un modèle de modification de scène (c3_edit) de TEST : il accepte une image de référence, à 4 crédits. Retiré à la fin. */
export async function seedEditModel(): Promise<void> {
  const model = await svc.from('media_models').upsert({
    id: EDIT_MODEL,
    provider_code: 'fal',
    endpoint: `fal-ai/${EDIT_MODEL.slice(4)}`,
    capabilities: ['c3_edit'],
    display_name: `S23 modification ${EDIT_MODEL}`,
    status: 'active',
    max_references: 2,
  });
  expect(model.error).toBeNull();
  const level = await svc.from('model_quality_levels').upsert({
    model_id: EDIT_MODEL,
    level: 'standard',
    provider_params: { promptField: 'prompt', referenceField: 'image_urls' },
    unit: 'image',
    cost_usd: 0.01,
    min_margin: 0.3,
    min_credits: 1,
    credits: 4,
    est_seconds: 30,
  });
  expect(level.error).toBeNull();
}

export async function dropEditModel(): Promise<void> {
  await svc.from('routing_rules').delete().eq('primary_model_id', EDIT_MODEL);
  await svc.from('media_models').delete().eq('id', EDIT_MODEL);
}
type Who = SeededWorkspace['owner'];
type Headers = Pick<Who, 'headers'>;

const withId = (workspaceId: string, visualId: string) => ({
  params: Promise.resolve({ workspaceId, visualId }),
});

export interface SeedOptions {
  /** Écrase des colonnes de la ligne (chosen, files_expire_at, files_purge_claimed_at, kind, created_at…). */
  row?: Record<string, unknown>;
  /** `0` : visuel de S21, sans calques ni mise en page (jamais modifiable). */
  specVersion?: 0 | 1;
}

async function put(path: string, bytes: Uint8Array): Promise<void> {
  const up = await svc.storage.from('visuals').upload(path, bytes, {
    contentType: 'image/png',
    upsert: true,
  });
  expect(up.error).toBeNull();
}

/** Un visuel livré : fichiers réels dans le compartiment `visuals`, ligne réelle dans la base. */
export async function seedVisual(s: SeededWorkspace, options: SeedOptions = {}) {
  const workspaceId = s.workspace.id;
  const folder = randomUUID();
  const base = `${workspaceId}/${folder}/0`;
  const scenePath = `${base}.png`;
  const renderPath = `${base}.4x5.r0.png`;
  const cutoutPath = `${workspaceId}/cutouts/${'c'.repeat(64)}.png`;
  await put(scenePath, fakeScenePng());
  await put(renderPath, fakeScenePng());
  await put(cutoutPath, fakeCutoutPng());
  const legacy = options.specVersion === 0;
  const spec = legacy
    ? { version: 0 }
    : {
        version: 1,
        source: 'designer',
        concept: 'Concept',
        layout_id: 'hero_bottom_band',
        layout_library: 1,
        format: '4:5',
        scene: {
          scene_prompt: 'Soft daylight on a wooden table',
          negative_prompt: 'text, letters, watermark, logo',
          palette: ['#1B4D3E'],
          model_id: 'fal:test',
          level: 'standard',
        },
        product: {
          cutout_path: cutoutPath,
          placement: { x: 0.5, y: 0.55, scale: 0.8, shadow: 'soft' },
        },
        brand: { primary_hex: '#1B4D3E', accent_hex: '#E8A33D' },
        self_check: {},
        flags: [],
        overflow: [],
        rev: 0,
      };
  const inserted = await svc
    .from('visuals')
    .insert({
      workspace_id: workspaceId,
      kind: 'image',
      scene_path: scenePath,
      spec,
      layers: legacy
        ? []
        : [
            { role: 'headline', text: 'Tes baskets livrées en 24 h' },
            { role: 'price', text: '25 000 F' },
            { role: 'contact', text: '+237 6 12 34 56 78' },
          ],
      render_paths: legacy ? {} : { '4:5': renderPath, cutout: cutoutPath },
      files_expire_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      ...options.row,
    })
    .select('*')
    .single();
  expect(inserted.error).toBeNull();
  return { id: inserted.data?.id ?? '', scenePath, renderPath, cutoutPath };
}

/** Le Designer est remplacé par la fausse IA (aucun réseau) ; `gateway.calls` compte les appels. */
export function fakeDesigner() {
  const run = fakeDesignDeps(mediaRuntime().deps);
  overrideVisualDeps(run.deps);
  return run;
}

export const list = (s: SeededWorkspace, who: Headers, query = '') =>
  listRoute(
    call('GET', `/workspaces/${s.workspace.id}/visuals${query}`, who.headers),
    ws(s.workspace.id),
  );

export const detail = (s: SeededWorkspace, who: Headers, id: string) =>
  getRoute(
    call('GET', `/workspaces/${s.workspace.id}/visuals/${id}`, who.headers),
    withId(s.workspace.id, id),
  );

export const choose = (s: SeededWorkspace, who: Headers, id: string, payload: unknown) =>
  patchRoute(
    call('PATCH', `/workspaces/${s.workspace.id}/visuals/${id}`, who.headers, payload),
    withId(s.workspace.id, id),
  );

export const edit = (
  s: SeededWorkspace,
  who: Headers,
  id: string,
  payload: unknown,
  key: string | null = randomUUID(),
) =>
  editRoute(
    call(
      'POST',
      `/workspaces/${s.workspace.id}/visuals/${id}/edit`,
      { ...who.headers, ...(key === null ? {} : { 'idempotency-key': key }) },
      payload,
    ),
    withId(s.workspace.id, id),
  );

export const format = (s: SeededWorkspace, who: Headers, id: string, payload: unknown) =>
  formatRoute(
    call('POST', `/workspaces/${s.workspace.id}/visuals/${id}/formats`, who.headers, payload),
    withId(s.workspace.id, id),
  );

export const balanceOf = (s: SeededWorkspace, who: Headers) =>
  balanceRoute(
    call('GET', `/workspaces/${s.workspace.id}/credits/balance`, who.headers),
    ws(s.workspace.id),
  );
