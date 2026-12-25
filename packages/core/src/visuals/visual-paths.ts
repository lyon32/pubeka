// Chemins de stockage des visuels rendus. Un rendu s'écrit sur un chemin propre à sa VERSION (`rev`), jamais par-dessus l'ancien :
// si la base refuse la mise à jour (version périmée), le nouveau fichier est supprimé et l'ancien rendu reste intact.
import { FORMATS, type VisualFormat } from '@pubeka/media';

const fileName = (format: VisualFormat): string => format.replace(':', 'x');

/** `<espace>/<génération>/<créneau>.<format>.png` pour la version 0 (livraison), `….r<rev>.png` ensuite. */
export function renderPathOf(
  workspaceId: string,
  jobId: string,
  slot: number,
  format: VisualFormat,
  rev = 0,
  token = '',
): string {
  const suffix =
    rev === 0 && token === '' ? '' : `.r${String(rev)}${token === '' ? '' : `-${token}`}`;
  return `${workspaceId}/${jobId}/${String(slot)}.${fileName(format)}${suffix}.png`;
}

/** Copie du détourage PROPRE à un visuel (ménage à 7 jours avec lui, TR-DON-02) ; clé `cutout` de `render_paths`. */
export function cutoutCopyPath(
  workspaceId: string,
  jobId: string,
  slot: number,
  token = '',
): string {
  return `${workspaceId}/${jobId}/${String(slot)}.cutout${token === '' ? '' : `.${token}`}.png`;
}

export const CUTOUT_KEY = 'cutout';

/** Formats rendus montrés au client : la clé interne `cutout` n'en fait jamais partie. */
export function publicFormats(renderPaths: Record<string, string>): [VisualFormat, string][] {
  return FORMATS.flatMap((format) => {
    const path = renderPaths[format];
    return path === undefined ? [] : [[format, path] as [VisualFormat, string]];
  });
}
