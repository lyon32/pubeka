// Rendu d'un visuel depuis ses octets de stockage : lit le détourage et le logo, puis appelle `renderVisual` (@pubeka/media).
// Le logo vient du compartiment `brand` (donnée du client, NON FIABLE) : PNG, JPEG ou WebP seulement, pixels bornés ; un SVG ou
// un fichier illisible est écarté (le visuel est livré sans logo, avec le signalement `LOGO_UNREADABLE`), jamais décodé.
import {
  inspectImage,
  renderVisual,
  type Layer,
  type LayoutId,
  type ProductPlacement,
  type RenderResult,
  type VisualFormat,
} from '@pubeka/media';
import type { GenerationStorage } from '../generations/ports';

export interface StoredRenderInput {
  scene: Uint8Array;
  cutoutPath: string | null;
  placement: ProductPlacement | null;
  layoutId: LayoutId;
  format: VisualFormat;
  layers: readonly Layer[];
  brand: { primary_hex: string; accent_hex: string | null };
}

export interface StoredRender {
  result: RenderResult;
  /** Calques réellement posés (le logo illisible en est retiré). */
  layers: Layer[];
  flags: string[];
}

export async function renderStored(
  storage: Pick<GenerationStorage, 'readVisual' | 'readBrand'>,
  input: StoredRenderInput,
): Promise<StoredRender> {
  let cutout: Uint8Array | null = null;
  if (input.cutoutPath !== null) {
    cutout = await storage.readVisual(input.cutoutPath);
    // Un détourage annoncé et absent n'est jamais remplacé par la photo brute : le rendu échoue.
    if (cutout === null) throw new Error('détourage absent du stockage');
  }
  const layers: Layer[] = [];
  const flags: string[] = [];
  let logo: Uint8Array | undefined;
  for (const layer of input.layers) {
    if (layer.role !== 'logo') {
      layers.push(layer);
      continue;
    }
    const bytes = await storage.readBrand(layer.path);
    if (bytes !== null && (await inspectImage(bytes)) !== null) {
      logo = bytes;
      layers.push(layer);
    } else {
      flags.push('LOGO_UNREADABLE');
    }
  }
  const result = await renderVisual({
    scene: input.scene,
    cutout,
    placement: input.placement,
    layoutId: input.layoutId,
    format: input.format,
    layers,
    brand: {
      primaryHex: input.brand.primary_hex,
      ...(input.brand.accent_hex === null ? {} : { accentHex: input.brand.accent_hex }),
      ...(logo === undefined ? {} : { logo }),
    },
  });
  return { result, layers, flags };
}
