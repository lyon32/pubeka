// Créer un autre format d'un visuel : gratuit, sans fournisseur ni IA. La scène livrée est recadrée par le CODE (jamais étendue par
// une IA : C4 n'est pas branché), puis le produit est reposé dans la zone de la mise en page du nouveau format. Le produit
// étant posé à part, un recadrage ne le coupe jamais. Chaque format porte `method: 'crop'`.
import { randomUUID } from 'node:crypto';
import { AppError } from '@pubeka/contracts';
import { FORMATS, type VisualFormat } from '@pubeka/media';
import type { MemberCtx } from '../context';
import type { GenerationDeps } from '../generations/ports';
import { assertCanEdit, loadEditable, refusedWrite } from './editable';
import { renderStored } from './render-stored';
import { CUTOUT_KEY, renderPathOf } from './visual-paths';
import { layersToJson, type VisualSpecV1 } from './visual-spec';

export async function createVisualFormat(
  ctx: MemberCtx,
  deps: Pick<GenerationDeps, 'db' | 'storage'>,
  visualId: string,
  format: VisualFormat,
): Promise<{ path: string; method: 'crop' }> {
  assertCanEdit(ctx);
  if (!FORMATS.includes(format)) throw new AppError('validation_failed');
  const current = await loadEditable(ctx, deps, visualId);
  // Idempotent : un format déjà créé est rendu tel quel (aucun nouveau fichier).
  const known = current.paths[format];
  if (known !== undefined) return { path: known, method: 'crop' };

  const scene = await deps.storage.readVisual(current.scenePath);
  if (scene === null) throw new AppError('gone');
  const rendered = await renderStored(deps.storage, {
    scene,
    cutoutPath: current.paths[CUTOUT_KEY] ?? null,
    placement: current.spec.product.placement,
    layoutId: current.spec.layout_id,
    format,
    layers: current.layers,
    brand: current.spec.brand,
  });
  const path = renderPathOf(
    ctx.workspace.id,
    current.folder,
    current.slot,
    format,
    current.spec.rev + 1,
    randomUUID().replaceAll('-', ''),
  );
  await deps.storage.putVisual(path, rendered.result.png, 'image/png');
  const spec: VisualSpecV1 = {
    ...current.spec,
    overflow: [
      ...current.spec.overflow,
      ...rendered.result.overflow.filter(
        (o) => !current.spec.overflow.some((x) => x.role === o.role && x.reason === o.reason),
      ),
    ],
  };
  let stored: boolean;
  try {
    stored = await deps.db.updateVisualRender(visualId, ctx.workspace.id, current.spec.rev, {
      spec,
      layers: layersToJson(current.layers),
      renderPaths: { ...current.paths, [format]: path },
    });
  } catch (error) {
    await deps.storage.removeVisuals([path]);
    throw error;
  }
  if (!stored) {
    await deps.storage.removeVisuals([path]);
    throw await refusedWrite(ctx, deps, visualId);
  }
  return { path, method: 'crop' };
}
