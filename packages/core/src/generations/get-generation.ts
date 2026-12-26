// GET /workspaces/{ws}/generations/{id} : état d'une génération (openapi `Generation`).
import { AppError } from '@pubeka/contracts';
import type { MemberCtx } from '../context';
import { toProviderStates } from '../media/provider-states';
import {
  generationSlots,
  isExpired,
  presentVisual,
  type GenerationSlot,
  type PublicVisual,
} from '../visuals/visual-view';
import { creditsFor } from './generation-common';
import { offerReason } from './fallback-offer';
import type { GenerationDeps } from './ports';
import { refreshQueue } from './refresh-queue';

export interface GenerationView {
  id: string;
  status: string;
  model_id: string;
  credits_reserved: number;
  credits_refunded: number;
  error_code: string | null;
  queue_position: number | null;
  eta_seconds: number | null;
  fallback_offer: { model_id: string; display_name: string; credits: number } | null;
  /** Nombre de visuels demandés ; `slots` en a un par visuel, dans l'ordre. */
  count: number;
  slots: GenerationSlot[];
  visuals: PublicVisual[];
}

export async function getGeneration(
  ctx: MemberCtx,
  deps: GenerationDeps,
  jobId: string,
): Promise<GenerationView> {
  const workspaceId = ctx.workspace.id;
  const first = await deps.db.getJob(jobId, workspaceId);
  if (first === null) throw new AppError('not_found');
  // TR-PRF-07 : l'espace est vérifié ci-dessus ; la position se relit ensuite chez le fournisseur (lecture, jamais bloquante).
  const job = (await refreshQueue(ctx.now(), deps, first))
    ? ((await deps.db.getJob(jobId, workspaceId)) ?? first)
    : first;

  const rule = await deps.db.routingRule(job.capability);
  const states = toProviderStates(
    await deps.db.providerBudgetState(ctx.now().toISOString()),
    ctx.now(),
  );
  const origin = await deps.db.getModel(job.modelId, job.level);
  let fallbackOffer: GenerationView['fallback_offer'] = null;
  if (
    offerReason(job, origin, rule, states, ctx.now()) !== null &&
    (rule?.fallbackModelId ?? null) !== null
  ) {
    const fb = await deps.db.getModel(rule?.fallbackModelId ?? '', job.level);
    const credits = fb === null ? null : creditsFor(fb.level, job.count, job.durationS);
    if (fb?.status === 'active' && credits !== null) {
      fallbackOffer = { model_id: fb.id, display_name: fb.displayName, credits };
    }
  }

  const rows = await deps.db.visualsOfJob(jobId, workspaceId);
  const now = ctx.now();
  const out: PublicVisual[] = [];
  for (const v of rows) out.push(await presentVisual(deps.storage, v, now));
  const slots = generationSlots(
    job,
    await deps.db.attemptsOfJob(jobId, workspaceId),
    rows.map((v) => ({ id: v.id, slot: v.slot, expired: isExpired(v, now) })),
  );

  return {
    id: job.id,
    status: job.status,
    model_id: job.modelId,
    credits_reserved: job.creditsReserved,
    credits_refunded: await deps.db.creditsRefunded(jobId, workspaceId),
    error_code: job.error,
    queue_position: job.status === 'queued' ? job.queuePosition : null,
    eta_seconds: ['queued', 'running'].includes(job.status)
      ? (origin?.level.estSeconds ?? null)
      : null,
    fallback_offer: fallbackOffer,
    count: job.count,
    slots,
    visuals: out,
  };
}
