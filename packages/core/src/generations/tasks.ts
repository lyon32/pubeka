// Les tâches de fond des générations : identifiants, charges (identifiants SEULEMENT) et lancement. Le lancement ne fait jamais
// échouer la réponse d'une route : une tâche non mise en file est reprise par `media.sweep` (une tentative `prepared` ou un résultat
// `result_received` trop ancien). Clés d'idempotence : `media.submit:<attemptId>`, `media.collect:<attemptId>`.
import type { ProviderCode } from '@pubeka/media';
import { z } from 'zod';
import type { JobEnqueuer } from '../analysis/deps';
import type { AttemptRef } from './ports';

export const MEDIA_SUBMIT_TASK = 'media.submit';
export const MEDIA_COLLECT_TASK = 'media.collect';
export const MEDIA_SWEEP_TASK = 'media.sweep';
export const MEDIA_CLEANUP_TASK = 'media.cleanup';

export const attemptRefSchema = z.strictObject({
  attemptId: z.uuid(),
  jobId: z.uuid(),
  workspaceId: z.uuid(),
});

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
