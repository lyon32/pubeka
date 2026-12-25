// Aides des tests de rendu : scène unie, faux produit détouré, textes français réalistes.
import sharp from 'sharp';
import type { Layer, RenderBrand, RenderInput } from './types';

export const BRAND: RenderBrand = { primaryHex: '#1B4D3E', accentHex: '#E8A33D' };

export async function solidScene(
  width: number,
  height: number,
  hex = '#7A8F6B',
): Promise<Uint8Array> {
  return sharp({ create: { width, height, channels: 3, background: hex } })
    .png()
    .toBuffer();
}

/** Dégradé de scène plus parlant qu'un aplat, pour la planche. */
export async function gradientScene(width: number, height: number): Promise<Uint8Array> {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3;
      const t = y / height;
      data[i] = Math.round(235 - 120 * t - 25 * (x / width));
      data[i + 1] = Math.round(190 - 90 * t);
      data[i + 2] = Math.round(120 + 40 * t + 30 * (x / width));
    }
  }
  return sharp(data, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

/** Faux produit détouré : rectangle arrondi dégradé, coins transparents, bords du milieu opaques. */
export async function fakeCutout(width = 300, height = 200, radius = 40): Promise<Uint8Array> {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const dx = Math.max(radius - x, 0, x - (width - 1 - radius));
      const dy = Math.max(radius - y, 0, y - (height - 1 - radius));
      data[i] = Math.round(30 + 200 * (x / width));
      data[i + 1] = Math.round(60 + 150 * (y / height));
      data[i + 2] = Math.round(220 - 150 * (x / width));
      data[i + 3] = dx * dx + dy * dy <= radius * radius ? 255 : 0;
    }
  }
  return sharp(data, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
}

export async function fakeLogo(): Promise<Uint8Array> {
  return sharp({ create: { width: 220, height: 96, channels: 4, background: '#1B4D3E' } })
    .png()
    .toBuffer();
}

export const ALL_TEXT_LAYERS: Layer[] = [
  { role: 'headline', text: 'Tes baskets livrées en 24 h à Yaoundé' },
  { role: 'price', text: '25 000 F' },
  { role: 'cta', text: 'Écris-nous sur WhatsApp' },
  { role: 'contact', text: '+237 6 12 34 56 78' },
  { role: 'promo', text: '-30 %' },
];

export async function baseInput(over: Partial<RenderInput> = {}): Promise<RenderInput> {
  return {
    scene: await solidScene(1080, 1350),
    cutout: null,
    placement: null,
    layoutId: 'hero_bottom_band',
    format: '4:5',
    layers: [],
    brand: BRAND,
    ...over,
  };
}

export async function rawRgba(
  png: Uint8Array,
): Promise<{ data: Buffer; width: number; height: number }> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}
