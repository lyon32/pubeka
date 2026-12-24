// Tâche `media.submit` : envoie UNE tentative au fournisseur. Jamais deux fois, jamais de relance après un résultat incertain
// (TR-MED-10, SECURITY_NOTES EC-META-05). `claim_attempt` garantit qu'un seul appelant envoie.
import { AppError } from '@pubeka/contracts';
import type { ServiceCtx } from '../context';
import { toProviderStates } from '../media/provider-states';
import { loadAttempt, loadRequest } from './generation-common';
import { parseProviderParams, isVideoCapability } from './generation-config';
import type { GenerationRequest } from './generation-schemas';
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

/** Texte envoyé au fournisseur : provisoire jusqu'au Designer (S22), construit seulement avec les réponses de l'utilisateur. */
export function buildPrompt(request: GenerationRequest): string {
  const lines = (request.answers ?? []).map((a) => a.answer.trim()).filter((a) => a !== '');
  return lines.join('. ').slice(0, 2000);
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
  const request = await loadRequest(deps.db, ref);
  if (client === undefined || params === null || request === null) return reject();

  const refPaths = [
    ...(request.reference_paths ?? []),
    ...(request.product_image_path === undefined ? [] : [request.product_image_path]),
  ];
  let refUrls: string[];
  try {
    refUrls = await Promise.all(refPaths.map((p) => deps.storage.signReference(p, 3600)));
  } catch {
    return reject();
  }
  const input: Record<string, unknown> = {
    ...params.body,
    [params.promptField]: buildPrompt(request),
  };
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
    });
  } catch (error) {
    // Erreur de configuration levée avant tout appel réseau : rien n'est parti, refus certain. Toute autre exception : doute.
    if (error instanceof ProviderConfigError) return reject();
    outcome = { kind: 'ambiguous', reason: 'unreadable' };
  }

  if (outcome.kind === 'accepted') {
    await deps.db.markAttemptSent(ref.attemptId, outcome.requestId);
    return { kind: 'sent', requestId: outcome.requestId };
  }
  if (outcome.kind === 'rejected') return reject();
  // Ambigu : le fournisseur a peut-être reçu l'envoi. On le note, on ne renvoie JAMAIS (le webhook peut le rattacher).
  await deps.db.markAttemptAmbiguous(ref.attemptId);
  return { kind: 'ambiguous' };
}
