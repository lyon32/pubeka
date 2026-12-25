// Modifier la SCÈNE d'un visuel (fond, ambiance) : payant, donc par `createGeneration` (capacité c3_edit, crédits réservés,
// `Idempotency-Key`). Le modèle reçoit la scène SEULE de l'ancien visuel (sans produit ni texte) ; `media.collect` recompose avec le
// produit et les calques de la source : ils restent intacts par conception. Aucun Designer, aucun détourage.
import { AppError } from '@pubeka/contracts';
import type { MemberCtx } from '../context';
import { createGeneration, type CreatedGeneration } from '../generations/create-generation';
import type { GenerationDeps } from '../generations/ports';
import { assertCanEdit, loadEditable, renderedFormats } from './editable';

export interface SceneEditInput {
  instruction: string;
  model_id: string;
  level: 'standard' | 'high';
  idempotencyKey: string;
}

export async function startSceneEdit(
  ctx: MemberCtx,
  deps: GenerationDeps,
  visualId: string,
  input: SceneEditInput,
): Promise<CreatedGeneration> {
  assertCanEdit(ctx);
  const instruction = input.instruction.trim();
  if (instruction.length < 3 || instruction.length > 500) throw new AppError('validation_failed');
  const current = await loadEditable(ctx, deps, visualId);
  const format = renderedFormats(current.paths)[0];
  return createGeneration(
    ctx,
    deps,
    {
      capability: 'c3_edit',
      model_id: input.model_id,
      level: input.level,
      count: 1,
      ...(format === undefined ? {} : { format }),
      ...(current.visual.pageId === null ? {} : { page_id: current.visual.pageId }),
      edit_of_visual_id: visualId,
      instruction,
    },
    input.idempotencyKey,
  );
}
