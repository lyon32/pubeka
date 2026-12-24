// POST /generations/{id}/cancel : possible tant que le fournisseur n'a pas commencé (EC-CRED-08).
// On LIT d'abord le statut de chaque tentative envoyée ; une seule qui n'est pas prouvée « en attente » (commencée, inconnue, annulée, ambiguë, terminée, lecture en échec) :
// 409 `conflict`, AUCUNE annulation n'est envoyée. Sinon : base (job, tentatives, crédits) puis annulation au mieux chez le fournisseur.
import { AppError } from '@pubeka/contracts';
import type { AttemptRow } from '@pubeka/db';
import type { MemberCtx } from '../context';
import { assertNotSuspended, assertRole } from '../workspaces/guards';
import type { GenerationDeps, GenerationJob } from './ports';

export interface CancelOutcome {
  outcome: 'canceled' | 'noop';
  creditsReleased: number;
}

function started(): AppError {
  return new AppError('conflict', { meta: { reason: 'provider_started' } });
}

/** Lève `conflict` si une tentative n'est pas prouvée « pas commencée » chez le fournisseur. */
async function assertNotStarted(
  deps: GenerationDeps,
  job: GenerationJob,
  attempts: readonly AttemptRow[],
): Promise<void> {
  for (const a of attempts) {
    if (['sending', 'ambiguous', 'result_received', 'done'].includes(a.state)) throw started();
    if (a.state !== 'sent' || a.requestId === null) continue;
    const model = await deps.db.getModel(a.modelId, job.level);
    const client = model === null ? undefined : deps.clients[model.providerCode];
    if (model === null || client === undefined) throw started();
    const read = await client.getStatus({ requestId: a.requestId, endpoint: model.endpoint });
    if (read.kind === 'lookup_failed') throw started();
    const state = read.status.state;
    if (state !== 'queued') throw started(); // inconnu, annulé, commencé ou fini : on ne prouve rien
  }
}

export async function cancelGeneration(
  ctx: MemberCtx,
  deps: GenerationDeps,
  jobId: string,
): Promise<CancelOutcome> {
  assertRole(ctx, ['owner', 'editor']);
  assertNotSuspended(ctx);
  const workspaceId = ctx.workspace.id;
  const job = await deps.db.getJob(jobId, workspaceId);
  if (job === null) throw new AppError('not_found');
  if (job.status === 'canceled') return { outcome: 'noop', creditsReleased: 0 };

  const attempts = await deps.db.attemptsOfJob(jobId, workspaceId);
  await assertNotStarted(deps, job, attempts);

  const res = await deps.db.cancelGeneration(jobId, workspaceId);
  if (res.outcome === 'conflict') throw started();

  // Après la transaction : annulation au mieux. Un échec ici n'annule pas l'annulation (un résultat tardif serait ignoré).
  for (const a of attempts) {
    if (a.state !== 'sent' || a.requestId === null) continue;
    const model = await deps.db.getModel(a.modelId, job.level);
    const client = model === null ? undefined : deps.clients[model.providerCode];
    if (model !== null && client !== undefined) {
      await client.cancel({ requestId: a.requestId, endpoint: model.endpoint });
    }
  }
  return {
    outcome: res.outcome === 'noop' ? 'noop' : 'canceled',
    creditsReleased: res.creditsReleased,
  };
}
