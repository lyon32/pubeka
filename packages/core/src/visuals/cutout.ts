// Détourage de la photo du produit (S22, TR-MED-02). Un appel payant : jamais relancé après un envoi incertain (EC-META-05),
// jamais compté deux fois, jamais lancé si l'interrupteur est coupé ou le budget atteint.
// Ordre : lecture et contrôle de la photo (gratuit) → cache par photo → interrupteur → modèle → budget → envoi →
// COÛT compté dès l'envoi accepté ou incertain (une tâche tuée pendant l'attente ne cache aucune dépense) → attente → contrôle
// de l'alpha → copie dans le cache `<espace>/cutouts/<sha256>.png`.
import { createHash } from 'node:crypto';
import {
  inspectImage,
  isProviderCode,
  type MediaProviderClient,
  type ProviderCode,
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

interface Budget {
  left: number;
}
type Sleep = (ms: number) => Promise<void>;
interface SentRequest {
  provider: string;
  requestId: string;
  endpoint: string;
}

/**
 * Attend le résultat d'une requête DÉJÀ envoyée (la nôtre ou celle d'une autre génération : on ne paie jamais ici). Les lectures
 * partagent `budget` (30 lectures de 1,5 s : 45 s au plus).
 */
async function awaitResultUrl(
  client: MediaProviderClient,
  ref: { requestId: string; endpoint: string },
  budget: Budget,
  sleep: Sleep,
): Promise<{ kind: 'url'; url: string } | { kind: 'failed' } | { kind: 'timeout' }> {
  let first = true;
  while (budget.left > 0) {
    budget.left -= 1;
    if (!first) await sleep(CUTOUT_POLL_MS);
    first = false;
    const read = await client.getStatus(ref);
    if (read.kind !== 'status') continue;
    const status = read.status;
    if (status.state === 'canceled') return { kind: 'failed' };
    if (status.state !== 'finished') continue;
    if (status.result.kind !== 'succeeded') return { kind: 'failed' };
    const url = status.result.files[0]?.url;
    return url === undefined ? { kind: 'failed' } : { kind: 'url', url };
  }
  return { kind: 'timeout' };
}

export async function cutoutPhoto(
  ctx: ServiceCtx,
  deps: CutoutDeps,
  input: { workspaceId: string; jobId: string; photo: Extract<PhotoRead, { kind: 'ok' }> },
): Promise<CutoutOutcome> {
  const { workspaceId, jobId, photo } = input;
  const path = cutoutCachePath(workspaceId, photo.sha);
  const ready = (cached: boolean): CutoutOutcome => ({ kind: 'ready', path, cached });
  // Cache : même photo, même détourage. Aucun appel, aucun coût.
  if (await deps.storage.existsVisual(path)) return ready(true);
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

  const sleep = deps.sleep ?? defaultSleep;
  const budget: Budget = { left: CUTOUT_MAX_POLLS };
  const stamp = () => ctx.now().toISOString();

  /** Résultat reçu : contrôle, copie dans le cache, fin de la réservation. Rejouable (même chemin, même contenu). */
  const finishWith = async (url: string, provider: ProviderCode): Promise<CutoutOutcome> => {
    const got = await deps.fetchFile(url, { provider, kind: 'image' });
    // Téléchargement ou stockage en échec : le fournisseur a livré (et facturé), la requête reste lisible, personne ne repaie.
    if (!got.ok) return fail('provider_failed');
    // Un détourage valide : une image lisible avec un canal alpha réellement transparent à quelque endroit.
    const info = await inspectImage(got.file.bytes);
    if (!info?.hasAlpha || (await transparentShare(got.file.bytes)) < CUTOUT_MIN_TRANSPARENT) {
      await deps.db.failCutout(workspaceId, photo.sha, stamp());
      return fail('invalid_result');
    }
    try {
      await deps.storage.putVisual(path, await toPng(got.file.bytes), 'image/png');
    } catch {
      return fail('storage_failed');
    }
    await deps.db.completeCutout(workspaceId, photo.sha);
    return ready(false);
  };

  /** Suivre une requête déjà envoyée (rejeu, ou envoi d'une autre génération) : lecture seule, jamais de paiement. */
  const follow = async (
    request: SentRequest,
    clientFor: MediaProviderClient,
    provider: ProviderCode,
  ): Promise<CutoutOutcome> => {
    const result = await awaitResultUrl(clientFor, request, budget, sleep);
    if (result.kind === 'timeout') return fail('uncertain');
    if (result.kind === 'failed') {
      await deps.db.failCutout(workspaceId, photo.sha, stamp());
      return fail('provider_failed');
    }
    return finishWith(result.url, provider);
  };

  // Réservation atomique (espace, photo) AVANT tout envoi payant (migration 0028).
  for (;;) {
    const claim = await deps.db.claimCutout(workspaceId, photo.sha, jobId, stamp());
    if (claim.outcome === 'lost') {
      // Échec certain d'un envoi payant : franc, sans repayer. Résultat incertain : jamais renvoyé (EC-META-05).
      if (claim.state === 'failed') return fail('provider_failed');
      if (claim.state === 'uncertain') return fail('uncertain');
      if (claim.state === 'sent' && claim.request !== null) {
        const code = claim.request.provider;
        const sentClient = isProviderCode(code) ? deps.clients[code] : undefined;
        if (!isProviderCode(code) || sentClient === undefined) return fail('no_cutout_model');
        return follow(claim.request, sentClient, code);
      }
      // Réservée, envoi pas encore enregistré. La nôtre (rejeu) : l'envoi est peut-être parti, on ne renvoie jamais.
      if (claim.own) return fail('uncertain');
      // Celle d'une autre génération : on attend son résultat dans la limite de 45 s, sans payer.
      if (await deps.storage.existsVisual(path)) return ready(true);
      if (budget.left <= 1) return fail('uncertain');
      budget.left -= 1;
      await sleep(CUTOUT_POLL_MS);
      continue;
    }

    // Gagnant. Le cache a pu être écrit entre-temps par une génération qui vient de finir : on ne repaie pas.
    if (await deps.storage.existsVisual(path)) {
      await deps.db.completeCutout(workspaceId, photo.sha);
      return ready(true);
    }
    let photoUrl: string;
    try {
      photoUrl = await deps.storage.signReference(photo.path, 3600);
    } catch {
      await deps.db.releaseCutout(workspaceId, photo.sha, jobId);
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
    // Refus certain : rien n'est parti, rien n'est compté, la réservation est libérée.
    if (outcome.kind === 'rejected') {
      await deps.db.releaseCutout(workspaceId, photo.sha, jobId);
      return fail('rejected');
    }
    // Accepté ou incertain : le fournisseur peut facturer. Le coût estimé est compté MAINTENANT, une seule fois, avant d'attendre.
    await deps.db.recordProviderUsage(model.providerCode, model.level.costUsd, false);
    // Incertain : on ne renvoie JAMAIS (EC-META-05), ni cette génération ni une autre avant 1 heure.
    if (outcome.kind === 'ambiguous') {
      await deps.db.markCutoutUncertain(workspaceId, photo.sha, jobId, stamp());
      return fail('uncertain');
    }
    const request = {
      provider: model.providerCode,
      requestId: outcome.requestId,
      endpoint: model.endpoint,
    };
    // L'identifiant est gardé AVANT l'attente : une tâche tuée ici laisse une requête que tout le monde relit sans repayer.
    await deps.db.markCutoutSent(workspaceId, photo.sha, jobId, request, stamp());
    return follow(request, client, model.providerCode);
  }
}
