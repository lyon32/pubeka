// Branchement de `GenerationDb` et `GenerationStorage` sur Supabase (client service). Aucune règle métier ici.
import { AppError } from '@pubeka/contracts';
import type { ServiceClient } from '@pubeka/db';
import { creditBalances, unwrap } from '@pubeka/db';
import { isProviderCode } from '@pubeka/media';
import { loadCampaignPhoto } from '../campaigns/publish/load-inputs';
import {
  bindDbCalls,
  type DesignContext,
  type GenerationDb,
  type GenerationJob,
  type GenerationStorage,
  type JobStatus,
  type ModelForGeneration,
  type VisualRecord,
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

async function loadModel(
  svc: ServiceClient,
  modelId: string,
  wantedLevel: 'standard' | 'high',
): Promise<ModelForGeneration | null> {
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
        'unit, cost_usd, credits, credits_by_duration, durations_allowed, provider_params, est_seconds',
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
          Object.entries(byDuration).filter((e): e is [string, number] => typeof e[1] === 'number'),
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
      estSeconds: lvl.est_seconds,
    },
  };
}

/** Chemins lus en base : seules les valeurs texte comptent. */
function stringPaths(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string'),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const HEX = /^#[0-9A-Fa-f]{6}$/;

async function loadDesignContext(
  svc: ServiceClient,
  workspaceId: string,
  pageId: string | null,
  campaignId: string | null,
): Promise<DesignContext> {
  const page =
    pageId === null
      ? null
      : maybe(
          await svc
            .from('pages')
            .select('ad_language')
            .eq('workspace_id', workspaceId)
            .eq('id', pageId)
            .maybeSingle(),
        );
  const kitRow =
    pageId === null
      ? null
      : maybe(
          await svc
            .from('brand_kits')
            .select('logo_path, colors, tone')
            .eq('workspace_id', workspaceId)
            .eq('page_id', pageId)
            .maybeSingle(),
        );
  let profile: Record<string, unknown> = {};
  if (campaignId !== null) {
    const campaign = maybe(
      await svc
        .from('campaigns')
        .select('analysis_id')
        .eq('workspace_id', workspaceId)
        .eq('id', campaignId)
        .maybeSingle(),
    );
    const analysisId = campaign?.analysis_id ?? null;
    const analysis =
      analysisId === null
        ? null
        : maybe(
            await svc
              .from('analyses')
              .select('business_profile_id')
              .eq('workspace_id', workspaceId)
              .eq('id', analysisId)
              .maybeSingle(),
          );
    const profileId = analysis?.business_profile_id ?? null;
    const found =
      profileId === null
        ? null
        : maybe(
            await svc
              .from('business_profiles')
              .select('profile')
              .eq('workspace_id', workspaceId)
              .eq('id', profileId)
              .maybeSingle(),
          );
    if (found !== null && isRecord(found.profile)) profile = found.profile;
  }
  const colors: { primary?: string; secondary?: string; accent?: string } = {};
  if (kitRow !== null && isRecord(kitRow.colors)) {
    for (const key of ['primary', 'secondary', 'accent'] as const) {
      const value = kitRow.colors[key];
      if (typeof value === 'string' && HEX.test(value)) colors[key] = value;
    }
  }
  return {
    adLanguage: page?.ad_language === 'en' ? 'en' : 'fr',
    profile,
    kit: kitRow === null ? null : { logoPath: kitRow.logo_path, colors, tone: kitRow.tone },
  };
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
        queuePosition: row.queue_position,
      };
    },

    async jobIdByKey(workspaceId, idempotencyKey): Promise<string | null> {
      const row = maybe(
        await svc
          .from('generation_jobs')
          .select('id')
          .eq('workspace_id', workspaceId)
          .eq('idempotency_key', idempotencyKey)
          .maybeSingle(),
      );
      return row === null ? null : row.id;
    },

    async getRequest(jobId, workspaceId): Promise<unknown> {
      const row = maybe(
        await svc
          .from('generation_jobs')
          .select('request')
          .eq('workspace_id', workspaceId)
          .eq('id', jobId)
          .maybeSingle(),
      );
      return row === null ? null : row.request;
    },

    getModel: (modelId, wantedLevel) => loadModel(svc, modelId, wantedLevel),

    async cutoutModel() {
      const row = maybe(
        await svc
          .from('media_models')
          .select('id')
          .contains('capabilities', ['cutout'])
          .eq('status', 'active')
          .order('sort_order')
          .limit(1)
          .maybeSingle(),
      );
      return row === null ? null : loadModel(svc, row.id, 'standard');
    },

    async activeCutoutRefs(workspaceId) {
      const rows = unwrap(
        await svc
          .from('generation_jobs')
          .select('design, request')
          .eq('workspace_id', workspaceId)
          .in('status', ['queued', 'running'])
          .limit(1000),
      );
      const paths: string[] = [];
      let pending = false;
      for (const row of rows) {
        const cutout = isRecord(row.design) ? row.design.cutout_path : undefined;
        if (typeof cutout === 'string') paths.push(cutout);
        else if (row.design === null && isRecord(row.request)) {
          pending ||= typeof row.request.product_image_path === 'string';
        }
      }
      return { paths, pending };
    },

    async getDesign(jobId, workspaceId) {
      const row = maybe(
        await svc
          .from('generation_jobs')
          .select('design')
          .eq('workspace_id', workspaceId)
          .eq('id', jobId)
          .maybeSingle(),
      );
      return row === null ? null : row.design;
    },

    async getVisual(visualId, workspaceId): Promise<VisualRecord | null> {
      const row = maybe(
        await svc
          .from('visuals')
          .select(
            'id, workspace_id, generation_job_id, page_id, slot, kind, spec, layers, render_paths, scene_path, files_deleted_at, files_purge_claimed_at, files_expire_at, chosen, used_in_campaign, created_at',
          )
          .eq('workspace_id', workspaceId)
          .eq('id', visualId)
          .maybeSingle(),
      );
      if (row === null) return null;
      return {
        id: row.id,
        workspaceId: row.workspace_id,
        jobId: row.generation_job_id,
        pageId: row.page_id,
        slot: row.slot,
        kind: row.kind === 'video' ? 'video' : 'image',
        spec: row.spec,
        layers: row.layers,
        renderPaths: row.render_paths,
        scenePath: row.scene_path,
        filesDeleted: row.files_deleted_at !== null,
        filesPurgeClaimed: row.files_purge_claimed_at !== null,
        filesExpireAt: row.files_expire_at,
        chosen: row.chosen,
        usedInCampaign: row.used_in_campaign,
        createdAt: row.created_at,
      };
    },

    async visualInPublishedAd(visualId, workspaceId): Promise<boolean> {
      const rows = unwrap(
        await svc
          .from('ads')
          .select('id')
          .eq('workspace_id', workspaceId)
          .eq('visual_id', visualId)
          .limit(1),
      );
      return rows.length > 0;
    },

    campaignPhoto: (workspaceId, campaignId, now) =>
      loadCampaignPhoto(svc, workspaceId, campaignId, now),

    designContext: (workspaceId, pageId, campaignId) =>
      loadDesignContext(svc, workspaceId, pageId, campaignId),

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
            'id, kind, scene_path, chosen, used_in_campaign, files_expire_at, files_deleted_at, files_purge_claimed_at, slot, render_paths, created_at, spec, layers',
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
        purgeClaimed: r.files_purge_claimed_at !== null,
        slot: r.slot,
        createdAt: r.created_at,
        spec: r.spec,
        layers: r.layers,
        renderPaths: stringPaths(r.render_paths),
      }));
    },

    async creditsAvailable(workspaceId) {
      return (await creditBalances(svc, workspaceId)).total;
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

function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = 'status' in error ? error.status : undefined;
  const code = 'statusCode' in error ? error.statusCode : undefined;
  return status === 404 || code === '404';
}

async function download(
  svc: ServiceClient,
  bucket: 'sources' | 'visuals' | 'brand',
  path: string,
): Promise<Uint8Array | null> {
  const { data, error } = await svc.storage.from(bucket).download(path);
  if (error !== null) {
    if (isNotFound(error)) return null;
    throw new AppError('internal_error', { cause: error });
  }
  return new Uint8Array(await data.arrayBuffer());
}

export function createGenerationStorage(svc: ServiceClient): GenerationStorage {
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
    async signVisual(path, ttl, downloadName) {
      // `download` : l'adresse force le téléchargement (en-tête Content-Disposition), avec ce nom de fichier.
      // https://supabase.com/docs/reference/javascript/storage-from-createsignedurl
      const { data, error } = await svc.storage
        .from('visuals')
        .createSignedUrl(
          path,
          ttl,
          downloadName === undefined ? undefined : { download: downloadName },
        );
      if (error !== null) throw new AppError('internal_error', { cause: error });
      return data.signedUrl;
    },
    async signReference(path, ttl) {
      const { data, error } = await svc.storage.from('sources').createSignedUrl(path, ttl);
      if (error !== null) throw new AppError('internal_error', { cause: error });
      return data.signedUrl;
    },
    readSource: (path) => download(svc, 'sources', path),
    readVisual: (path) => download(svc, 'visuals', path),
    readBrand: (path) => download(svc, 'brand', path),
    async existsVisual(path) {
      // La LISTE du dossier, pas `exists()` : celui-ci (HEAD, sans corps) rend 400 pour un objet absent comme pour une requête
      // refusée, et un détourage pris à tort pour « absent » serait repayé. Ici : liste vide = absent, erreur = panne.
      const cut = path.lastIndexOf('/');
      const name = path.slice(cut + 1);
      const { data, error } = await svc.storage
        .from('visuals')
        .list(path.slice(0, cut), { search: name, limit: 100 });
      if (error !== null) throw new AppError('internal_error', { cause: error });
      return data.some((f) => f.id !== null && f.name === name);
    },
    async listJobFiles(workspaceId, jobId) {
      const { data, error } = await svc.storage
        .from('visuals')
        .list(`${workspaceId}/${jobId}`, { limit: 1000 });
      if (error !== null) throw new AppError('internal_error', { cause: error });
      return data.filter((f) => f.id !== null).map((f) => `${workspaceId}/${jobId}/${f.name}`);
    },
    async listCutoutCache(workspaceId, before) {
      const { data, error } = await svc.storage
        .from('visuals')
        .list(`${workspaceId}/cutouts`, { limit: 1000 });
      if (error !== null) throw new AppError('internal_error', { cause: error });
      return data
        .filter((f) => f.created_at !== null && new Date(f.created_at) < before)
        .map((f) => `${workspaceId}/cutouts/${f.name}`);
    },
  };
}
