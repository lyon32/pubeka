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
): Promise<{ purged: number }> {
  const expired = await deps.db.claimExpiredVisuals(ctx.now().toISOString());
  for (const v of expired) {
    await deps.storage.removeVisuals([
      ...(v.scenePath === null ? [] : [v.scenePath]),
      ...pathsOf(v.renderPaths),
    ]);
  }
  return { purged: expired.length };
}
