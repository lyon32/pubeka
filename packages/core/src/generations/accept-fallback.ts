// POST /generations/{id}/fallback : accepte le modèle de secours (une libération + une réservation, ou rien).
import { AppError } from '@pubeka/contracts';
import type { ProviderCode } from '@pubeka/media';
import type { MemberCtx } from '../context';
import { toProviderStates } from '../media/provider-states';
import { assertRole, assertWritable } from '../workspaces/guards';
import { assertGenerationEnabled, checkModel } from './create-generation';
import { creditsFor, creditsMeta, planAttempts } from './generation-common';
import { parseProviderParams } from './generation-config';
import { offerReason } from './fallback-offer';
import type { AttemptRef, GenerationDeps } from './ports';

export interface AcceptedFallback {
  generationId: string;
  /** `true` : déjà acceptée avant (rien n'est réservé une seconde fois). */
  alreadyAccepted: boolean;
  /** Fournisseur du secours (choisit la file de lancement). */
  provider: ProviderCode;
  /** Tentatives du secours à envoyer (`media.submit`). */
  attempts: AttemptRef[];
}

export async function acceptFallback(
  ctx: MemberCtx,
  deps: GenerationDeps,
  jobId: string,
): Promise<AcceptedFallback> {
  assertRole(ctx, ['owner', 'editor']);
  assertWritable(ctx);
  assertGenerationEnabled(deps);
  const workspaceId = ctx.workspace.id;
  const job = await deps.db.getJob(jobId, workspaceId);
  if (job === null) throw new AppError('not_found');
  const rule = await deps.db.routingRule(job.capability);
  const fallbackId = rule?.fallbackModelId ?? null;
  if (rule === null || fallbackId === null) {
    throw new AppError('conflict', { meta: { reason: 'no_fallback' } });
  }

  const states = toProviderStates(
    await deps.db.providerBudgetState(ctx.now().toISOString()),
    ctx.now(),
  );
  const origin = await deps.db.getModel(job.modelId, job.level);
  const model = checkModel(await deps.db.getModel(fallbackId, job.level), job.capability, states, {
    ignoreBudget: true,
  });
  if (deps.clients[model.providerCode] === undefined) {
    throw new AppError('provider_unavailable', { meta: { reason: 'not_configured' } });
  }
  const params = parseProviderParams(model.level.providerParams);
  const credits = creditsFor(model.level, job.count, job.durationS);
  if (params === null || credits === null) {
    throw new AppError('provider_unavailable', { meta: { reason: 'invalid_model_config' } });
  }

  // La base n'accepte qu'une bascule proposée : on la pose si l'une des raisons de TR-MED-08 est réunie.
  if (!job.fallbackOffered && !job.fallbackAccepted) {
    if (offerReason(job, origin, rule, states, ctx.now()) === null) {
      throw new AppError('conflict', { meta: { reason: 'fallback_not_offered' } });
    }
    await deps.db.offerFallback(jobId);
  }

  const before = await deps.db.attemptsOfJob(jobId, workspaceId);
  const res = await deps.db.acceptFallback({
    jobId,
    workspaceId,
    modelId: model.id,
    credits,
    attempts: planAttempts(job.count, params.imagesPerRequest),
  });

  if (res.outcome === 'too_late' || res.outcome === 'not_offered')
    throw new AppError('conflict', { meta: { reason: res.outcome } });
  if (res.outcome === 'insufficient') {
    // Rien n'est rendu : l'ancienne réservation compte comme disponible (libération + réservation dans une transaction).
    throw new AppError('insufficient_credits', {
      meta: creditsMeta(
        credits,
        await deps.db.creditsAvailable(workspaceId),
        job.creditsReserved - (await deps.db.creditsRefunded(jobId, workspaceId)),
      ),
    });
  }
  if (res.outcome === 'budget')
    throw new AppError('provider_unavailable', { meta: { reason: 'budget_reached' } });
  if (res.outcome === 'unavailable')
    throw new AppError('provider_unavailable', { meta: { reason: 'not_active' } });
  if (res.outcome === 'already_accepted')
    return {
      generationId: jobId,
      alreadyAccepted: true,
      provider: model.providerCode,
      attempts: [],
    };

  // Après la transaction : annulation au mieux de l'origine chez le fournisseur ; jamais pour une tentative non envoyée.
  const originClient = origin === null ? undefined : deps.clients[origin.providerCode];
  if (origin !== null && originClient !== undefined) {
    for (const a of before) {
      if (a.state === 'sent' && a.requestId !== null) {
        await originClient.cancel({ requestId: a.requestId, endpoint: origin.endpoint });
      }
    }
  }
  const after = await deps.db.attemptsOfJob(jobId, workspaceId);
  return {
    generationId: jobId,
    alreadyAccepted: false,
    provider: model.providerCode,
    attempts: after
      .filter((a) => a.role === 'fallback' && a.state === 'prepared')
      .map((a) => ({ attemptId: a.id, jobId, workspaceId })),
  };
}
