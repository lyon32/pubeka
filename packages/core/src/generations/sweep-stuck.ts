// Tâche `media.sweep` (toutes les 2 minutes) : reprend ce qui est resté en route. Elle n'ENVOIE jamais rien au fournisseur :
// une tentative `prepared` est rendue à l'appelant pour `media.submit` (`claim_attempt` garantit un seul envoi), une `sending` devient
// ambiguë et n'est jamais renvoyée (TR-MED-10).
import type { AttemptRow } from '@pubeka/db';
import type { ServiceCtx } from '../context';
import { readJobDesign } from '../visuals/job-design';
import { loadRequest } from './generation-common';
import { recordResult } from './provider-result';
import { ABANDON_MINUTES, isDesignedCapability, SENT_READ_AFTER_S } from './generation-config';
import type { AttemptRef, GenerationDeps } from './ports';
import type { DesignRef } from './tasks';

export interface SweepReport {
  /** À envoyer : `media.submit` (clé `media.submit:<attemptId>`). */
  submit: AttemptRef[];
  /** À copier : `media.collect` (clé `media.collect:<attemptId>`). */
  collect: AttemptRef[];
  /** À (re)lancer : `media.design` (clé `media.design:<jobId>`) d'une génération désignée restée sans design, une fois par génération. */
  design: DesignRef[];
  madeAmbiguous: number;
  abandoned: number;
  /** Résultat déjà reçu : l'abandon laisse la collecte finir. */
  collecting: number;
  fallbacksOffered: number;
}

const refOf = (a: AttemptRow): AttemptRef => ({
  attemptId: a.id,
  jobId: a.generationJobId,
  workspaceId: a.workspaceId,
});

/** Génération désignée sans design : `media.submit` la sauterait. Rend `true` (rien à envoyer) et note le design à lancer, une fois. */
async function awaitsDesign(
  deps: GenerationDeps,
  a: AttemptRow,
  design: DesignRef[],
): Promise<boolean> {
  const job = await deps.db.getJob(a.generationJobId, a.workspaceId);
  if (job === null || !isDesignedCapability(job.capability)) return false;
  const request = await loadRequest(deps.db, refOf(a));
  if (request?.edit_of_visual_id !== undefined) return false;
  if (readJobDesign(await deps.db.getDesign(a.generationJobId, a.workspaceId)) !== null)
    return false;
  if (!design.some((d) => d.jobId === a.generationJobId))
    design.push({ jobId: a.generationJobId, workspaceId: a.workspaceId });
  return true;
}

export async function sweepStuck(ctx: ServiceCtx, deps: GenerationDeps): Promise<SweepReport> {
  const now = ctx.now().toISOString();
  const report: SweepReport = {
    submit: [],
    collect: [],
    design: [],
    madeAmbiguous: 0,
    abandoned: 0,
    collecting: 0,
    fallbacksOffered: 0,
  };

  // Une tentative envoyée est lue après 60 s : la position dans la file se met à jour, un webhook perdu se rattrape.
  const positions = new Map<string, { workspaceId: string; position: number }>();
  for (const a of await deps.db.stuckAttempts(now, { sentS: SENT_READ_AFTER_S })) {
    if (a.state === 'prepared') {
      if (await awaitsDesign(deps, a, report.design)) continue;
      report.submit.push(refOf(a));
    } else if (a.state === 'sending') {
      if (await deps.db.markAttemptAmbiguous(a.id)) report.madeAmbiguous += 1;
    } else if (a.state === 'result_received') {
      report.collect.push(refOf(a));
    } else if (a.state === 'sent' && a.requestId !== null) {
      // Webhook jamais arrivé : une LECTURE du statut (jamais un renvoi). Hôte et chemin fixes dans le client.
      const job = await deps.db.getJob(a.generationJobId, a.workspaceId);
      const model = job === null ? null : await deps.db.getModel(a.modelId, job.level);
      const client = model === null ? undefined : deps.clients[model.providerCode];
      if (model === null || client === undefined) continue;
      const read = await client.getStatus({ requestId: a.requestId, endpoint: model.endpoint });
      if (read.kind !== 'status') continue;
      if (read.status.state === 'queued' && read.status.position !== null) {
        const known = positions.get(a.generationJobId)?.position;
        if (known === undefined || read.status.position < known)
          positions.set(a.generationJobId, {
            workspaceId: a.workspaceId,
            position: read.status.position,
          });
      }
      if (read.status.state === 'running') await deps.db.markGenerationRunning(a.id);
      if (read.status.state === 'finished') {
        const out = await recordResult(deps, refOf(a), a.estCostUsd, read.status.result);
        if (out.collect) report.collect.push(refOf(a));
      }
    }
  }

  for (const [jobId, p] of positions) await deps.db.setQueuePosition(jobId, p.position);

  // Abandon : aucun résultat après 30 min (image) ou 60 min (vidéo). Crédits rendus, un résultat tardif sera ignoré.
  for (const g of await deps.db.overdueGenerations(
    now,
    ABANDON_MINUTES.image,
    ABANDON_MINUTES.video,
  )) {
    const job = await deps.db.getJob(g.jobId, g.workspaceId);
    const attempts = await deps.db.attemptsOfJob(g.jobId, g.workspaceId);
    const res = await deps.db.abandonGeneration(g.jobId, g.workspaceId, 'generation_abandoned');
    if (res.outcome === 'collecting') report.collecting += 1;
    if (res.outcome !== 'abandoned') continue;
    report.abandoned += 1;
    for (const a of attempts) {
      if (a.requestId === null || !['sent', 'ambiguous'].includes(a.state)) continue;
      const model = job === null ? null : await deps.db.getModel(a.modelId, job.level);
      const client = model === null ? undefined : deps.clients[model.providerCode];
      if (model !== null && client !== undefined)
        await client.cancel({ requestId: a.requestId, endpoint: model.endpoint });
    }
  }

  for (const g of await deps.db.waitingGenerations(now)) {
    if (await deps.db.offerFallback(g.jobId)) report.fallbacksOffered += 1;
  }
  return report;
}
