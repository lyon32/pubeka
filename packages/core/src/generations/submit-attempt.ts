// Tâche `media.submit` : envoie UNE tentative au fournisseur. Jamais deux fois, jamais de relance après un résultat incertain
// (TR-MED-10, SECURITY_NOTES EC-META-05). `claim_attempt` garantit qu'un seul appelant envoie.
import { AppError } from '@pubeka/contracts';
import type { ServiceCtx } from '../context';
import { toProviderStates } from '../media/provider-states';
import { layoutSpec } from '@pubeka/media';
import { readJobDesign, type DesignVisual } from '../visuals/job-design';
import { loadAttempt, loadRequest } from './generation-common';
import { isDesignedCapability, isVideoCapability, parseProviderParams } from './generation-config';
import type { GenerationRequest } from './generation-schemas';
import { smallestPosition } from './queue-position';
import type { AttemptRef, GenerationDeps } from './ports';
import { ProviderConfigError, providerUnavailableReason, type SubmitOutcome } from '@pubeka/media';

export type SubmitAttemptOutcome =
  | { kind: 'sent'; requestId: string }
  | { kind: 'rejected' }
  | { kind: 'ambiguous' }
  /** Pas envoyée : déjà prise, annulée ou terminée. Rien à faire, rien à relancer. */
  | { kind: 'skipped' }
  /** EC-CRED-10 : fournisseur en panne ou modèle retiré avant l'envoi ; `fallback` : la bascule est proposée. */
  | { kind: 'unavailable'; fallback: boolean };

/** Texte de secours sans design (modèles qui ne passent pas par le Designer) : les réponses de l'utilisateur. */
export function buildPrompt(request: GenerationRequest): string {
  const lines = (request.answers ?? []).map((a) => a.answer.trim()).filter((a) => a !== '');
  return lines.join('. ').slice(0, 2000);
}

/**
 * Texte de la scène décidé par le Designer, plus la zone que la mise en page garde vide (le code l'ajoute lui-même : l'IA ne
 * décrit jamais les zones). La scène ne contient jamais de texte ni le produit : le code les pose.
 */
export function buildScenePrompt(visual: DesignVisual, request: GenerationRequest): string {
  const zone = layoutSpec(visual.layout_id, request.format ?? '4:5').emptyZoneLabel;
  return `${visual.scene.scene_prompt.trim()}. Leave empty space at ${zone}, for text.`.slice(
    0,
    2000,
  );
}

/**
 * TR-PRF-07 : la place annoncée à l'envoi s'écrit tout de suite (la plus petite des visuels). Meilleur effort : l'envoi est déjà fait
 * et payé, un échec ici ne change rien à son résultat et ne le renvoie jamais.
 */
async function noteSentPosition(
  deps: GenerationDeps,
  ref: AttemptRef,
  position: number,
): Promise<void> {
  try {
    const job = await deps.db.getJob(ref.jobId, ref.workspaceId);
    if (smallestPosition([job?.queuePosition ?? null, position]) === position)
      await deps.db.setQueuePosition(ref.jobId, position);
  } catch {
    // Rien à faire : la page et la reprise relisent la position.
  }
}

export async function submitAttempt(
  ctx: ServiceCtx,
  deps: GenerationDeps,
  ref: AttemptRef,
): Promise<SubmitAttemptOutcome> {
  const attempt = await loadAttempt(deps.db, ref);
  if (attempt.state !== 'prepared') return { kind: 'skipped' };
  const job = await deps.db.getJob(ref.jobId, ref.workspaceId);
  if (job === null) throw new AppError('not_found');
  const model = await deps.db.getModel(attempt.modelId, job.level);

  // S22 : une génération « designée » n'envoie rien tant que le Designer et le détourage n'ont pas écrit le design.
  // L'envoi est sauté (jamais pris) ; `media.design` ré-enfile les envois une fois le design écrit.
  const request = await loadRequest(deps.db, ref);
  const designed = isDesignedCapability(job.capability) && request?.edit_of_visual_id === undefined;
  const design = designed
    ? readJobDesign(await deps.db.getDesign(ref.jobId, ref.workspaceId))
    : null;
  if (designed && design === null) return { kind: 'skipped' };

  // EC-CRED-10 : avant l'envoi, un modèle retiré ou un fournisseur en panne n'envoie rien.
  const states = toProviderStates(
    await deps.db.providerBudgetState(ctx.now().toISOString()),
    ctx.now(),
  );
  const down =
    !deps.generationEnabled() ||
    model?.status !== 'active' ||
    providerUnavailableReason(states[model.providerCode]) === 'down';
  if (down) {
    const rule = await deps.db.routingRule(job.capability);
    const hasFallback =
      deps.generationEnabled() &&
      rule?.active === true &&
      rule.fallbackModelId !== null &&
      !job.fallbackAccepted;
    if (hasFallback) {
      await deps.db.offerFallback(ref.jobId);
      return { kind: 'unavailable', fallback: true };
    }
    await deps.db.abandonGeneration(ref.jobId, ref.workspaceId, 'provider_unavailable');
    return { kind: 'unavailable', fallback: false };
  }

  if (!(await deps.db.claimAttempt(ref.attemptId))) return { kind: 'skipped' };

  // Dès ici l'envoi est « pris » : tout échec AVANT l'appel est un refus certain (rien n'est parti).
  const reject = async (): Promise<SubmitAttemptOutcome> => {
    await deps.db.markAttemptRejected(ref.attemptId);
    await deps.db.finalizeGeneration(ref.jobId, 'provider_rejected');
    return { kind: 'rejected' };
  };

  const client = deps.clients[model.providerCode];
  const params = parseProviderParams(model.level.providerParams);
  if (client === undefined || params === null || request === null) return reject();

  // TR-MED-02 : avec un design, la photo du produit n'est JAMAIS envoyée au modèle de scène (il la redessinerait) : le code pose
  // le détourage lui-même. Modification de scène (c3) : la référence est la SCÈNE SEULE de l'ancien visuel, sans produit ni texte.
  const refPaths = [
    ...(request.reference_paths ?? []),
    ...(design !== null || request.product_image_path === undefined
      ? []
      : [request.product_image_path]),
  ];
  let refUrls: string[];
  let sceneReference: string | null = null;
  try {
    refUrls = await Promise.all(refPaths.map((p) => deps.storage.signReference(p, 3600)));
    if (request.edit_of_visual_id !== undefined) {
      const source = await deps.db.getVisual(request.edit_of_visual_id, ref.workspaceId);
      const scenePath = source?.scenePath ?? null;
      if (source === null || scenePath === null || source.filesDeleted) return await reject();
      sceneReference = await deps.storage.signVisual(scenePath, 3600);
    }
  } catch {
    return reject();
  }
  // Modification de scène : un modèle sans champ de référence ne peut pas recevoir la scène à modifier.
  if (sceneReference !== null && params.referenceField === undefined) return reject();
  const visual = design?.visuals[attempt.slot] ?? design?.visuals[0];
  const prompt =
    visual !== undefined
      ? buildScenePrompt(visual, request)
      : (request.instruction ?? buildPrompt(request)).slice(0, 2000);
  const input: Record<string, unknown> = { ...params.body, [params.promptField]: prompt };
  if (params.negativePromptField !== undefined && visual !== undefined) {
    input[params.negativePromptField] = visual.scene.negative_prompt;
  }
  if (sceneReference !== null && params.referenceField !== undefined) {
    refUrls = [sceneReference, ...refUrls];
  }
  if (params.referenceField !== undefined && refUrls.length > 0)
    input[params.referenceField] = refUrls;
  if (params.imageCountField !== undefined) input[params.imageCountField] = attempt.expectedCount;
  if (
    params.durationField !== undefined &&
    isVideoCapability(job.capability) &&
    job.durationS !== null
  ) {
    input[params.durationField] = job.durationS;
  }

  let outcome: SubmitOutcome;
  try {
    outcome = await client.submit({
      endpoint: model.endpoint,
      input,
      webhookUrl: deps.webhookUrl(model.providerCode, ref),
      attemptId: ref.attemptId,
      slot: attempt.slot,
    });
  } catch (error) {
    // Erreur de configuration levée avant tout appel réseau : rien n'est parti, refus certain. Toute autre exception : doute.
    if (error instanceof ProviderConfigError) return reject();
    outcome = { kind: 'ambiguous', reason: 'unreadable' };
  }

  if (outcome.kind === 'accepted') {
    await deps.db.markAttemptSent(ref.attemptId, outcome.requestId);
    if (outcome.queuePosition !== undefined)
      await noteSentPosition(deps, ref, outcome.queuePosition);
    return { kind: 'sent', requestId: outcome.requestId };
  }
  if (outcome.kind === 'rejected') return reject();
  // Ambigu : le fournisseur a peut-être reçu l'envoi. On le note, on ne renvoie JAMAIS (le webhook peut le rattacher).
  await deps.db.markAttemptAmbiguous(ref.attemptId);
  return { kind: 'ambiguous' };
}
