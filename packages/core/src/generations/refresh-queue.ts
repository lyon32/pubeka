// TR-PRF-07 : pendant l'attente, la page relit la position chez le fournisseur sans attendre la reprise de 2 minutes (`media.sweep`).
// LECTURE seule (jamais un envoi), au plus une fois toutes les 10 s par génération, limite courte, et rien ici ne peut faire échouer
// la page. Une fin de travail n'est PAS traitée ici : le webhook et la reprise restent le seul chemin de livraison.
import type { StatusOutcome } from '@pubeka/media';
import type { AttemptRow } from '@pubeka/db';
import type { GenerationDeps, GenerationJob } from './ports';
import { smallestPosition } from './queue-position';

export const QUEUE_READ_EVERY_S = 10;
/** Au-delà, la page répond sans position : un fournisseur lent ne ralentit jamais l'écran. */
export const QUEUE_READ_DEADLINE_MS = 1500;
/** Mémoire du processus bornée : au-delà, les plus anciennes générations sont oubliées (au pire, une lecture de plus). */
const MAX_TRACKED = 500;

const lastRead = new Map<string, number>();

export function resetQueueReads(): void {
  lastRead.clear();
}

/** `true` au plus une fois par fenêtre pour cette génération ; la lecture est comptée avant d'être faite (un fournisseur lent n'est pas relancé). */
function mayRead(jobId: string, nowMs: number): boolean {
  const last = lastRead.get(jobId);
  if (last !== undefined && nowMs - last < QUEUE_READ_EVERY_S * 1000) return false;
  lastRead.delete(jobId);
  if (lastRead.size >= MAX_TRACKED) {
    for (const [id, at] of lastRead) {
      if (nowMs - at >= QUEUE_READ_EVERY_S * 1000) lastRead.delete(id);
    }
    const oldest = lastRead.keys().next();
    if (lastRead.size >= MAX_TRACKED && oldest.done !== true) lastRead.delete(oldest.value);
  }
  lastRead.set(jobId, nowMs);
  return true;
}

async function withDeadline<T>(work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      resolve(null);
    }, QUEUE_READ_DEADLINE_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Relit le statut des tentatives envoyées d'une génération en file. Rend `true` si la génération a changé (position ou départ) :
 * l'appelant la relit. Aucune erreur ne sort d'ici. L'appartenance à l'espace est déjà vérifiée par l'appelant (`job` vient de
 * `getJob(id, workspaceId)`).
 */
export async function refreshQueue(
  now: Date,
  deps: GenerationDeps,
  job: Pick<GenerationJob, 'id' | 'workspaceId' | 'status' | 'level'>,
): Promise<boolean> {
  if (job.status !== 'queued' || !mayRead(job.id, now.getTime())) return false;
  try {
    return (await withDeadline(readAndWrite(deps, job))) ?? false;
  } catch {
    return false;
  }
}

async function readAndWrite(
  deps: GenerationDeps,
  job: Pick<GenerationJob, 'id' | 'workspaceId' | 'level'>,
): Promise<boolean> {
  const attempts = (await deps.db.attemptsOfJob(job.id, job.workspaceId)).filter(
    (a: AttemptRow) => a.state === 'sent' && a.requestId !== null,
  );
  const reads = await Promise.all(
    attempts.map(async (a): Promise<StatusOutcome | null> => {
      const model = await deps.db.getModel(a.modelId, job.level);
      const client = model === null ? undefined : deps.clients[model.providerCode];
      if (model === null || client === undefined || a.requestId === null) return null;
      try {
        return await client.getStatus({ requestId: a.requestId, endpoint: model.endpoint });
      } catch {
        return null;
      }
    }),
  );
  let changed = false;
  const positions: (number | null)[] = [];
  for (const [i, read] of reads.entries()) {
    const a = attempts[i];
    if (a === undefined || read?.kind !== 'status') continue;
    if (read.status.state === 'queued') positions.push(read.status.position);
    if (read.status.state === 'running' && (await deps.db.markGenerationRunning(a.id)))
      changed = true;
  }
  const smallest = smallestPosition(positions);
  if (!changed && smallest !== null && (await deps.db.setQueuePosition(job.id, smallest)))
    changed = true;
  return changed;
}
