// Ce que chaque modification d'un visuel (calque, format, scène) vérifie avant de toucher quoi que ce soit : rôle, espace en
// écriture, visuel de CET espace (un autre espace = `not_found`), fichiers présents, version 1 du spec.
import { AppError } from '@pubeka/contracts';
import type { Layer, VisualFormat } from '@pubeka/media';
import type { MemberCtx } from '../context';
import type { GenerationDeps, VisualRecord } from '../generations/ports';
import { assertRole, assertWritable } from '../workspaces/guards';
import { publicFormats } from './visual-paths';
import { isExpired } from './visual-view';
import { readLayers, readRenderPaths, readVisualSpec, type VisualSpecV1 } from './visual-spec';

export interface EditableVisual {
  visual: VisualRecord;
  scenePath: string;
  spec: VisualSpecV1;
  layers: Layer[];
  paths: Record<string, string>;
  /** Dossier et créneau des fichiers : ceux de la génération d'origine. */
  folder: string;
  slot: number;
}

export interface VisualView {
  id: string;
  rev: number;
  layers: Layer[];
  formats: Record<string, string>;
  overflow: VisualSpecV1['overflow'];
}

export const SIGNED_URL_TTL_S = 15 * 60;

/** Modifier un visuel : propriétaire et éditeur (SECURITY_NOTES §2.4), espace en écriture. */
export function assertCanEdit(ctx: MemberCtx): void {
  assertRole(ctx, ['owner', 'editor']);
  assertWritable(ctx);
}

export async function loadEditable(
  ctx: MemberCtx,
  deps: Pick<GenerationDeps, 'db'>,
  visualId: string,
): Promise<EditableVisual> {
  const visual = await deps.db.getVisual(visualId, ctx.workspace.id);
  if (visual === null) throw new AppError('not_found');
  if (visual.kind !== 'image') throw new AppError('conflict', { meta: { reason: 'not_image' } });
  // Fichiers effacés (ménage à 7 jours) ou échus : plus rien à modifier.
  const gone = isExpired(
    {
      filesDeleted: visual.filesDeleted,
      purgeClaimed: visual.filesPurgeClaimed,
      usedInCampaign: visual.usedInCampaign,
      filesExpireAt: visual.filesExpireAt,
      scenePath: visual.scenePath,
    },
    ctx.now(),
  );
  if (gone || visual.scenePath === null) {
    throw new AppError('gone');
  }
  const spec = readVisualSpec(visual.spec);
  // Une scène de S21 n'a ni calques ni mise en page : elle reste affichable telle quelle, jamais modifiée.
  if (spec.version !== 1) throw new AppError('conflict', { meta: { reason: 'legacy_visual' } });
  return {
    visual,
    scenePath: visual.scenePath,
    spec,
    layers: readLayers(visual.layers),
    paths: readRenderPaths(visual.renderPaths),
    folder: visual.jobId ?? visual.id,
    slot: visual.slot ?? 0,
  };
}

/**
 * La base a refusé l'écriture d'un rendu : version périmée (`conflict`) OU visuel réservé par le ménage / supprimé pendant le rendu
 * (`gone`). Le code relit le visuel pour dire lequel ; l'appelant a déjà supprimé ses nouveaux fichiers.
 */
export async function refusedWrite(
  ctx: MemberCtx,
  deps: Pick<GenerationDeps, 'db'>,
  visualId: string,
): Promise<AppError> {
  const now = await deps.db.getVisual(visualId, ctx.workspace.id);
  if (now === null || now.filesDeleted || now.filesPurgeClaimed) return new AppError('gone');
  return new AppError('conflict', { meta: { reason: 'stale_version' } });
}

/** Formats déjà rendus, dans l'ordre de la bibliothèque. */
export function renderedFormats(paths: Record<string, string>): VisualFormat[] {
  return publicFormats(paths).map(([format]) => format);
}

export async function toView(
  deps: Pick<GenerationDeps, 'storage'>,
  visualId: string,
  spec: VisualSpecV1,
  layers: Layer[],
  paths: Record<string, string>,
): Promise<VisualView> {
  const formats: Record<string, string> = {};
  for (const [format, path] of publicFormats(paths)) {
    formats[format] = await deps.storage.signVisual(path, SIGNED_URL_TTL_S);
  }
  return { id: visualId, rev: spec.rev, layers, formats, overflow: spec.overflow };
}
