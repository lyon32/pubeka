// POST /workspaces/{ws}/generations : réserve les crédits, teste le budget du fournisseur et écrit les tentatives d'envoi dans
// UNE transaction (base). Aucun appel au fournisseur ici : les tâches `media.submit` les envoient (une par tentative).
import { AppError } from '@pubeka/contracts';
import { providerUnavailableReason, type ProviderCode, type ProviderState } from '@pubeka/media';
import type { MemberCtx } from '../context';
import { toProviderStates } from '../media/provider-states';
import { assertRole, assertWritable } from '../workspaces/guards';
import { isDesignedCapability, isVideoCapability, parseProviderParams } from './generation-config';
import { creditsFor, creditsMeta, planAttempts } from './generation-common';
import {
  generationRequestSchema,
  type GenerationRequest,
  type Inspiration,
} from './generation-schemas';
import type { AttemptRef, GenerationDeps, ModelForGeneration } from './ports';
import { loadSimilarSource } from './similar-source';
import { readPhoto } from '../visuals/cutout';

export interface CreatedGeneration {
  generationId: string;
  /** `false` : la même `Idempotency-Key` a déjà créé cette génération (rien n'est réservé une seconde fois). */
  created: boolean;
  /** Images c1/c2 : le Designer et le détourage passent AVANT tout envoi (`media.design`). */
  designed: boolean;
  /** Fournisseur des tentatives (choisit la file de lancement). */
  provider: ProviderCode;
  /** Tentatives à envoyer (`media.submit`, une par identifiant). Vide quand `created` est faux. */
  attempts: AttemptRef[];
}

function unavailable(reason: string, extra: Record<string, unknown> = {}): AppError {
  return new AppError('provider_unavailable', { meta: { reason, ...extra } });
}

/** 503 : les générations réelles ne sont pas activées (interrupteur coupé). Rien n'est réservé ni envoyé. */
export function assertGenerationEnabled(deps: Pick<GenerationDeps, 'generationEnabled'>): void {
  if (!deps.generationEnabled()) throw unavailable('generation_disabled');
}

/** Chemins de l'espace seulement : jamais un fichier d'un autre espace, jamais `..`. */
function assertOwnPaths(workspaceId: string, paths: readonly string[]): void {
  for (const p of paths) {
    if (!p.startsWith(`${workspaceId}/`) || p.includes('..') || p.includes('//')) {
      throw new AppError('validation_failed', { meta: { reason: 'reference_outside_workspace' } });
    }
  }
}

/** Contrôles communs à la création et à la bascule : modèle actif, capacité, configuration, fournisseur. */
export function checkModel(
  model: ModelForGeneration | null,
  capability: string,
  states: Record<ProviderCode, ProviderState>,
  options: { ignoreBudget: boolean },
): ModelForGeneration {
  if (model?.status !== 'active') throw unavailable('not_active');
  if (!model.capabilities.includes(capability)) throw unavailable('capability_unsupported');
  const why = providerUnavailableReason(states[model.providerCode]);
  if (why === 'down' || (why !== null && !options.ignoreBudget)) throw unavailable(why);
  return model;
}

export async function createGeneration(
  ctx: MemberCtx,
  deps: GenerationDeps,
  body: unknown,
  idempotencyKey: string,
): Promise<CreatedGeneration> {
  assertRole(ctx, ['owner', 'editor']);
  assertWritable(ctx);
  const parsed = generationRequestSchema.safeParse(body);
  if (!parsed.success) throw new AppError('validation_failed');
  let request: GenerationRequest = parsed.data;
  // « Similaire » n'a de sens que pour une image dessinée par le Designer : jamais ignoré en silence, rien n'est réservé.
  if (request.similar_to_visual_id !== undefined && !isDesignedCapability(request.capability)) {
    throw new AppError('validation_failed', { meta: { reason: 'similar_unsupported' } });
  }
  assertGenerationEnabled(deps);
  const workspaceId = ctx.workspace.id;

  const states = toProviderStates(
    await deps.db.providerBudgetState(ctx.now().toISOString()),
    ctx.now(),
  );
  const model = checkModel(
    await deps.db.getModel(request.model_id, request.level),
    request.capability,
    states,
    { ignoreBudget: false },
  );
  if (deps.clients[model.providerCode] === undefined) throw unavailable('not_configured');
  const params = parseProviderParams(model.level.providerParams);
  if (params === null) throw unavailable('invalid_model_config');

  const video = isVideoCapability(request.capability);
  const durationS = request.duration_s ?? null;
  if (video !== (model.level.unit === 'second')) throw unavailable('capability_unit_mismatch');
  if (video) {
    const allowed = model.level.durationsAllowed;
    if (durationS === null || !allowed?.includes(durationS)) {
      throw new AppError('validation_failed', { meta: { reason: 'duration_not_allowed' } });
    }
  } else if (durationS !== null) {
    throw new AppError('validation_failed', { meta: { reason: 'duration_not_allowed' } });
  }

  // « Similaire » : le visuel source est contrôlé et lu AVANT toute réservation. Un rejeu (même clé) ne le relit pas : il rend la
  // génération déjà créée, même si le visuel source a expiré entre-temps.
  let inspiration: Inspiration | null = null;
  if (request.similar_to_visual_id !== undefined) {
    const replay = await deps.db.jobIdByKey(workspaceId, idempotencyKey);
    if (replay === null) {
      const source = await loadSimilarSource(ctx, deps, request.similar_to_visual_id, request);
      inspiration = source.inspiration;
      const merged = generationRequestSchema.safeParse({
        ...request,
        ...(request.copy === undefined && source.copy !== undefined ? { copy: source.copy } : {}),
        ...(source.productImagePath === undefined
          ? {}
          : { product_image_path: source.productImagePath }),
      });
      if (!merged.success) throw new AppError('validation_failed');
      request = merged.data;
    }
  }

  // Dans l'assistant, la photo est celle de l'étape Sources de CETTE campagne : le serveur la prend, le client ne la redonne pas.
  // Lue AVANT toute réservation ; un rejeu (même clé) rend la génération déjà créée sans relire la photo.
  if (
    request.campaign_id !== undefined &&
    request.product_image_path === undefined &&
    request.similar_to_visual_id === undefined &&
    request.capability === 'c2_reference_to_image' &&
    (await deps.db.jobIdByKey(workspaceId, idempotencyKey)) === null
  ) {
    const found = await deps.db.campaignPhoto(workspaceId, request.campaign_id, ctx.now());
    if (found === null) throw new AppError('not_found');
    const photo = found.path === null ? null : await readPhoto(deps, workspaceId, found.path);
    if (photo?.kind !== 'ok') {
      throw new AppError('validation_failed', { meta: { reason: 'product_photo_missing' } });
    }
    request = { ...request, product_image_path: photo.path };
  }

  const refs = [
    ...(request.reference_paths ?? []),
    ...(request.product_image_path === undefined ? [] : [request.product_image_path]),
  ];
  assertOwnPaths(workspaceId, refs);
  if (refs.length > 0 && params.referenceField === undefined) {
    throw new AppError('validation_failed', { meta: { reason: 'references_unsupported' } });
  }
  if (refs.length > model.maxReferences) {
    throw new AppError('validation_failed', { meta: { reason: 'too_many_references' } });
  }

  const credits = creditsFor(model.level, request.count, durationS);
  if (credits === null) throw unavailable('price_missing');
  const plan = planAttempts(request.count, params.imagesPerRequest);

  const result = await deps.db.createGeneration({
    workspaceId,
    createdBy: ctx.user.id,
    idempotencyKey,
    capability: request.capability,
    modelId: model.id,
    level: request.level,
    count: request.count,
    credits,
    attempts: plan,
    request: { ...request, ...(inspiration === null ? {} : { inspiration }) },
    ...(request.page_id === undefined ? {} : { pageId: request.page_id }),
    ...(durationS === null ? {} : { durationS }),
  });

  if (result.outcome === 'insufficient') {
    throw new AppError('insufficient_credits', {
      meta: creditsMeta(credits, await deps.db.creditsAvailable(workspaceId)),
    });
  }
  if (result.outcome === 'budget') throw unavailable('budget_reached');
  if (result.outcome === 'unavailable' || result.jobId === null) throw unavailable('not_active');

  const jobId = result.jobId;
  const designed = isDesignedCapability(request.capability);
  if (result.outcome === 'existing')
    return {
      generationId: jobId,
      created: false,
      designed,
      provider: model.providerCode,
      attempts: [],
    };

  const attempts = await deps.db.attemptsOfJob(jobId, workspaceId);
  return {
    generationId: jobId,
    created: true,
    designed,
    provider: model.providerCode,
    attempts: attempts.map((a) => ({ attemptId: a.id, jobId, workspaceId })),
  };
}
