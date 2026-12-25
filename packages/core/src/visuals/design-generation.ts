// Tâche `media.design` : le Designer et le détourage tournent UNE fois par génération, AVANT tout envoi payant.
// Ordre : (a) le design existe déjà → on saute à (f) ; (b) interrupteur ; (c) Designer (gratuit pour le client, le plus fragile) ;
// (d) détourage (payant, coût compté dès l'envoi) ; (e) écriture UNIQUE du design (la base rend le gagnant) ; (f) mise en file des
// envois (clés `media.submit:<attemptId>`, idempotentes). Rejouable sans double effet : ni l'IA ni fal ne sont rappelés quand le
// design est écrit. Un échec est franc : crédits rendus, rien n'est envoyé, aucune version dégradée facturée en silence.
import {
  AgentRunError,
  designerAgent,
  designerInputSchema,
  runAgent,
  type DesignerOutput,
} from '@pubeka/agents';
import { AppError } from '@pubeka/contracts';
import type { ServiceCtx } from '../context';
import { journalAgentRun } from '../agent-journal';
import { generationRequestSchema, type GenerationRequest } from '../generations/generation-schemas';
import { enqueueSubmits, type DesignRef } from '../generations/tasks';
import { cutoutPhoto, readPhoto, type CutoutFailure } from './cutout';
import { readJobDesign, type DesignVisual, type JobDesign } from './job-design';
import type { VisualDeps } from './visual-deps';

export type DesignFailure =
  'designer' | 'cutout' | 'photo' | 'disabled' | 'budget' | 'no_cutout_model';

export type DesignOutcome =
  | { kind: 'designed'; queued: number }
  | { kind: 'already'; queued: number }
  /** La génération est terminée ou annulée entre-temps : rien à faire, les crédits sont déjà rendus. */
  | { kind: 'skipped' }
  | { kind: 'failed'; reason: DesignFailure };

const COPY_KEYS = [
  ['headline', 'headline'],
  ['price', 'price'],
  ['cta', 'cta_label'],
  ['contact', 'contact'],
  ['promo', 'promo'],
] as const;

const UNAVAILABLE: readonly DesignFailure[] = ['disabled', 'budget', 'no_cutout_model'];

function cutoutReason(reason: CutoutFailure): DesignFailure {
  if (reason === 'disabled' || reason === 'budget' || reason === 'no_cutout_model') return reason;
  return 'cutout';
}

/** Textes du client que le Designer n'a pas placés : `OMITTED_<RÔLE>` (aucun échec, le client le voit). */
function omittedFlags(request: GenerationRequest, placed: readonly string[]): string[] {
  const copy = request.copy ?? {};
  return COPY_KEYS.flatMap(([role, key]) =>
    copy[key] !== undefined && !placed.includes(role) ? [`OMITTED_${role.toUpperCase()}`] : [],
  );
}

async function enqueuePrepared(deps: VisualDeps, ref: DesignRef): Promise<number> {
  const attempts = await deps.db.attemptsOfJob(ref.jobId, ref.workspaceId);
  const byProvider = new Map<
    (typeof attempts)[number]['providerCode'],
    { attemptId: string; jobId: string; workspaceId: string }[]
  >();
  for (const a of attempts) {
    if (a.state !== 'prepared') continue;
    const list = byProvider.get(a.providerCode) ?? [];
    list.push({ attemptId: a.id, jobId: ref.jobId, workspaceId: ref.workspaceId });
    byProvider.set(a.providerCode, list);
  }
  let queued = 0;
  for (const [provider, refs] of byProvider) {
    if (provider !== 'fal' && provider !== 'higgsfield' && provider !== 'byteplus') continue;
    // Une tâche non mise en file est reprise par `media.sweep` : jamais d'échec ici.
    queued += (await enqueueSubmits(deps.jobs, provider, refs)).queued;
  }
  return queued;
}

async function fail(
  deps: VisualDeps,
  ref: DesignRef,
  reason: DesignFailure,
): Promise<DesignOutcome> {
  await deps.db.abandonGeneration(
    ref.jobId,
    ref.workspaceId,
    UNAVAILABLE.includes(reason) ? 'provider_unavailable' : 'generation_failed',
  );
  return { kind: 'failed', reason };
}

export async function designGeneration(
  ctx: ServiceCtx,
  deps: VisualDeps,
  ref: DesignRef,
): Promise<DesignOutcome> {
  const { jobId, workspaceId } = ref;
  const job = await deps.db.getJob(jobId, workspaceId);
  if (job === null) throw new AppError('not_found');
  if (job.status !== 'queued' && job.status !== 'running') return { kind: 'skipped' };

  // (a) Rejeu : le design est écrit, ni l'IA ni fal ne sont rappelés.
  const written = readJobDesign(await deps.db.getDesign(jobId, workspaceId));
  if (written !== null) return { kind: 'already', queued: await enqueuePrepared(deps, ref) };

  const parsedRequest = generationRequestSchema.safeParse(
    await deps.db.getRequest(jobId, workspaceId),
  );
  if (!parsedRequest.success) return fail(deps, ref, 'designer');
  const request = parsedRequest.data;
  // (b) Interrupteur : coupé, rien ne part (ni IA, ni détourage, ni scène).
  if (!deps.generationEnabled()) return fail(deps, ref, 'disabled');

  // La photo du client est contrôlée AVANT toute dépense (type, taille, pixels).
  let photo: Awaited<ReturnType<typeof readPhoto>> | null = null;
  if (request.product_image_path !== undefined) {
    photo = await readPhoto(deps, workspaceId, request.product_image_path);
    if (photo.kind !== 'ok') return fail(deps, ref, 'photo');
  }

  // (c) Designer.
  const context = await deps.db.designContext(workspaceId, job.pageId, request.campaign_id ?? null);
  const kit = context.kit;
  const kitColors = [kit?.colors.primary, kit?.colors.secondary, kit?.colors.accent].flatMap(
    (hex) => (hex === undefined ? [] : [{ hex }]),
  );
  const parsedInput = designerInputSchema.safeParse({
    output_language: context.adLanguage,
    count: request.count,
    format: request.format ?? '4:5',
    profile: context.profile,
    brand: { colors: kitColors, tone: kit?.tone ?? null },
    copy: request.copy ?? null,
    product: {
      present: photo !== null,
      aspect: photo?.kind === 'ok' ? photo.width / photo.height : null,
      photos: photo === null ? 0 : 1,
    },
    answers: request.answers ?? [],
    visual_brief: request.visual_brief ?? null,
  });
  if (!parsedInput.success) return fail(deps, ref, 'designer');
  const summary = {
    business_id: workspaceId,
    language: context.adLanguage,
    count: request.count,
    product: photo !== null,
    copy_roles: Object.keys(request.copy ?? {}),
  };
  const journal = async (run: Parameters<NonNullable<VisualDeps['journal']>>[0]) =>
    deps.journal === undefined
      ? journalAgentRun(ctx.svc, run, summary, workspaceId)
      : deps.journal(run, summary, workspaceId);
  let output: DesignerOutput;
  let promptVersion: string;
  try {
    const config = await deps.configs.get('designer');
    const definition = designerAgent(config, parsedInput.data);
    promptVersion = definition.promptVersion;
    const result = await runAgent(definition, parsedInput.data, {
      workspaceId,
      gateway: deps.gateway,
      ...(deps.keys === undefined ? {} : { keys: deps.keys }),
    });
    output = result.output;
    await journal(result.run);
  } catch (error) {
    if (error instanceof AgentRunError) {
      await journal(error.run);
      return fail(deps, ref, 'designer');
    }
    throw error;
  }

  // (d) Détourage : seulement si une photo est fournie ; coût compté dès l'envoi.
  let cutoutPath: string | null = null;
  if (photo?.kind === 'ok') {
    const cut = await cutoutPhoto(ctx, deps, { workspaceId, jobId, photo });
    if (cut.kind === 'failed') return fail(deps, ref, cutoutReason(cut.reason));
    cutoutPath = cut.path;
  }

  const first = output.visuals[0];
  if (first === undefined) return fail(deps, ref, 'designer');
  const primary = kit?.colors.primary ?? first.scene.palette[0];
  if (primary === undefined) return fail(deps, ref, 'designer');
  const logo = kit?.logoPath ?? null;
  const design: JobDesign = {
    version: 1,
    prompt_version: promptVersion,
    visuals: output.visuals.map((v): DesignVisual => ({
      concept: v.concept,
      layout_id: v.layout_id,
      scene: v.scene,
      layers: v.layers,
      self_check: v.self_check,
      flags: omittedFlags(
        request,
        v.layers.map((l) => l.role),
      ),
    })),
    cutout_path: cutoutPath,
    brand: {
      primary_hex: primary,
      accent_hex: kit?.colors.accent ?? kit?.colors.secondary ?? null,
      logo_path:
        logo !== null && logo.startsWith(`${workspaceId}/`) && !logo.includes('..') ? logo : null,
    },
    flags: output.flags,
  };

  // (e) Écriture UNIQUE : un autre appel a pu gagner la course, on garde le design gagnant.
  let winner: JobDesign | null;
  try {
    winner = readJobDesign(await deps.db.storeJobDesign(jobId, workspaceId, design));
  } catch (error) {
    // La génération s'est terminée pendant l'appel (annulation) : rien n'est envoyé.
    if (error instanceof AppError && error.code === 'conflict') return { kind: 'skipped' };
    throw error;
  }
  if (winner === null) return fail(deps, ref, 'designer');
  return { kind: 'designed', queued: await enqueuePrepared(deps, ref) };
}
