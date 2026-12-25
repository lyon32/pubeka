// GET /workspaces/{ws}/generations/{id} : état d'une génération (openapi `Generation`).
import { AppError } from '@pubeka/contracts';
import type { MemberCtx } from '../context';
import { toProviderStates } from '../media/provider-states';
import { publicFormats } from '../visuals/visual-paths';
import { creditsFor } from './generation-common';
import { offerReason } from './fallback-offer';
import type { GenerationDeps } from './ports';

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
  visuals: {
    id: string;
    kind: 'image' | 'video';
    status: 'ready' | 'expired';
    formats: Record<string, string>;
    chosen: boolean;
    used_in_campaign: boolean;
    files_expire_at: string | null;
  }[];
}

export const SIGNED_URL_TTL_S = 15 * 60;

/** La scène seule et les formats rendus (jamais la clé interne `cutout`) : adresses signées de 15 minutes. */
async function signedFormats(
  deps: GenerationDeps,
  scenePath: string,
  renderPaths: Record<string, string>,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {
    scene: await deps.storage.signVisual(scenePath, SIGNED_URL_TTL_S),
  };
  for (const [format, path] of publicFormats(renderPaths)) {
    out[format] = await deps.storage.signVisual(path, SIGNED_URL_TTL_S);
  }
  return out;
}

export async function getGeneration(
  ctx: MemberCtx,
  deps: GenerationDeps,
  jobId: string,
): Promise<GenerationView> {
  const workspaceId = ctx.workspace.id;
  const job = await deps.db.getJob(jobId, workspaceId);
  if (job === null) throw new AppError('not_found');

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

  const visuals = await deps.db.visualsOfJob(jobId, workspaceId);
  const out: GenerationView['visuals'] = [];
  for (const v of visuals) {
    const ready = !v.filesDeleted && v.scenePath !== null;
    out.push({
      id: v.id,
      kind: v.kind,
      status: ready ? 'ready' : 'expired',
      formats:
        ready && v.scenePath !== null ? await signedFormats(deps, v.scenePath, v.renderPaths) : {},
      chosen: v.chosen,
      used_in_campaign: v.usedInCampaign,
      files_expire_at: v.filesExpireAt,
    });
  }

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
    visuals: out,
  };
}
