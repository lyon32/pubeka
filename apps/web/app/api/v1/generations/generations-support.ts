// Aide des tests d'intégration des générations : modèles de TEST (préfixe unique), crédits, appels de routes, pilotage du faux
// fournisseur et du webhook. Aucun appel réel : `PUBEKA_FAKE_PROVIDERS` contient `media` (faux fournisseurs en mémoire), la base et le
// stockage sont ceux de la pile Supabase locale. Chaque test crée ses propres espaces ; aucune table partagée n'est vidée.
import { randomUUID } from 'node:crypto';
import { attemptsOfJob, type AttemptRow } from '@pubeka/db';
import { fakeMediaProviders } from '@pubeka/core';
import { testServiceClient, type SeededWorkspace } from '@pubeka/testing';
import { expect } from 'vitest';
import { APP, call, json, ws } from '../meta/int-support';
import { POST as webhookRoute } from '../webhooks/[provider]/route';
import { GET as getRoute } from '../workspaces/[workspaceId]/generations/[generationId]/route';
import { POST as cancelRoute } from '../workspaces/[workspaceId]/generations/[generationId]/cancel/route';
import { POST as fallbackRoute } from '../workspaces/[workspaceId]/generations/[generationId]/fallback/route';
import { POST as createRoute } from '../workspaces/[workspaceId]/generations/route';

export { json };
export const svc = testServiceClient();
export const SUFFIX = randomUUID().slice(0, 8);
export const MODEL_FAL = `fal:s21-flow-${SUFFIX}`;
export const MODEL_HF = `higgsfield:s21-flow-${SUFFIX}`;
export const CAPABILITY = 'c1_text_to_image';
export const FALLBACK_CAPABILITY = 'c3_edit';

type Who = SeededWorkspace['owner'];

export const fakeFal = () => fakeMediaProviders().fal;
export const fakeHiggsfield = () => fakeMediaProviders().higgsfield;

export async function seedModels(): Promise<void> {
  const models = await svc.from('media_models').upsert(
    [
      { id: MODEL_FAL, provider_code: 'fal', endpoint: `fal-ai/s21-flow-${SUFFIX}` },
      { id: MODEL_HF, provider_code: 'higgsfield', endpoint: `s21-flow-${SUFFIX}/image` },
    ].map((m) => ({
      ...m,
      capabilities: [CAPABILITY, FALLBACK_CAPABILITY],
      display_name: `S21 flux ${m.id}`,
      status: 'active' as const,
      max_references: 2,
    })),
  );
  expect(models.error).toBeNull();
  const levels = await svc.from('model_quality_levels').upsert(
    [MODEL_FAL, MODEL_HF].map((model_id) => ({
      model_id,
      level: 'standard' as const,
      provider_params: { promptField: 'prompt' },
      unit: 'image',
      cost_usd: 0.01,
      min_margin: 0.3,
      min_credits: 1,
      credits: 4,
      est_seconds: 30,
    })),
  );
  expect(levels.error).toBeNull();
}

export async function dropModels(): Promise<void> {
  await svc.from('routing_rules').delete().in('primary_model_id', [MODEL_FAL, MODEL_HF]);
  await svc.from('media_models').delete().in('id', [MODEL_FAL, MODEL_HF]);
}

export async function fund(workspaceId: string, credits: number): Promise<void> {
  const r = await svc
    .from('credit_ledger')
    .insert({ workspace_id: workspaceId, bucket: 'purchased', kind: 'purchase', amount: credits });
  expect(r.error).toBeNull();
}

export async function balance(workspaceId: string): Promise<number> {
  const { creditBalances } = await import('@pubeka/db');
  return (await creditBalances(svc, workspaceId)).total;
}

export const body = (over: Record<string, unknown> = {}) => ({
  capability: CAPABILITY,
  model_id: MODEL_FAL,
  level: 'standard',
  count: 1,
  ...over,
});

export function create(
  s: SeededWorkspace,
  who: Pick<Who, 'headers'>,
  payload: unknown = body(),
  key: string | null = randomUUID(),
) {
  const id = s.workspace.id;
  return createRoute(
    call(
      'POST',
      `/workspaces/${id}/generations`,
      { ...who.headers, ...(key === null ? {} : { 'idempotency-key': key }) },
      payload,
    ),
    ws(id),
  );
}

const withId = (workspaceId: string, generationId: string) => ({
  params: Promise.resolve({ workspaceId, generationId }),
});

export function read(s: SeededWorkspace, who: Pick<Who, 'headers'>, generationId: string) {
  const id = s.workspace.id;
  return getRoute(
    call('GET', `/workspaces/${id}/generations/${generationId}`, who.headers),
    withId(id, generationId),
  );
}

export function cancel(s: SeededWorkspace, who: Pick<Who, 'headers'>, generationId: string) {
  const id = s.workspace.id;
  return cancelRoute(
    call('POST', `/workspaces/${id}/generations/${generationId}/cancel`, who.headers),
    withId(id, generationId),
  );
}

export function fallback(
  s: SeededWorkspace,
  who: Pick<Who, 'headers'>,
  generationId: string,
  key: string | null = randomUUID(),
) {
  const id = s.workspace.id;
  return fallbackRoute(
    call('POST', `/workspaces/${id}/generations/${generationId}/fallback`, {
      ...who.headers,
      ...(key === null ? {} : { 'idempotency-key': key }),
    }),
    withId(id, generationId),
  );
}

/** Crée une génération réussie et rend son identifiant (échoue sinon). */
export async function created(
  s: SeededWorkspace,
  payload: unknown = body(),
  key: string = randomUUID(),
): Promise<string> {
  const res = await create(s, s.owner, payload, key);
  expect(res.status).toBe(202);
  return String((await json(res)).id);
}

export const attemptsOf = (s: SeededWorkspace, jobId: string): Promise<AttemptRow[]> =>
  attemptsOfJob(svc, jobId, s.workspace.id);

export async function jobRow(jobId: string) {
  const r = await svc.from('generation_jobs').select('*').eq('id', jobId).single();
  expect(r.error).toBeNull();
  return r.data;
}

export async function visualRows(jobId: string) {
  const r = await svc.from('visuals').select('*').eq('generation_job_id', jobId).order('slot');
  expect(r.error).toBeNull();
  return r.data ?? [];
}

export function webhook(
  provider: string,
  hook: { headers: Headers; rawBody: string },
  attemptId?: string,
  override?: { headers?: Headers; rawBody?: string },
) {
  const query = attemptId === undefined ? '' : `?attempt=${attemptId}`;
  return webhookRoute(
    new Request(`${APP}/api/v1/webhooks/${provider}${query}`, {
      method: 'POST',
      headers: override?.headers ?? hook.headers,
      body: override?.rawBody ?? hook.rawBody,
    }),
    { params: Promise.resolve({ provider }) },
  );
}

/** Le fournisseur (faux) termine la requête d'une tentative et envoie son webhook signé à la vraie route. */
export async function finish(
  attemptId: string,
  kind: 'ok' | 'fail' = 'ok',
  provider: 'fal' | 'higgsfield' = 'fal',
) {
  const fake = provider === 'fal' ? fakeFal() : fakeHiggsfield();
  const request = fake.received().find((r) => r.attemptId === attemptId);
  if (request === undefined) throw new Error('requête non reçue par le faux fournisseur');
  if (kind === 'ok') fake.succeed(request.requestId);
  else fake.fail(request.requestId);
  return webhook(provider, fake.buildWebhook(request.requestId), attemptId);
}
