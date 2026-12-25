// Tâche `media.cleanup` (quotidienne) : les fichiers générés sont effacés après 7 jours (TR-DON-02), jamais ceux d'un visuel utilisé
// dans une campagne (la base ne rend que les visuels non utilisés).
import type { ServiceCtx } from '../context';
import { FILES_RETENTION_DAYS } from './generation-config';
import { removeOrphanJobFiles } from './orphan-files';
import type { GenerationDeps } from './ports';

/** Espaces ajoutés au nettoyage du cache à chaque passe (borne). */
const CACHE_WORKSPACES_PER_PASS = 200;

function pathsOf(renderPaths: unknown): string[] {
  if (typeof renderPaths !== 'object' || renderPaths === null) return [];
  return Object.values(renderPaths).filter((v): v is string => typeof v === 'string');
}

/**
 * Cache du détourage (`<espace>/cutouts/<sha>.png`) : un simple cache, jamais une donnée du client. Chaque visuel a SA copie (clé
 * `cutout` de `render_paths`, supprimée avec lui) ; pour les espaces traités, on retire aussi les fichiers du cache créés depuis
 * plus de 7 jours, SAUF ceux qu'une génération en cours utilise. Un échec ici n'empêche rien : la passe suivante recommence.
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
      // Jamais un détourage dont une génération en cours a besoin (sa scène payée serait perdue). Lu JUSTE avant la suppression ;
      // une lecture en échec saute l'espace (le `catch` ci-dessous) : dans le doute, on ne supprime rien.
      const refs = await deps.db.activeCutoutRefs(workspaceId);
      if (refs.pending) continue;
      await deps.storage.removeVisuals(old.filter((path) => !refs.paths.includes(path)));
    } catch {
      // Rien à confirmer : un cache non nettoyé se nettoie à la passe suivante.
    }
  }
}

/**
 * Fichiers d'une collecte tuée APRÈS la livraison (aucun visuel ne les référence jamais) : retirés avec les visuels de leur génération.
 * Un échec n'empêche rien : la passe suivante recommence tant qu'un visuel de la génération expire.
 */
async function purgeOrphans(
  deps: GenerationDeps,
  expired: Awaited<ReturnType<GenerationDeps['db']['claimExpiredVisuals']>>,
  done: ReadonlySet<string>,
): Promise<void> {
  const jobs = new Map<string, { workspaceId: string; jobId: string }>();
  for (const v of expired) {
    const [workspace, jobId, file, ...rest] = v.scenePath?.split('/') ?? [];
    if (
      workspace === v.workspaceId &&
      jobId !== undefined &&
      file !== undefined &&
      rest.length === 0
    ) {
      jobs.set(`${workspace}/${jobId}`, { workspaceId: workspace, jobId });
    }
  }
  for (const { workspaceId, jobId } of jobs.values()) {
    try {
      await removeOrphanJobFiles(deps, { workspaceId, jobId, ignoreVisuals: done });
    } catch {
      // Rien à confirmer : un orphelin non retiré se retire à la passe suivante.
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
  await purgeOrphans(deps, expired, new Set(done));
  // Espaces des visuels expirés, plus ceux d'une génération créée il y a 7 à 14 jours : une génération échouée après le détourage
  // n'a aucun visuel, mais son cache doit partir aussi. La fenêtre de 7 jours est visitée par 7 passes quotidiennes ; bornée à 200.
  const day = 86_400_000;
  const old = await deps.db
    .workspacesWithJobsBetween(
      new Date(ctx.now().getTime() - 2 * FILES_RETENTION_DAYS * day).toISOString(),
      new Date(ctx.now().getTime() - FILES_RETENTION_DAYS * day).toISOString(),
      CACHE_WORKSPACES_PER_PASS,
    )
    .catch(() => []);
  await purgeCutoutCache(ctx, deps, new Set([...expired.map((v) => v.workspaceId), ...old]));
  return { purged: done.length, failed };
}
