// Fichiers orphelins d'une collecte tuée (S22) : une collecte écrit ses fichiers sur des chemins propres à son essai
// (`<créneau>.t<N>.<ext>`, `<créneau>.cutout.t<N>.png`, `<créneau>.<format>.r0-t<N>.png`), PUIS la base les référence d'un coup. Tuée entre
// les deux, elle laisse des fichiers sans visuel, dont le numéro d'essai ou l'extension peut différer de ceux du gagnant.
// On retire donc tout fichier de cette forme que AUCUN visuel de la génération ne référence. Jamais : un fichier référencé, un rendu
// de modification (`.r<rev ≥ 1>-…`), le fichier d'un autre envoi (autres créneaux) ni le cache du détourage.
import type { GenerationDeps } from './ports';

/** Forme exacte des fichiers de collecte. Les rendus de modification (`r1-…`) et le cache `cutouts/` n'y correspondent jamais. */
const COLLECT_FILE = /^(\d+)\.(?:t\d+|cutout\.t\d+|\d+x\d+\.r0-t\d+)\.[a-z0-9]+$/;

export async function removeOrphanJobFiles(
  deps: Pick<GenerationDeps, 'db' | 'storage'>,
  input: {
    workspaceId: string;
    jobId: string;
    /** Créneaux de l'envoi concerné ; absent : toute la génération (ménage de 7 jours, plus rien n'est en cours). */
    slots?: ReadonlySet<number>;
    /** Visuels dont les fichiers vont disparaître : ils ne protègent plus rien. */
    ignoreVisuals?: ReadonlySet<string>;
  },
): Promise<number> {
  const { workspaceId, jobId, slots, ignoreVisuals } = input;
  const [files, visuals] = await Promise.all([
    deps.storage.listJobFiles(workspaceId, jobId),
    deps.db.visualsOfJob(jobId, workspaceId),
  ]);
  const referenced = new Set(
    visuals
      .filter((v) => !v.filesDeleted && ignoreVisuals?.has(v.id) !== true)
      .flatMap((v) => [
        ...(v.scenePath === null ? [] : [v.scenePath]),
        ...Object.values(v.renderPaths),
      ]),
  );
  const prefix = `${workspaceId}/${jobId}/`;
  const orphans = files.filter((path) => {
    if (!path.startsWith(prefix) || referenced.has(path)) return false;
    const match = COLLECT_FILE.exec(path.slice(prefix.length));
    if (match === null) return false;
    return slots === undefined || slots.has(Number(match[1]));
  });
  if (orphans.length > 0) await deps.storage.removeVisuals(orphans);
  return orphans.length;
}
