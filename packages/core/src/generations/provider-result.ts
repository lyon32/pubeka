// Résultat du fournisseur (webhook ou lecture de reprise) : on l'ENREGISTRE seulement. La copie des fichiers est faite par
// `collectResult` dans une tâche, jamais dans la route du webhook (délai de 10 s chez Higgsfield, 15 s chez fal).
import { AppError } from '@pubeka/contracts';
import type { MediaResult, ProviderCode, WebhookResult } from '@pubeka/media';
import { loadAttempt, resultToJson } from './generation-common';
import type { AttemptRef, GenerationDeps } from './ports';

export interface ProviderResultOutcome {
  /** `ignored` : tentative remplacée (bascule) ou annulée : le coût est compté, rien n'est livré. */
  stored: 'stored' | 'noop' | 'ignored';
  /** Vrai : il faut lancer `media.collect` (clé `media.collect:<attemptId>`). */
  collect: boolean;
}

/**
 * Retrouve la tentative d'un webhook SIGNÉ. L'identifiant de requête du corps signé fait foi : on cherche d'abord par
 * (fournisseur, `request_id`). L'identifiant de l'adresse (`attempt`, non signé) ne sert que pour un envoi dont la base ne
 * connaît pas encore le `request_id` (envoi ambigu) ; il n'est jamais cru s'il en connaît un autre. `null` : inconnue.
 */
export async function resolveWebhookAttempt(
  deps: GenerationDeps,
  provider: ProviderCode,
  webhook: Pick<WebhookResult, 'requestId'>,
  urlAttemptId: string | null,
): Promise<AttemptRef | null> {
  const byRequest = await deps.db.findAttemptByRequest(provider, webhook.requestId);
  if (byRequest !== null) {
    return {
      attemptId: byRequest.attemptId,
      jobId: byRequest.jobId,
      workspaceId: byRequest.workspaceId,
    };
  }
  if (urlAttemptId === null) return null;
  const byId = await deps.db.findAttemptById(urlAttemptId);
  if (byId?.providerCode !== provider || byId.requestId !== null) return null;
  return { attemptId: byId.attemptId, jobId: byId.jobId, workspaceId: byId.workspaceId };
}

export async function onProviderResult(
  deps: GenerationDeps,
  ref: AttemptRef,
  webhook: WebhookResult,
): Promise<ProviderResultOutcome> {
  const attempt = await loadAttempt(deps.db, ref);
  if (attempt.requestId === null) {
    // Envoi ambigu : le résultat prouve que le fournisseur l'a reçu. `conflict` si l'identifiant est déjà pris ailleurs.
    await deps.db.markAttemptSent(ref.attemptId, webhook.requestId);
  } else if (attempt.requestId !== webhook.requestId) {
    // Le corps signé ne parle pas de cette tentative : on ne touche à rien.
    throw new AppError('not_found');
  }
  return recordResult(deps, ref, attempt.estCostUsd, webhook.result);
}

/** Enregistrement commun au webhook et à la reprise (lecture du statut). */
export async function recordResult(
  deps: GenerationDeps,
  ref: AttemptRef,
  estCostUsd: number,
  result: MediaResult,
): Promise<ProviderResultOutcome> {
  // Le fournisseur a commencé : le job passe par `running` avant son état final (sans effet s'il l'était déjà).
  await deps.db.markGenerationRunning(ref.attemptId);
  const stored = await deps.db.storeAttemptResult(ref.attemptId, resultToJson(result));
  if (stored !== 'ignored') return { stored, collect: true };
  // EC-CRED-09 : résultat d'une tentative remplacée. Rien à livrer, mais le fournisseur a travaillé : coût absorbé, enregistré.
  await deps.db.finishAttempt(
    ref.attemptId,
    result.kind === 'succeeded' ? 'delivered' : result.kind === 'nsfw' ? 'nsfw' : 'failed',
    result.kind === 'succeeded' ? estCostUsd : 0,
    [],
  );
  return { stored: 'ignored', collect: false };
}
