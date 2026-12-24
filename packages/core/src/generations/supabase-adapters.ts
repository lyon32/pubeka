// Branchement de `GenerationDb` et `GenerationStorage` sur Supabase (client service). Aucune règle métier ici.
import { AppError } from '@pubeka/contracts';
import type { ServiceClient } from '@pubeka/db';
import { unwrap } from '@pubeka/db';
import { isProviderCode } from '@pubeka/media';
import { generationRequestSchema, type GenerationRequest } from './generation-schemas';
import {
  bindDbCalls,
  type GenerationDb,
  type GenerationJob,
  type GenerationStorage,
  type JobStatus,
} from './ports';

/** Une ligne facultative : absente = `null`, erreur = traduite. */
function maybe<R extends { data: unknown; error: unknown }>(res: R): R['data'] {
  if (res.error !== null && res.error !== undefined)
    throw new AppError('internal_error', { cause: res.error });
  return res.data;
}

const JOB_STATUSES: readonly JobStatus[] = [
  'queued',
  'running',
  'completed',
  'partial',
  'failed',
  'nsfw',
  'canceled',
];

function jobStatus(value: string): JobStatus {
  const found = JOB_STATUSES.find((s) => s === value);
  if (found === undefined)
    throw new AppError('internal_error', { cause: new Error(`statut ${value}`) });
  return found;
}

function level(value: string): 'standard' | 'high' {
  if (value === 'standard' || value === 'high') return value;
  throw new AppError('internal_error', { cause: new Error(`niveau ${value}`) });
}

export function createGenerationDb(svc: ServiceClient): GenerationDb {
  return {
    ...bindDbCalls(svc),

    async getJob(jobId, workspaceId): Promise<GenerationJob | null> {
      const row = maybe(
        await svc
          .from('generation_jobs')
          .select('*')
          .eq('workspace_id', workspaceId)
          .eq('id', jobId)
          .maybeSingle(),
      );
      if (row === null) return null;
      return {
        id: row.id,
        workspaceId: row.workspace_id,
        pageId: row.page_id,
        capability: row.capability,
        modelId: row.model_id,
        level: level(row.level),
        durationS: row.duration_s,
        count: row.count,
        creditsReserved: row.credits_reserved,
        status: jobStatus(row.status),
        queuedAt: new Date(row.queued_at),
        startedAt: row.started_at === null ? null : new Date(row.started_at),
        fallbackOffered: row.fallback_offered,
        fallbackAccepted: row.fallback_accepted,
        error: row.error,
      };
    },

    async getModel(modelId, wantedLevel) {
      const model = maybe(
        await svc
          .from('media_models')
          .select('id, provider_code, endpoint, display_name, capabilities, status, max_references')
          .eq('id', modelId)
          .maybeSingle(),
      );
      if (model === null || !isProviderCode(model.provider_code)) return null;
      const lvl = maybe(
        await svc
          .from('model_quality_levels')
          .select(
            'unit, cost_usd, credits, credits_by_duration, durations_allowed, provider_params',
          )
          .eq('model_id', modelId)
          .eq('level', wantedLevel)
          .maybeSingle(),
      );
      if (lvl === null) return null;
      const unit = lvl.unit === 'second' ? 'second' : 'image';
      const status =
        model.status === 'active' || model.status === 'testing' ? model.status : 'disabled';
      const byDuration = lvl.credits_by_duration;
      const creditsByDuration: Record<string, number> | null =
        typeof byDuration === 'object' && byDuration !== null && !Array.isArray(byDuration)
          ? Object.fromEntries(
              Object.entries(byDuration).filter(
                (e): e is [string, number] => typeof e[1] === 'number',
              ),
            )
          : null;
      return {
        id: model.id,
        providerCode: model.provider_code,
        endpoint: model.endpoint,
        displayName: model.display_name,
        capabilities: model.capabilities,
        status,
        maxReferences: model.max_references,
        level: {
          unit,
          costUsd: lvl.cost_usd,
          credits: lvl.credits,
          creditsByDuration,
          durationsAllowed: lvl.durations_allowed,
          providerParams: lvl.provider_params,
        },
      };
    },

    async routingRule(capability) {
      const row = maybe(
        await svc
          .from('routing_rules')
          .select('fallback_model_id, max_wait_seconds, active')
          .eq('capability', capability)
          .maybeSingle(),
      );
      return row === null
        ? null
        : {
            fallbackModelId: row.fallback_model_id,
            maxWaitSeconds: row.max_wait_seconds,
            active: row.active,
          };
    },

    async visualsOfJob(jobId, workspaceId) {
      const rows = unwrap(
        await svc
          .from('visuals')
          .select(
            'id, kind, scene_path, chosen, used_in_campaign, files_expire_at, files_deleted_at, slot',
          )
          .eq('workspace_id', workspaceId)
          .eq('generation_job_id', jobId)
          .order('slot'),
      );
      return rows.map((r) => ({
        id: r.id,
        kind: r.kind === 'video' ? ('video' as const) : ('image' as const),
        scenePath: r.scene_path,
        chosen: r.chosen,
        usedInCampaign: r.used_in_campaign,
        filesExpireAt: r.files_expire_at,
        filesDeleted: r.files_deleted_at !== null,
      }));
    },

    async creditsRefunded(jobId, workspaceId) {
      const job = maybe(
        await svc
          .from('generation_jobs')
          .select('ledger_key')
          .eq('workspace_id', workspaceId)
          .eq('id', jobId)
          .maybeSingle(),
      );
      if (job === null) return 0;
      const rows = unwrap(
        await svc
          .from('credit_ledger')
          .select('amount')
          .eq('workspace_id', workspaceId)
          .eq('kind', 'release')
          .in('generation_job_id', [jobId, job.ledger_key]),
      );
      return rows.reduce((sum, r) => sum + r.amount, 0);
    },
  };
}

const REQUEST_BUCKET = 'admin';

export function createGenerationStorage(svc: ServiceClient): GenerationStorage {
  const requestPath = (ws: string, job: string): string => `generation-requests/${ws}/${job}.json`;
  return {
    async putVisual(path, bytes, contentType) {
      const { error } = await svc.storage
        .from('visuals')
        .upload(path, bytes, { contentType, upsert: true });
      if (error !== null) throw new AppError('internal_error', { cause: error });
    },
    async removeVisuals(paths) {
      if (paths.length === 0) return;
      const { error } = await svc.storage.from('visuals').remove([...paths]);
      if (error !== null) throw new AppError('internal_error', { cause: error });
    },
    async signVisual(path, ttl) {
      const { data, error } = await svc.storage.from('visuals').createSignedUrl(path, ttl);
      if (error !== null) throw new AppError('internal_error', { cause: error });
      return data.signedUrl;
    },
    async signReference(path, ttl) {
      const { data, error } = await svc.storage.from('sources').createSignedUrl(path, ttl);
      if (error !== null) throw new AppError('internal_error', { cause: error });
      return data.signedUrl;
    },
    async saveRequest(ws, job, request) {
      const body = new TextEncoder().encode(JSON.stringify(request));
      const { error } = await svc.storage
        .from(REQUEST_BUCKET)
        .upload(requestPath(ws, job), body, { contentType: 'application/json', upsert: true });
      if (error !== null) throw new AppError('internal_error', { cause: error });
    },
    async loadRequest(ws, job): Promise<GenerationRequest | null> {
      const { data, error } = await svc.storage.from(REQUEST_BUCKET).download(requestPath(ws, job));
      if (error !== null) return null;
      const parsed = generationRequestSchema.safeParse(JSON.parse(await data.text()));
      return parsed.success ? parsed.data : null;
    },
    async removeRequest(ws, job) {
      await svc.storage.from(REQUEST_BUCKET).remove([requestPath(ws, job)]);
    },
  };
}
