// Tâche `media.collect` : copie les fichiers livrés dans NOTRE stockage privé, puis livre. Rejouable sans double effet.
// Ordre (TR-DON-04) : 1. copie privée  2. `finish_attempt` (visuels + coût, atomique)  3. `finalize_generation`.
import type { AttemptRow } from '@pubeka/db';
import type { ServiceCtx } from '../context';
import { deliverRendered, type Delivery } from '../visuals/deliver';
import { loadAttempt, loadRequest, resultFromJson } from './generation-common';
import { FILES_RETENTION_DAYS, MAX_COLLECT_TRIES, isVideoCapability } from './generation-config';
import type { AttemptRef, GenerationDeps } from './ports';

export type CollectOutcome =
  | { kind: 'delivered'; delivered: number; finalized: boolean }
  /** Le fournisseur a échoué ou refusé le contenu (nsfw), ou la copie a échoué définitivement (EC-CRED-07). */
  | { kind: 'failed'; reason: 'provider_failed' | 'nsfw' | 'copy_failed'; finalized: boolean }
  /** Copie impossible pour l'instant : la tâche réessaie plus tard (3 essais au plus). */
  | { kind: 'retry'; tries: number }
  /** Rien à faire : déjà livrée, annulée ou pas encore de résultat. */
  | { kind: 'noop' }
  /** Tentative remplacée entre-temps : copie orpheline supprimée, coût compté. */
  | { kind: 'ignored' };

async function finish(
  deps: GenerationDeps,
  ref: AttemptRef,
  outcome: 'delivered' | 'failed' | 'nsfw',
  costUsd: number,
  visuals: Parameters<GenerationDeps['db']['finishAttempt']>[3],
  errorCode: string | undefined,
): Promise<{
  result: Awaited<ReturnType<GenerationDeps['db']['finishAttempt']>>;
  finalized: boolean;
}> {
  const result = await deps.db.finishAttempt(ref.attemptId, outcome, costUsd, visuals);
  let finalized = false;
  if (result.outcome !== 'ignored' && result.remaining === 0) {
    const fin = await deps.db.finalizeGeneration(ref.jobId, errorCode);
    finalized = fin.outcome === 'finalized' || fin.outcome === 'noop';
  }
  return { result, finalized };
}

export async function collectResult(
  ctx: ServiceCtx,
  deps: GenerationDeps,
  ref: AttemptRef,
): Promise<CollectOutcome> {
  const attempt = await loadAttempt(deps.db, ref);
  if (attempt.state !== 'result_received') return { kind: 'noop' };
  const result = resultFromJson(attempt.result);
  if (result === null || result.kind === 'failed') {
    const r = await finish(deps, ref, 'failed', 0, [], 'generation_failed');
    return { kind: 'failed', reason: 'provider_failed', finalized: r.finalized };
  }
  if (result.kind === 'nsfw') {
    // EC-CRED-04 : message neutre, rien du fournisseur n'est gardé ; tout est rendu, rien n'est consommé.
    const r = await finish(deps, ref, 'nsfw', 0, [], undefined);
    return { kind: 'failed', reason: 'nsfw', finalized: r.finalized };
  }

  const tries = await deps.db.recordCollectTry(ref.attemptId);
  const job = await deps.db.getJob(ref.jobId, ref.workspaceId);
  if (job === null) return { kind: 'noop' };
  const kind = isVideoCapability(job.capability) ? 'video' : 'image';
  const provider = (await deps.db.getModel(attempt.modelId, job.level))?.providerCode;

  const copied: { slot: number; path: string; bytes: Uint8Array }[] = [];
  let failed = provider === undefined;
  if (provider !== undefined) {
    const wanted = result.files.slice(0, attempt.expectedCount);
    for (const [i, file] of wanted.entries()) {
      const got = await deps.fetchFile(file.url, { provider, kind });
      if (!got.ok) {
        failed = true;
        break;
      }
      const slot = attempt.slot + i;
      const path = `${ref.workspaceId}/${ref.jobId}/${String(slot)}.t${String(tries)}.${got.file.ext}`;
      try {
        await deps.storage.putVisual(path, got.file.bytes, got.file.contentType);
      } catch {
        failed = true;
        break;
      }
      copied.push({ slot, path, bytes: got.file.bytes });
    }
    if (wanted.length === 0) failed = true;
  }

  // S22 : le code pose produit, texte et logo sur la scène payée AVANT la livraison atomique : le visuel naît complet. Un rendu qui
  // échoue est traité comme une copie qui échoue (EC-CRED-07) : jamais une scène sans texte livrée et facturée.
  const request = await loadRequest(deps.db, ref);
  let deliveries: Delivery[] | null = null;
  if (!failed && request !== null && kind === 'image') {
    try {
      deliveries = await deliverRendered(deps, {
        job,
        request,
        modelId: attempt.modelId,
        scenes: copied,
        tries,
      });
    } catch {
      failed = true;
    }
  }

  if (failed) {
    await deps.storage.removeVisuals(copied.map((c) => c.path));
    if (tries < MAX_COLLECT_TRIES) return { kind: 'retry', tries };
    // EC-CRED-07 : 3 essais passés. Le fournisseur a livré (et facturé) : son coût est compté, le crédit est rendu.
    const r = await finish(deps, ref, 'failed', attempt.estCostUsd, [], 'generation_failed');
    return { kind: 'failed', reason: 'copy_failed', finalized: r.finalized };
  }

  const expires = new Date(ctx.now().getTime() + FILES_RETENTION_DAYS * 86_400_000).toISOString();
  const spec = {
    version: 0,
    source: 'generation',
    capability: job.capability,
    model_id: attempt.modelId,
    level: job.level,
    answers: request?.answers ?? [],
  };
  const r = await finish(
    deps,
    ref,
    'delivered',
    attempt.estCostUsd,
    copied.map((c) => {
      const rendered = deliveries?.find((d) => d.slot === c.slot);
      return rendered === undefined
        ? { slot: c.slot, kind, spec, scenePath: c.path, filesExpireAt: expires }
        : {
            slot: c.slot,
            kind,
            spec: rendered.spec,
            scenePath: c.path,
            filesExpireAt: expires,
            layers: rendered.layers,
            renderPaths: rendered.renderPaths,
          };
    }),
    undefined,
  );
  const own = [...copied.map((c) => c.path), ...(deliveries ?? []).flatMap((d) => d.written)];
  if (r.result.outcome === 'ignored') {
    // Copiée mais la tentative a été remplacée ou annulée : on ne garde pas de fichier sans visuel.
    await deps.storage.removeVisuals(own);
    return { kind: 'ignored' };
  }
  if (r.result.outcome === 'noop') {
    // Une autre collecte a déjà livré : SES fichiers sont référencés, les nôtres (chemins d'essai) ne le sont pas.
    await deps.storage.removeVisuals(own);
    return { kind: 'noop' };
  }
  // Livrée : les fichiers des essais précédents (tâche tuée) ne sont plus référencés ; suppression au mieux, un absent est un succès.
  await deps.storage.removeVisuals(staleTryPaths(copied, deliveries, tries)).catch(() => undefined);
  return { kind: 'delivered', delivered: r.result.delivered, finalized: r.finalized };
}

/** Chemins que les essais précédents ont pu laisser (même forme que ceux de cet essai, numéro plus petit). */
function staleTryPaths(
  copied: readonly { path: string }[],
  deliveries: readonly { written: string[] }[] | null,
  tries: number,
): string[] {
  const mine = [...copied.map((c) => c.path), ...(deliveries ?? []).flatMap((d) => d.written)];
  const out: string[] = [];
  for (let earlier = 1; earlier < tries; earlier += 1)
    for (const path of mine)
      out.push(
        path
          .replace(`.t${String(tries)}.`, `.t${String(earlier)}.`)
          .replace(`-t${String(tries)}.`, `-t${String(earlier)}.`),
      );
  return out;
}

/** Utile aux tâches : une tentative est-elle prête à être collectée ? */
export function isCollectable(attempt: Pick<AttemptRow, 'state'>): boolean {
  return attempt.state === 'result_received';
}
