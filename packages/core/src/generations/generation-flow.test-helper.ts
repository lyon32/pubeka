import { parseFalWebhookBody, parseHiggsfieldWebhookBody } from '@pubeka/media';
import { collectResult } from './collect-result';
import { createGeneration, type CreatedGeneration } from './create-generation';
import { onProviderResult } from './provider-result';
import { submitAttempt } from './submit-attempt';
import { REQUEST, type setup } from './memory-generation.test-helper';
import type { AttemptRef } from './ports';

export type Env = ReturnType<typeof setup>;

/** Un design minimal (S22) : une génération « designée » n'envoie rien tant que le design n'existe pas. */
export function seedDesign(s: Env, jobId: string, count = 3, cutoutPath: string | null = null) {
  s.db.designs.set(jobId, {
    version: 1,
    prompt_version: 'designer@2',
    visuals: Array.from({ length: count }, (_, i) => ({
      concept: `Concept ${String(i)}`,
      layout_id: 'hero_bottom_band',
      scene: {
        scene_prompt: 'Soft daylight on a wooden table',
        negative_prompt: 'text, letters, watermark, logo',
        palette: ['#1B4D3E'],
        product_placement: null,
      },
      layers: [{ role: 'headline', text: 'Tes baskets livrées en 24 h' }],
      self_check: { readability_1s: true },
      flags: [],
    })),
    cutout_path: cutoutPath,
    brand: { primary_hex: '#1B4D3E', accent_hex: null, logo_path: null },
    flags: [],
  });
}

/** Crée la génération ; les images c1/c2 reçoivent un design minimal (le Designer est testé à part). */
export async function create(
  s: Env,
  over: Record<string, unknown> = {},
  key = 'key-1',
): Promise<CreatedGeneration> {
  const created = await createGeneration(s.member(), s.deps, { ...REQUEST, ...over }, key);
  if (created.created && created.designed) {
    seedDesign(s, created.generationId, Number(over.count ?? REQUEST.count));
  }
  return created;
}

export async function submitAll(s: Env, created: CreatedGeneration): Promise<void> {
  for (const ref of created.attempts) await submitAttempt(s.service, s.deps, ref);
}

export async function attemptOf(s: Env, ref: AttemptRef) {
  const found = (await s.db.attemptsOfJob(ref.jobId, ref.workspaceId)).find(
    (a) => a.id === ref.attemptId,
  );
  if (found === undefined) throw new Error('tentative absente');
  return found;
}

/** Le fournisseur termine la requête, envoie son webhook signé ; la route (ici : l'appel direct) l'enregistre. */
export async function deliver(s: Env, ref: AttemptRef, kind: 'ok' | 'fail' | 'nsfw' = 'ok') {
  const att = await attemptOf(s, ref);
  if (att.requestId === null) throw new Error('envoi sans identifiant');
  const fake = att.providerCode === 'fal' ? s.fal : s.higgsfield;
  if (kind === 'ok') fake.succeed(att.requestId);
  else if (kind === 'fail') fake.fail(att.requestId);
  else fake.markNsfw(att.requestId);
  const hook = fake.buildWebhook(att.requestId);
  const parsed = (att.providerCode === 'fal' ? parseFalWebhookBody : parseHiggsfieldWebhookBody)(
    hook.rawBody,
  );
  if (parsed === null) throw new Error('webhook illisible');
  return onProviderResult(s.deps, ref, parsed);
}

export async function deliverAndCollect(
  s: Env,
  ref: AttemptRef,
  kind: 'ok' | 'fail' | 'nsfw' = 'ok',
) {
  const stored = await deliver(s, ref, kind);
  return { stored, collected: stored.collect ? await collectResult(s.service, s.deps, ref) : null };
}
