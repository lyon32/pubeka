// « 3 autres », « visuels similaires » (S23, décision 4) : ce que la nouvelle génération reprend du visuel source, sans rien
// inventer. Tout est contrôlé ICI, avant la moindre réservation de crédits.
import { AppError } from '@pubeka/contracts';
import type { MemberCtx } from '../context';
import { readPhoto } from '../visuals/cutout';
import { loadEditable } from '../visuals/editable';
import { parseStoredRequest, type GenerationRequest, type Inspiration } from './generation-schemas';
import type { GenerationDeps } from './ports';

/** Un visuel issu d'une modification de scène renvoie à son visuel d'origine ; on ne remonte pas plus loin que cela. */
const MAX_HOPS = 5;
const MAX_COPY = 120;

const COPY_KEYS = {
  headline: 'headline',
  price: 'price',
  cta: 'cta_label',
  contact: 'contact',
  promo: 'promo',
} as const;

export interface SimilarSource {
  inspiration: Inspiration;
  /** Textes des calques du visuel source (`undefined` : aucun). */
  copy: GenerationRequest['copy'];
  /** Photo du produit de la demande d'origine (`undefined` : le visuel source n'en avait pas). */
  productImagePath: string | undefined;
}

/** Remonte les modifications de scène jusqu'à une demande qui porte la photo ; sans photo trouvée, il n'y en a pas. */
async function originalPhoto(
  deps: Pick<GenerationDeps, 'db'>,
  workspaceId: string,
  firstJobId: string | null,
): Promise<string | undefined> {
  let jobId = firstJobId;
  for (let hop = 0; hop < MAX_HOPS && jobId !== null; hop += 1) {
    const stored = parseStoredRequest(await deps.db.getRequest(jobId, workspaceId));
    if (stored === null) return undefined;
    if (stored.request.product_image_path !== undefined) return stored.request.product_image_path;
    if (stored.request.edit_of_visual_id === undefined) return undefined;
    const previous = await deps.db.getVisual(stored.request.edit_of_visual_id, workspaceId);
    jobId = previous?.jobId ?? null;
  }
  return undefined;
}

/**
 * Charge le visuel source : même espace (sinon `not_found`), image, version 1 (sinon `conflict` `legacy_visual`), fichiers
 * présents et non échus (sinon `gone`). Une photo reprise dont le fichier n'existe plus (le détourage du cache ne se retrouve
 * que par le contenu de la photo) répond `gone` `product_photo_gone` : pas de visuel sans le produit, pas d'échec après réservation.
 */
export async function loadSimilarSource(
  ctx: MemberCtx,
  deps: Pick<GenerationDeps, 'db' | 'storage'>,
  visualId: string,
  request: GenerationRequest,
): Promise<SimilarSource> {
  const source = await loadEditable(ctx, deps, visualId);
  const workspaceId = ctx.workspace.id;

  let productImagePath = request.product_image_path;
  if (productImagePath === undefined) {
    productImagePath = await originalPhoto(deps, workspaceId, source.visual.jobId);
    if (productImagePath !== undefined) {
      const photo = await readPhoto(deps, workspaceId, productImagePath);
      if (photo.kind !== 'ok') {
        throw new AppError('gone', { meta: { reason: 'product_photo_gone' } });
      }
    }
  }

  const copy: NonNullable<GenerationRequest['copy']> = {};
  for (const layer of source.layers) {
    if (layer.role === 'logo') continue;
    if (layer.text.length < 1 || layer.text.length > MAX_COPY) continue;
    copy[COPY_KEYS[layer.role]] = layer.text;
  }

  return {
    inspiration: {
      concept: source.spec.concept.slice(0, 300),
      layout_id: source.spec.layout_id,
      palette: source.spec.scene.palette,
    },
    copy: Object.keys(copy).length === 0 ? undefined : copy,
    productImagePath,
  };
}
