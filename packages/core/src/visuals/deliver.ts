// Livraison d'une scène (`media.collect`) : le code pose le produit détouré, le texte et le logo sur la scène payée, puis écrit le
// rendu. Rien ici n'est payant. Chemins propres à l'ESSAI de collecte (`<créneau>.t<essai>.…`, numéro rendu par `record_collect_try`, unique par appel) : deux collectes simultanées n'écrivent ni ne suppriment jamais le même fichier.
// Cas : génération « designée » (design écrit par `media.design`) ou modification de scène (`edit_of_visual_id`, la source
// donne produit, mise en page et calques : ils restent intacts par conception).
import type { Layer } from '@pubeka/media';
import { isDesignedCapability } from '../generations/generation-config';
import type { GenerationRequest } from '../generations/generation-schemas';
import type { GenerationDb, GenerationJob, GenerationStorage } from '../generations/ports';
import { readJobDesign } from './job-design';
import { renderStored } from './render-stored';
import { CUTOUT_KEY, cutoutCopyPath, renderPathOf } from './visual-paths';
import {
  layersToJson,
  readLayers,
  readRenderPaths,
  readVisualSpec,
  type VisualSpecV1,
} from './visual-spec';

export interface SceneFile {
  slot: number;
  path: string;
  bytes: Uint8Array;
}

export interface Delivery {
  slot: number;
  spec: VisualSpecV1;
  layers: ReturnType<typeof layersToJson>;
  renderPaths: Record<string, string>;
  /** Tous les fichiers écrits pour ce visuel (supprimés si la livraison n'aboutit pas). */
  written: string[];
}

export interface DeliverInput {
  job: GenerationJob;
  request: GenerationRequest;
  modelId: string;
  scenes: readonly SceneFile[];
  /** Numéro d'essai de la collecte : dans le nom de chaque fichier écrit. */
  tries: number;
}

/** `null` : ni design ni modification de scène (vidéo, ancien flux) : la scène est livrée telle quelle, spec version 0. */
export async function deliverRendered(
  deps: { db: GenerationDb; storage: GenerationStorage },
  input: DeliverInput,
): Promise<Delivery[] | null> {
  const { job, request, modelId } = input;
  const format = request.format ?? '4:5';
  const token = `t${String(input.tries)}`;
  const written: string[] = [];
  const out: Delivery[] = [];
  const write = async (path: string, bytes: Uint8Array) => {
    await deps.storage.putVisual(path, bytes, 'image/png');
    written.push(path);
  };
  try {
    if (request.edit_of_visual_id !== undefined) {
      const source = await deps.db.getVisual(request.edit_of_visual_id, job.workspaceId);
      if (source === null) throw new Error('visuel source introuvable');
      const spec = readVisualSpec(source.spec);
      if (spec.version !== 1) throw new Error('visuel source sans calques');
      const layers: Layer[] = readLayers(source.layers);
      const sourceCutout = readRenderPaths(source.renderPaths)[CUTOUT_KEY] ?? null;
      for (const scene of input.scenes) {
        const own: string[] = [];
        let cutoutPath: string | null = null;
        if (sourceCutout !== null) {
          const bytes = await deps.storage.readVisual(sourceCutout);
          if (bytes === null) throw new Error('détourage de la source absent');
          cutoutPath = cutoutCopyPath(job.workspaceId, job.id, scene.slot, token);
          await write(cutoutPath, bytes);
          own.push(cutoutPath);
        }
        const rendered = await renderStored(deps.storage, {
          scene: scene.bytes,
          cutoutPath,
          placement: spec.product.placement,
          layoutId: spec.layout_id,
          format,
          layers,
          brand: spec.brand,
        });
        const renderPath = renderPathOf(job.workspaceId, job.id, scene.slot, format, 0, token);
        await write(renderPath, rendered.result.png);
        out.push({
          slot: scene.slot,
          spec: {
            ...spec,
            source: 'scene_edit',
            edit_of: source.id,
            scene: {
              ...spec.scene,
              scene_prompt: (request.instruction ?? '').slice(0, 500),
              model_id: modelId,
              level: job.level,
            },
            product: { cutout_path: cutoutPath, placement: spec.product.placement },
            flags: [...spec.flags.filter((f) => f !== 'LOGO_UNREADABLE'), ...rendered.flags],
            overflow: rendered.result.overflow,
            rev: 0,
          },
          layers: layersToJson(rendered.layers),
          renderPaths: {
            [format]: renderPath,
            ...(cutoutPath === null ? {} : { [CUTOUT_KEY]: cutoutPath }),
          },
          written: [...own, renderPath],
        });
      }
      return out;
    }

    if (!isDesignedCapability(job.capability)) return null;
    const design = readJobDesign(await deps.db.getDesign(job.id, job.workspaceId));
    if (design === null) return null;
    for (const scene of input.scenes) {
      const visual = design.visuals[scene.slot] ?? design.visuals[0];
      if (visual === undefined) throw new Error('design sans visuel');
      let cutoutPath: string | null = null;
      if (design.cutout_path !== null) {
        const bytes = await deps.storage.readVisual(design.cutout_path);
        if (bytes === null) throw new Error('détourage absent du stockage');
        cutoutPath = cutoutCopyPath(job.workspaceId, job.id, scene.slot, token);
        await write(cutoutPath, bytes);
      }
      const layers: Layer[] = [
        ...visual.layers,
        ...(design.brand.logo_path === null
          ? []
          : [{ role: 'logo' as const, path: design.brand.logo_path }]),
      ];
      const placement = visual.scene.product_placement;
      const rendered = await renderStored(deps.storage, {
        scene: scene.bytes,
        cutoutPath,
        placement,
        layoutId: visual.layout_id,
        format,
        layers,
        brand: design.brand,
      });
      const renderPath = renderPathOf(job.workspaceId, job.id, scene.slot, format, 0, token);
      await write(renderPath, rendered.result.png);
      out.push({
        slot: scene.slot,
        spec: {
          version: 1,
          source: 'designer',
          concept: visual.concept,
          layout_id: visual.layout_id,
          layout_library: 1,
          format: '4:5',
          scene: {
            scene_prompt: visual.scene.scene_prompt,
            negative_prompt: visual.scene.negative_prompt,
            palette: visual.scene.palette,
            model_id: modelId,
            level: job.level,
          },
          product: { cutout_path: cutoutPath, placement },
          brand: { primary_hex: design.brand.primary_hex, accent_hex: design.brand.accent_hex },
          self_check: visual.self_check,
          flags: [...design.flags, ...visual.flags, ...rendered.flags],
          overflow: rendered.result.overflow,
          rev: 0,
        },
        layers: layersToJson(rendered.layers),
        renderPaths: {
          [format]: renderPath,
          ...(cutoutPath === null ? {} : { [CUTOUT_KEY]: cutoutPath }),
        },
        written: cutoutPath === null ? [renderPath] : [cutoutPath, renderPath],
      });
    }
    return out;
  } catch (error) {
    // Rien ne reste d'une livraison qui n'aboutit pas : un rejeu repart d'une base propre.
    await deps.storage.removeVisuals(written).catch(() => undefined);
    throw error;
  }
}
