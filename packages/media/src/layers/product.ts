// Pose du produit détouré (S22, TR-MED-02) : un seul redimensionnement uniforme, jamais d'étirement, de rotation
// ni de recoloration. L'ombre est un calque séparé, dérivé de l'alpha et flouté, posé SOUS le produit.
// Docs sharp : https://sharp.pixelplumbing.com/api-resize (fit fill, kernel lanczos3),
// /api-constructor (limitInputPixels), /api-operation (extend, blur).
import sharp from 'sharp';
import type { ProductPlacement } from './types';

/** Au-delà, l'image est refusée avant d'être décodée (6000 × 6000). */
export const MAX_IMAGE_PIXELS = 36_000_000;

export const SHADOW_RGB = [10, 10, 10] as const; // Obsidienne, jeton du design system

export interface PxRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Image RGBA brute (sans encodage PNG, plus rapide) à poser par `composite`. */
export interface PlacedImage {
  input: Buffer;
  raw: { width: number; height: number; channels: 4 };
  left: number;
  top: number;
}

/** Taille d'un produit de w × h posé dans une zone : un seul facteur pour les deux côtés. */
export function productSize(
  width: number,
  height: number,
  zone: PxRect,
  scale: number,
): { width: number; height: number } {
  const share = Math.min(1, Math.max(0.4, scale));
  const factor = Math.min((zone.x1 - zone.x0) / width, (zone.y1 - zone.y0) / height) * share;
  return {
    width: Math.max(1, Math.round(width * factor)),
    height: Math.max(1, Math.round(height * factor)),
  };
}

const SHADOWS = {
  soft: { opacity: 0.35, sigma: 0.035, dx: 0, dy: 0.03 },
  soft_long: { opacity: 0.3, sigma: 0.05, dx: 0.1, dy: 0.04 },
} as const;

/** Ombre calculée à demi-taille (un flou est lisse, personne ne verra la différence) puis remise à l'échelle. */
async function shadowOf(
  product: PlacedImage,
  kind: 'soft' | 'soft_long',
): Promise<PlacedImage & { relLeft: number; relTop: number }> {
  const { width, height } = product.raw;
  const preset = SHADOWS[kind];
  const smallW = Math.max(1, Math.round(width / 2));
  const smallH = Math.max(1, Math.round(height / 2));
  const sigma = Math.max(0.5, (preset.sigma * height) / 2);
  const margin = Math.ceil(sigma * 3);
  const blurred = await sharp(product.input, { raw: product.raw })
    .resize(smallW, smallH, { fit: 'fill' })
    // Couleur d'ombre fixe (Obsidienne), opacité dérivée de l'alpha du produit : a × entrée + b sur R, G, B, A.
    .linear([0, 0, 0, preset.opacity], [SHADOW_RGB[0], SHADOW_RGB[1], SHADOW_RGB[2], 0])
    .extend({
      top: margin,
      bottom: margin,
      left: margin,
      right: margin,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .blur(sigma)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const outW = (smallW + 2 * margin) * 2;
  const outH = (smallH + 2 * margin) * 2;
  const input = await sharp(blurred.data, {
    raw: { width: blurred.info.width, height: blurred.info.height, channels: 4 },
  })
    .resize(outW, outH, { fit: 'fill' })
    .raw()
    .toBuffer();
  return {
    input,
    raw: { width: outW, height: outH, channels: 4 },
    left: 0,
    top: 0,
    relLeft: Math.round(preset.dx * width) - margin * 2,
    relTop: Math.round(preset.dy * height) - margin * 2,
  };
}

/** Ombre découpée à l'image : `composite` refuse un calque qui dépasse (un visuel déjà payé ne doit jamais échouer là). */
async function cropToImage(
  shadow: PlacedImage,
  x: number,
  y: number,
  image: { width: number; height: number },
): Promise<PlacedImage | null> {
  const x0 = Math.max(0, x);
  const y0 = Math.max(0, y);
  const x1 = Math.min(image.width, x + shadow.raw.width);
  const y1 = Math.min(image.height, y + shadow.raw.height);
  if (x1 <= x0 || y1 <= y0) return null;
  const width = x1 - x0;
  const height = y1 - y0;
  const input = await sharp(shadow.input, { raw: shadow.raw })
    .extract({ left: x0 - x, top: y0 - y, width, height })
    .raw()
    .toBuffer();
  return { input, raw: { width, height, channels: 4 }, left: x0, top: y0 };
}

/** Ombre puis produit, dans l'ordre où les poser. Rien n'est posé sans détourage. */
export async function poseProduct(
  cutout: Uint8Array,
  zone: PxRect,
  placement: ProductPlacement | null,
  image: { width: number; height: number },
): Promise<PlacedImage[]> {
  const source = sharp(cutout, { limitInputPixels: MAX_IMAGE_PIXELS });
  const meta = await source.metadata();
  if (!meta.width || !meta.height) throw new RangeError('détourage illisible');
  const size = productSize(meta.width, meta.height, zone, placement?.scale ?? 1);
  const resized = await source
    .resize(size.width, size.height, { fit: 'fill', kernel: 'lanczos3' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const product: PlacedImage = {
    input: resized.data,
    raw: { width: resized.info.width, height: resized.info.height, channels: 4 },
    left: 0,
    top: 0,
  };
  const left = Math.round(zone.x0 + (zone.x1 - zone.x0 - size.width) / 2);
  const top = Math.round(zone.y0 + (zone.y1 - zone.y0 - size.height) / 2);
  const layers: PlacedImage[] = [];
  const kind = placement?.shadow ?? 'none';
  if (kind !== 'none') {
    const shadow = await shadowOf(product, kind);
    const cropped = await cropToImage(shadow, left + shadow.relLeft, top + shadow.relTop, image);
    if (cropped !== null) layers.push(cropped);
  }
  layers.push({ ...product, left, top });
  return layers;
}
