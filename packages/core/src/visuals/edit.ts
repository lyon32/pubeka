// Modifier un calque (texte, couleur, retrait, logo) : chemin STRUCTURÉ, gratuit et sans appel à un fournisseur ni à une IA
// (TR-MED-03). Le code relit la scène telle quelle (octet pour octet) et re-rend CHAQUE format déjà créé : jamais un format avec
// l'ancien texte. Un débordement ou un caractère absent de la police : rien n'est enregistré, le client est prévenu (EC-CRED-13).
// Écriture : les nouveaux fichiers vont sur un chemin propre à la version (jamais par-dessus l'ancien) ; la base ne met à jour que
// si la version attendue est encore la bonne. Sinon le nouveau fichier est supprimé et la réponse est `conflict`.
import { randomUUID } from 'node:crypto';
import { AppError } from '@pubeka/contracts';
import {
  inspectImage,
  type Layer,
  type LayerOverflow,
  type TextRole,
  type VisualFormat,
  TEXT_ROLES,
} from '@pubeka/media';
import { createLogger } from '@pubeka/shared';
import { z } from 'zod';
import type { MemberCtx } from '../context';
import type { GenerationDeps } from '../generations/ports';
import { assertLogoPath } from '../meta/brand-kit';
import {
  assertCanEdit,
  loadEditable,
  refusedWrite,
  renderedFormats,
  toView,
  type EditableVisual,
  type VisualView,
} from './editable';
import { renderStored } from './render-stored';
import { CUTOUT_KEY, renderPathOf } from './visual-paths';
import { layersToJson, type VisualSpecV1 } from './visual-spec';

const logger = createLogger({ base: { module: 'visual-edit' } });

const hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/);
const textRole = z.enum(TEXT_ROLES);

/** Une modification structurée d'un calque (donnée du client ou sortie du Designer : validée, jamais prise telle quelle). */
export const layerPatchSchema = z.discriminatedUnion('op', [
  z.strictObject({
    role: textRole,
    op: z.literal('set_text'),
    value: z.string().trim().min(1).max(120),
  }),
  z.strictObject({ role: textRole, op: z.literal('set_color'), value: hex }),
  z.strictObject({ role: z.enum([...TEXT_ROLES, 'logo']), op: z.literal('remove') }),
  z.strictObject({
    role: z.literal('logo'),
    op: z.literal('set_logo'),
    value: z.string().min(1).max(300),
  }),
]);
export type LayerEdit = z.infer<typeof layerPatchSchema>;
const patchListSchema = z.array(layerPatchSchema).min(1).max(6);

export interface LayerEditResult {
  /** `false` : un débordement ou un caractère absent de la police a empêché l'enregistrement (rien n'est modifié). */
  saved: boolean;
  overflow: LayerOverflow[];
  visual: VisualView;
}

function isText(layer: Layer): layer is Extract<Layer, { text: string }> {
  return layer.role !== 'logo';
}

/** Applique les modifications aux calques ; `touched` : les rôles visés (un débordement ancien d'un autre rôle ne bloque pas). */
async function patched(
  ctx: MemberCtx,
  deps: Pick<GenerationDeps, 'storage'>,
  layers: readonly Layer[],
  patch: readonly LayerEdit[],
): Promise<{ layers: Layer[]; touched: Set<TextRole> }> {
  let next = [...layers];
  const touched = new Set<TextRole>();
  for (const p of patch) {
    if (p.role !== 'logo') touched.add(p.role);
    if (p.op === 'set_text') {
      const has = next.some((l) => l.role === p.role);
      next = has
        ? next.map((l) => (isText(l) && l.role === p.role ? { ...l, text: p.value } : l))
        : [...next, { role: p.role, text: p.value }];
    } else if (p.op === 'set_color') {
      if (!next.some((l) => l.role === p.role)) {
        throw new AppError('validation_failed', {
          meta: { reason: 'layer_missing', role: p.role },
        });
      }
      next = next.map((l) => (isText(l) && l.role === p.role ? { ...l, color: p.value } : l));
    } else if (p.op === 'remove') {
      next = next.filter((l) => l.role !== p.role);
    } else {
      // Le nouveau logo : un fichier de CET espace, lisible (PNG, JPEG ou WebP, jamais un SVG).
      assertLogoPath(ctx.workspace.id, p.value);
      const bytes = await deps.storage.readBrand(p.value);
      if (bytes === null || (await inspectImage(bytes)) === null) {
        throw new AppError('validation_failed', { meta: { reason: 'logo_unreadable' } });
      }
      next = [...next.filter((l) => l.role !== 'logo'), { role: 'logo', path: p.value }];
    }
  }
  return { layers: next, touched };
}

/** Re-rend les formats donnés à partir de la scène livrée. Un format qui échoue est retiré (jamais gardé avec l'ancien texte). */
async function renderFormats(
  deps: Pick<GenerationDeps, 'storage'>,
  current: EditableVisual,
  layers: Layer[],
  formats: readonly VisualFormat[],
  rev: number,
  token: string,
): Promise<{
  paths: Record<string, string>;
  written: string[];
  overflow: LayerOverflow[];
  flags: string[];
  layers: Layer[];
}> {
  const scene = await deps.storage.readVisual(current.scenePath);
  if (scene === null) throw new AppError('gone');
  const paths: Record<string, string> = {};
  const written: string[] = [];
  const overflow: LayerOverflow[] = [];
  const flags: string[] = [];
  let kept: Layer[] = layers;
  for (const format of formats) {
    try {
      const rendered = await renderStored(deps.storage, {
        scene,
        cutoutPath: current.paths[CUTOUT_KEY] ?? null,
        placement: current.spec.product.placement,
        layoutId: current.spec.layout_id,
        format,
        layers,
        brand: current.spec.brand,
      });
      const path = renderPathOf(
        current.visual.workspaceId,
        current.folder,
        current.slot,
        format,
        rev,
        token,
      );
      await deps.storage.putVisual(path, rendered.result.png, 'image/png');
      written.push(path);
      paths[format] = path;
      kept = rendered.layers;
      flags.push(...rendered.flags);
      for (const o of rendered.result.overflow) {
        if (!overflow.some((x) => x.role === o.role && x.reason === o.reason)) overflow.push(o);
      }
    } catch (error) {
      logger.warn('Format non re-rendu : retiré', { format, err: error });
    }
  }
  if (Object.keys(paths).length === 0)
    throw new AppError('internal_error', { meta: { reason: 'render_failed' } });
  return { paths, written, overflow, flags, layers: kept };
}

/**
 * Les textes d'un visuel montré par une publicité PUBLIÉE ne changent plus : Pubeka montrerait une image qui n'est pas celle en ligne
 * chez Meta. Un autre format reste permis (nouveau fichier, rien ne remplace l'image publiée). Refus rapide, avant tout rendu : la base
 * refait ce contrôle, de façon atomique, au moment de l'écriture.
 */
async function assertNotPublished(
  ctx: MemberCtx,
  deps: Pick<GenerationDeps, 'db'>,
  visualId: string,
): Promise<void> {
  if (await deps.db.visualInPublishedAd(visualId, ctx.workspace.id)) {
    throw new AppError('conflict', { meta: { reason: 'visual_published' } });
  }
}

export async function applyLayerEdit(
  ctx: MemberCtx,
  deps: Pick<GenerationDeps, 'db' | 'storage'>,
  visualId: string,
  rawPatch: unknown,
): Promise<LayerEditResult> {
  assertCanEdit(ctx);
  const parsed = patchListSchema.safeParse(rawPatch);
  if (!parsed.success) throw new AppError('validation_failed');
  const current = await loadEditable(ctx, deps, visualId);
  await assertNotPublished(ctx, deps, visualId);
  const { layers, touched } = await patched(ctx, deps, current.layers, parsed.data);

  const rev = current.spec.rev + 1;
  const formats = renderedFormats(current.paths);
  const rendered = await renderFormats(
    deps,
    current,
    layers,
    formats,
    rev,
    randomUUID().replaceAll('-', ''),
  );

  // EC-CRED-13 : un texte qui ne tient pas (ou un caractère absent de la police) n'est PAS enregistré.
  const blocking = rendered.overflow.filter((o) => touched.has(o.role));
  if (blocking.length > 0) {
    await deps.storage.removeVisuals(rendered.written);
    return {
      saved: false,
      overflow: blocking,
      visual: await toView(deps, current.visual.id, current.spec, current.layers, current.paths),
    };
  }

  const renderPaths = {
    ...rendered.paths,
    ...(current.paths[CUTOUT_KEY] === undefined ? {} : { [CUTOUT_KEY]: current.paths[CUTOUT_KEY] }),
  };
  const spec: VisualSpecV1 = {
    ...current.spec,
    flags: [...current.spec.flags.filter((f) => f !== 'LOGO_UNREADABLE'), ...rendered.flags],
    overflow: rendered.overflow,
  };
  // Le contrôle « publié ou en cours de publication » est refait par la base, dans la même transaction que l'écriture et sous le
  // verrou du visuel (migration 0031) : une publication arrivée pendant le rendu refuse ici (conflict) et les nouveaux fichiers repartent.
  let written: boolean;
  try {
    written = await deps.db.updateVisualRender(visualId, ctx.workspace.id, current.spec.rev, {
      spec,
      layers: layersToJson(rendered.layers),
      renderPaths,
    });
  } catch (error) {
    await deps.storage.removeVisuals(rendered.written);
    throw error;
  }
  if (!written) {
    // Version périmée (une autre modification est passée) : le nouveau fichier part, l'ancien rendu reste.
    await deps.storage.removeVisuals(rendered.written);
    throw await refusedWrite(ctx, deps, visualId);
  }
  // La base a accepté : l'ancien rendu n'est plus référencé. Une suppression en échec laisse un fichier orphelin (journalisé).
  const old = formats.map((f) => current.paths[f]).filter((p): p is string => p !== undefined);
  await deps.storage.removeVisuals(old).catch((error: unknown) => {
    logger.warn('Ancien rendu non supprimé', { visualId, err: error });
  });
  return {
    saved: true,
    overflow: rendered.overflow,
    visual: await toView(deps, visualId, { ...spec, rev }, rendered.layers, renderPaths),
  };
}
