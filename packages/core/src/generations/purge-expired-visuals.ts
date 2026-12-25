// Tâche `media.cleanup` (quotidienne) : les fichiers générés sont effacés après 7 jours (TR-DON-02), jamais ceux d'un visuel utilisé
// dans une campagne (la base ne rend que les visuels non utilisés).
import type { ServiceCtx } from '../context';
import { FILES_RETENTION_DAYS } from './generation-config';
import type { GenerationDeps } from './ports';

function pathsOf(renderPaths: unknown): string[] {
  if (typeof renderPaths !== 'object' || renderPaths === null) return [];
  return Object.values(renderPaths).filter((v): v is string => typeof v === 'string');
}

/**
 * Cache du détourage (`<espace>/cutouts/<sha>.png`) : un simple cache, jamais une donnée du client. Chaque visuel a SA copie (clé
 * `cutout` de `render_paths`, supprimée avec lui) ; pour les espaces traités, on retire aussi les fichiers du cache créés depuis
 * plus de 7 jours. Un échec ici n'empêche rien : la passe suivante recommence.
 */
async function purgeCutoutCache(
  ctx: ServiceCtx,
  deps: GenerationDeps,
  workspaces: ReadonlySet<string>,
): Promise<void> {
  const before = new Date(ctx.now().getTime() - FILES_RETENTION_DAYS * 86_400_000);
  for (const workspaceId of workspaces) {
    try {
      const old = await deps.storage.listCutoutCache(workspaceId, before);
      await deps.storage.removeVisuals(old);
    } catch {
      // Rien à confirmer : un cache non nettoyé se nettoie à la passe suivante.
    }
  }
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
  await purgeCutoutCache(ctx, deps, new Set(expired.map((v) => v.workspaceId)));
  return { purged: done.length, failed };
}
