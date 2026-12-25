// Les tâches de fond des générations : identifiants, charges (identifiants SEULEMENT) et lancement. Le lancement ne fait jamais
// échouer la réponse d'une route : une tâche non mise en file est reprise par `media.sweep` (une tentative `prepared` ou un résultat
// `result_received` trop ancien). Clés d'idempotence : `media.submit:<attemptId>`, `media.collect:<attemptId>`.
import type { ProviderCode } from '@pubeka/media';
import { z } from 'zod';
import type { JobEnqueuer } from '../analysis/deps';
import type { AttemptRef } from './ports';

export const MEDIA_DESIGN_TASK = 'media.design';
export const MEDIA_SUBMIT_TASK = 'media.submit';
export const MEDIA_COLLECT_TASK = 'media.collect';
export const MEDIA_SWEEP_TASK = 'media.sweep';
export const MEDIA_CLEANUP_TASK = 'media.cleanup';

export const attemptRefSchema = z.strictObject({
  attemptId: z.uuid(),
  jobId: z.uuid(),
  workspaceId: z.uuid(),
});

/** `media.design` : le Designer et le détourage d'une génération, AVANT tout envoi payant. Identifiants seulement. */
export const designRefSchema = z.strictObject({ jobId: z.uuid(), workspaceId: z.uuid() });
export type DesignRef = z.infer<typeof designRefSchema>;

/** File Trigger.dev d'un fournisseur (limite de simultanéité propre à son compte : ARCHITECTURE §8.4). */
export function mediaQueueOf(provider: ProviderCode): string {
  return `media-${provider}`;
}

export interface EnqueueReport {
  queued: number;
  /** Non mises en file : la reprise (`media.sweep`) s'en charge. */
  failed: number;
}

export async function enqueueSubmits(
  jobs: JobEnqueuer,
  provider: ProviderCode,
  attempts: readonly AttemptRef[],
  onError: (error: unknown) => void = () => undefined,
): Promise<EnqueueReport> {
  const report: EnqueueReport = { queued: 0, failed: 0 };
  for (const ref of attempts) {
    try {
      await jobs.enqueue(MEDIA_SUBMIT_TASK, ref, `${MEDIA_SUBMIT_TASK}:${ref.attemptId}`, {
        queue: mediaQueueOf(provider),
      });
      report.queued += 1;
    } catch (error) {
      report.failed += 1;
      onError(error);
    }
  }
  return report;
}

/** Lance la copie du résultat (réponse rapide du webhook : la copie n'est jamais faite dans la route). `false` : reprise par le balayage. */
export async function enqueueCollect(
  jobs: JobEnqueuer,
  ref: AttemptRef,
  onError: (error: unknown) => void = () => undefined,
): Promise<boolean> {
  try {
    await jobs.enqueue(MEDIA_COLLECT_TASK, ref, `${MEDIA_COLLECT_TASK}:${ref.attemptId}`);
    return true;
  } catch (error) {
    onError(error);
    return false;
  }
}

/** Met `media.design` en file. Clé unique par génération : lancée deux fois, la tâche ne s'exécute qu'une fois. */
export async function enqueueDesign(jobs: JobEnqueuer, ref: DesignRef): Promise<void> {
  await jobs.enqueue(MEDIA_DESIGN_TASK, ref, `${MEDIA_DESIGN_TASK}:${ref.jobId}`);
}

/**
 * Lancement d'une génération créée. Une génération « designée » (images c1/c2) part par `media.design` : aucun envoi payant ne part
 * avant que le Designer et le détourage aient écrit le design (clé `media.design:<jobId>`, un seul lancement). Les autres (modification
 * de scène, vidéo) envoient directement. Ne fait jamais échouer la réponse : une tâche non mise en file est reprise par `media.sweep`
 * (`SweepReport.design`), avec la MÊME clé : une tâche déjà lancée n'est jamais relancée.
 */
export async function launchGeneration(
  jobs: JobEnqueuer,
  created: {
    generationId: string;
    created: boolean;
    designed: boolean;
    provider: ProviderCode;
    attempts: readonly AttemptRef[];
  },
  workspaceId: string,
  onError: (error: unknown) => void = () => undefined,
): Promise<EnqueueReport> {
  if (!created.created) return { queued: 0, failed: 0 };
  if (!created.designed) return enqueueSubmits(jobs, created.provider, created.attempts, onError);
  try {
    await enqueueDesign(jobs, { jobId: created.generationId, workspaceId });
    return { queued: 1, failed: 0 };
  } catch (error) {
    onError(error);
    return { queued: 0, failed: 1 };
  }
}
