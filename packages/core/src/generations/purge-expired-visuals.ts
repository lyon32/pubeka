// Tâche `media.cleanup` (quotidienne) : les fichiers générés sont effacés après 7 jours (TR-DON-02), jamais ceux d'un visuel utilisé
// dans une campagne (la base ne rend que les visuels non utilisés).
import type { ServiceCtx } from '../context';
import type { GenerationDeps } from './ports';

function pathsOf(renderPaths: unknown): string[] {
  if (typeof renderPaths !== 'object' || renderPaths === null) return [];
  return Object.values(renderPaths).filter((v): v is string => typeof v === 'string');
}

export async function purgeExpiredVisuals(
  ctx: ServiceCtx,
  deps: GenerationDeps,
): Promise<{ purged: number; failed: number }> {
  const now = ctx.now().toISOString();
  const expired = await deps.db.claimExpiredVisuals(now);
  const done: string[] = [];
  let failed = 0;
  for (const v of expired) {
    try {
      // Un fichier déjà absent est un succès (reprise après un échec partiel).
      await deps.storage.removeVisuals([
        ...(v.scenePath === null ? [] : [v.scenePath]),
        ...pathsOf(v.renderPaths),
      ]);
      done.push(v.visualId);
    } catch {
      // Pas de confirmation : la réservation expire et la base rend ce visuel à la prochaine passe.
      failed += 1;
    }
  }
  if (done.length > 0) await deps.db.confirmVisualsDeleted(done, now);
  return { purged: done.length, failed };
}
