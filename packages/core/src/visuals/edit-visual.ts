// POST /visuals/{id}/edit : l'orchestration des trois formes. Aucune ne dépense avant d'avoir vérifié rôle, espace et fichiers.
//  - `{layers}` : calques, 0 crédit, 0 IA.
//  - `{instruction}` : l'assistant classe (texte seulement, 0 crédit) → calque appliqué, question, ou scène À CONFIRMER (rien n'est dépensé).
//  - `{instruction, scene}` : la scène, payante (`startSceneEdit`), sans reclasser : aucun appel IA de plus.
import { z } from 'zod';
import type { MemberCtx } from '../context';
import type { CreatedGeneration } from '../generations/create-generation';
import { classifyEdit } from './classify-edit';
import { applyLayerEdit, layerPatchSchema, type LayerEditResult } from './edit';
import { startSceneEdit } from './scene-edit';
import { presentStored } from './visual-library';
import type { VisualDeps } from './visual-deps';
import type { PublicVisual } from './visual-view';

export const visualEditRequestSchema = z.union([
  z.strictObject({ layers: z.array(layerPatchSchema).min(1).max(6) }),
  z.strictObject({
    instruction: z.string().trim().min(3).max(500),
    scene: z
      .strictObject({ model_id: z.string().min(1).max(100), level: z.enum(['standard', 'high']) })
      .optional(),
  }),
]);
export type VisualEditRequest = z.infer<typeof visualEditRequestSchema>;

export interface LayersEditBody {
  type: 'layers';
  saved: boolean;
  overflow: {
    role: string;
    reason: 'too_long' | 'missing_glyph';
    min_font_px: number;
    chars?: string[];
  }[];
  visual: PublicVisual;
}
export type VisualEditOutcome =
  | {
      status: 200;
      body:
        | LayersEditBody
        | { type: 'question'; question: string }
        | { type: 'scene'; instruction: string };
    }
  | { status: 202; created: CreatedGeneration };

async function layersBody(
  ctx: MemberCtx,
  deps: VisualDeps,
  visualId: string,
  patch: unknown,
): Promise<LayersEditBody> {
  const result: LayerEditResult = await applyLayerEdit(ctx, deps, visualId, patch);
  return {
    type: 'layers',
    saved: result.saved,
    overflow: result.overflow.map((o) => ({
      role: o.role,
      reason: o.reason,
      min_font_px: o.minFontPx,
      ...(o.chars === undefined ? {} : { chars: o.chars }),
    })),
    visual: await presentStored(ctx, deps, visualId),
  };
}

export async function editVisual(
  ctx: MemberCtx,
  deps: VisualDeps,
  visualId: string,
  request: VisualEditRequest,
  idempotencyKey: string,
): Promise<VisualEditOutcome> {
  if ('layers' in request) {
    return { status: 200, body: await layersBody(ctx, deps, visualId, request.layers) };
  }
  if (request.scene !== undefined) {
    const created = await startSceneEdit(ctx, deps, visualId, {
      instruction: request.instruction,
      model_id: request.scene.model_id,
      level: request.scene.level,
      idempotencyKey,
    });
    return { status: 202, created };
  }
  const out = await classifyEdit(ctx, deps, visualId, request.instruction);
  if (out.type === 'layer_edit') {
    return { status: 200, body: await layersBody(ctx, deps, visualId, out.patch) };
  }
  if (out.type === 'scene_edit') {
    return { status: 200, body: { type: 'scene', instruction: out.scene_instruction } };
  }
  return { status: 200, body: { type: 'question', question: out.question } };
}
