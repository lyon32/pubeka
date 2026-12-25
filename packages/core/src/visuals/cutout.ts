// Détourage de la photo du produit (S22, TR-MED-02). Un appel payant : jamais relancé après un envoi incertain (EC-META-05),
// jamais compté deux fois, jamais lancé si l'interrupteur est coupé ou le budget atteint.
// Ordre : lecture et contrôle de la photo (gratuit) → cache par photo → interrupteur → modèle → budget → envoi →
// COÛT compté dès l'envoi accepté ou incertain (une tâche tuée pendant l'attente ne cache aucune dépense) → attente → contrôle
// de l'alpha → copie dans le cache `<espace>/cutouts/<sha256>.png`.
import { createHash } from 'node:crypto';
import {
  inspectImage,
  ProviderConfigError,
  providerUnavailableReason,
  toPng,
  transparentShare,
  type SubmitOutcome,
} from '@pubeka/media';
import type { ServiceCtx } from '../context';
import { MAX_IMAGE_BYTES } from '../generations/generation-config';
import type { GenerationDeps } from '../generations/ports';
import { toProviderStates } from '../media/provider-states';
import { parseCutoutParams } from './cutout-config';

export interface CutoutDeps extends GenerationDeps {
  /** Attente entre deux lectures du statut ; remplaçable en test. */
  sleep?: (ms: number) => Promise<void>;
}

export const CUTOUT_POLL_MS = 1500;
/** 30 lectures de 1,5 s : 45 s au plus, puis le résultat est « incertain » (jamais renvoyé). */
export const CUTOUT_MAX_POLLS = 30;
/** Un détourage a au moins 1 % de pixels transparents ; sinon la pose ferait un rectangle. */
export const CUTOUT_MIN_TRANSPARENT = 0.01;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type PhotoRead =
  | { kind: 'ok'; path: string; bytes: Uint8Array; sha: string; width: number; height: number }
  | { kind: 'missing' }
  | { kind: 'invalid' };

/** Photo du client (NON FIABLE) : chemin de l'espace, taille bornée, type vu dans les premiers octets, pixels bornés. */
export async function readPhoto(
  deps: Pick<GenerationDeps, 'storage'>,
  workspaceId: string,
  path: string,
): Promise<PhotoRead> {
  if (!path.startsWith(`${workspaceId}/`) || path.includes('..') || path.includes('//')) {
    return { kind: 'invalid' };
  }
  const bytes = await deps.storage.readSource(path);
  if (bytes === null) return { kind: 'missing' };
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return { kind: 'invalid' };
  const info = await inspectImage(bytes);
  if (info === null) return { kind: 'invalid' };
  const sha = createHash('sha256').update(bytes).digest('hex');
  return { kind: 'ok', path, bytes, sha, width: info.width, height: info.height };
}

export type CutoutFailure =
  | 'disabled'
  | 'budget'
  | 'no_cutout_model'
  | 'rejected'
  | 'uncertain'
  | 'provider_failed'
  | 'invalid_result'
  | 'storage_failed';

export type CutoutOutcome =
  { kind: 'ready'; path: string; cached: boolean } | { kind: 'failed'; reason: CutoutFailure };

export function cutoutCachePath(workspaceId: string, sha: string): string {
  return `${workspaceId}/cutouts/${sha}.png`;
}

const fail = (reason: CutoutFailure): CutoutOutcome => ({ kind: 'failed', reason });

export async function cutoutPhoto(
  ctx: ServiceCtx,
  deps: CutoutDeps,
  input: { workspaceId: string; jobId: string; photo: Extract<PhotoRead, { kind: 'ok' }> },
): Promise<CutoutOutcome> {
  const { workspaceId, jobId, photo } = input;
  const path = cutoutCachePath(workspaceId, photo.sha);
  // Cache : même photo, même détourage. Aucun appel, aucun coût.
  if (await deps.storage.existsVisual(path)) return { kind: 'ready', path, cached: true };
  if (!deps.generationEnabled()) return fail('disabled');

  const model = await deps.db.cutoutModel();
  const params = model === null ? null : parseCutoutParams(model.level.providerParams);
  const client = model === null ? undefined : deps.clients[model.providerCode];
  if (model === null || params === null || client === undefined) return fail('no_cutout_model');

  const states = toProviderStates(
    await deps.db.providerBudgetState(ctx.now().toISOString()),
    ctx.now(),
  );
  const state = states[model.providerCode];
  if (
    providerUnavailableReason(state) !== null ||
    state.monthSpentUsd + model.level.costUsd > state.monthBudgetUsd
  ) {
    return fail('budget');
  }

  let photoUrl: string;
  try {
    photoUrl = await deps.storage.signReference(photo.path, 3600);
  } catch {
    return fail('rejected');
  }

  let outcome: SubmitOutcome;
  try {
    outcome = await client.submit({
      endpoint: model.endpoint,
      input: { ...params.body, [params.imageField]: photoUrl },
      attemptId: `cutout:${jobId}`,
    });
  } catch (error) {
    // Erreur de configuration levée avant tout appel réseau : rien n'est parti. Toute autre exception : doute.
    outcome =
      error instanceof ProviderConfigError
        ? { kind: 'rejected', httpStatus: 0 }
        : { kind: 'ambiguous', reason: 'unreadable' };
  }
  // Refus certain : rien n'est parti, rien n'est compté.
  if (outcome.kind === 'rejected') return fail('rejected');
  // Accepté ou incertain : le fournisseur peut facturer. Le coût estimé est compté MAINTENANT, une seule fois, avant d'attendre.
  await deps.db.recordProviderUsage(model.providerCode, model.level.costUsd, false);
  // Incertain : on ne renvoie JAMAIS (EC-META-05).
  if (outcome.kind === 'ambiguous') return fail('uncertain');

  const sleep = deps.sleep ?? defaultSleep;
  const ref = { requestId: outcome.requestId, endpoint: model.endpoint };
  let url: string | null = null;
  for (let poll = 0; poll < CUTOUT_MAX_POLLS && url === null; poll += 1) {
    if (poll > 0) await sleep(CUTOUT_POLL_MS);
    const read = await client.getStatus(ref);
    if (read.kind !== 'status') continue;
    const status = read.status;
    if (status.state === 'canceled') return fail('provider_failed');
    if (status.state !== 'finished') continue;
    if (status.result.kind !== 'succeeded') return fail('provider_failed');
    url = status.result.files[0]?.url ?? null;
    if (url === null) return fail('provider_failed');
  }
  if (url === null) return fail('uncertain');

  const got = await deps.fetchFile(url, { provider: model.providerCode, kind: 'image' });
  if (!got.ok) return fail('provider_failed');
  // Un détourage valide : une image lisible avec un canal alpha réellement transparent à quelque endroit.
  const info = await inspectImage(got.file.bytes);
  if (info === null || !info.hasAlpha) return fail('invalid_result');
  if ((await transparentShare(got.file.bytes)) < CUTOUT_MIN_TRANSPARENT) {
    return fail('invalid_result');
  }
  try {
    await deps.storage.putVisual(path, await toPng(got.file.bytes), 'image/png');
  } catch {
    return fail('storage_failed');
  }
  return { kind: 'ready', path, cached: false };
}
