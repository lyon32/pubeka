// Contrôle d'une image NON FIABLE (photo du client, résultat d'un fournisseur) avant tout traitement : type lu dans les
// premiers octets (jamais dans le nom ni dans l'en-tête annoncé), taille en octets et en pixels bornées, décodage réussi.
// Docs sharp : https://sharp.pixelplumbing.com/api-constructor (limitInputPixels) et /api-input (metadata).
import sharp from 'sharp';
import { MAX_IMAGE_PIXELS } from './product';

export type ImageKind = 'png' | 'jpeg' | 'webp';

export interface ImageInfo {
  kind: ImageKind;
  width: number;
  height: number;
  hasAlpha: boolean;
}

/** Type d'après les premiers octets, `null` si ce n'est ni PNG, ni JPEG, ni WebP. */
export function sniffImage(bytes: Uint8Array): ImageKind | null {
  const at = (offset: number, ...values: number[]) =>
    values.every((v, i) => bytes[offset + i] === v);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'jpeg';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'webp';
  return null;
}

/** `null` : type inconnu, trop grosse (pixels) ou illisible. */
export async function inspectImage(bytes: Uint8Array): Promise<ImageInfo | null> {
  const kind = sniffImage(bytes);
  if (kind === null) return null;
  try {
    const meta = await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
    if (!meta.width || !meta.height) return null;
    return { kind, width: meta.width, height: meta.height, hasAlpha: meta.hasAlpha === true };
  } catch {
    return null;
  }
}

/** Part des pixels transparents (alpha ≤ 8/255), mesurée sur une version réduite à 256 px : un « détourage » opaque rend 0. */
export async function transparentShare(bytes: Uint8Array): Promise<number> {
  const { data } = await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS })
    .resize(256, 256, { fit: 'inside' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let clear = 0;
  for (let i = 3; i < data.length; i += 4) if ((data[i] ?? 255) <= 8) clear += 1;
  return clear / (data.length / 4);
}

/** Ré-encode en PNG (métadonnées retirées). */
export async function toPng(bytes: Uint8Array): Promise<Uint8Array> {
  return sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS }).ensureAlpha().png().toBuffer();
}
