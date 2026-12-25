// Rendu d'un visuel (S22, LLD §6.15) : scène recadrée par le code, produit détouré posé, plaques de contraste, puis
// texte et logo. Le texte est TOUJOURS posé ici, jamais par l'IA. Chaque calque est composé à part : modifier un
// texte ne change aucun pixel hors de sa zone (TR-MED-03).
// Docs : sharp https://sharp.pixelplumbing.com/api-composite · satori https://github.com/vercel/satori
import sharp, { type OverlayOptions } from 'sharp';
import { layoutSpec } from './layouts';
import { MAX_IMAGE_PIXELS, poseProduct, type PxRect } from './product';
import { fitText } from './text-fit';
import {
  FORMATS,
  LAYOUT_IDS,
  TEXT_ROLES,
  type Box,
  type LayerOverflow,
  type RenderBrand,
  type RenderInput,
  type RenderResult,
  type TextLayer,
  type TextRole,
  type TextZone,
  type Tone,
} from './types';

const MAX_LOGO_PIXELS = 4_000_000;
const MAX_TEXT_CHARS = 500;
const HEX = /^#[0-9a-fA-F]{6}$/;
/** Jetons du design system (docs/design/DESIGN-SYSTEM.md) : Obsidienne et Craie. */
const DARK = '#0A0A0A';
const LIGHT = '#F4F4EF';
const MIN_CONTRAST = 4.5;

export function toneColor(tone: Tone, brand: RenderBrand): string {
  if (tone === 'brand') return brand.primaryHex;
  if (tone === 'accent') return brand.accentHex ?? brand.primaryHex;
  return tone === 'dark' ? DARK : LIGHT;
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

/** Couleur demandée si elle reste lisible (4,5:1), sinon Craie ou Obsidienne, la plus lisible. */
export function pickTextColor(surface: string, wanted?: string): string {
  if (wanted && HEX.test(wanted) && contrastRatio(wanted, surface) >= MIN_CONTRAST) return wanted;
  return contrastRatio(LIGHT, surface) >= contrastRatio(DARK, surface) ? LIGHT : DARK;
}

function validate(input: RenderInput): void {
  if (!LAYOUT_IDS.includes(input.layoutId)) throw new RangeError('mise en page inconnue');
  if (!FORMATS.includes(input.format)) throw new RangeError('format inconnu');
  for (const hex of [input.brand.primaryHex, input.brand.accentHex]) {
    if (hex !== undefined && !HEX.test(hex)) throw new RangeError('couleur de marque invalide');
  }
  for (const layer of input.layers) {
    if (layer.role === 'logo') continue;
    if (layer.text.trim() === '' || layer.text.length > MAX_TEXT_CHARS) {
      throw new RangeError(`texte du calque ${layer.role} vide ou trop long`);
    }
  }
}

const pxBox = (box: Box, w: number, h: number): PxRect => ({
  x0: Math.round(box[0] * w),
  y0: Math.round(box[1] * h),
  x1: Math.round(box[2] * w),
  y1: Math.round(box[3] * h),
});

/** Scène recadrée (cover) sur le format, la fenêtre centrée sur le produit, sans jamais déformer. */
async function coverScene(
  scene: Uint8Array,
  width: number,
  height: number,
  centre: { x: number; y: number },
): Promise<Buffer> {
  const source = sharp(scene, { limitInputPixels: MAX_IMAGE_PIXELS });
  const meta = await source.metadata();
  if (!meta.width || !meta.height) throw new RangeError('scène illisible');
  const factor = Math.max(width / meta.width, height / meta.height);
  const w = Math.max(width, Math.round(meta.width * factor));
  const h = Math.max(height, Math.round(meta.height * factor));
  const left = Math.min(w - width, Math.max(0, Math.round(centre.x * w - width / 2)));
  const top = Math.min(h - height, Math.max(0, Math.round(centre.y * h - height / 2)));
  return source
    .resize(w, h, { fit: 'fill', kernel: 'lanczos3' })
    .extract({ left, top, width, height })
    .removeAlpha()
    .raw()
    .toBuffer();
}

function rect(box: PxRect, fill: string, opacity: number, radius: number): string {
  return `<rect x="${String(box.x0)}" y="${String(box.y0)}" width="${String(box.x1 - box.x0)}" height="${String(box.y1 - box.y0)}" rx="${String(radius)}" fill="${fill}" fill-opacity="${String(opacity)}"/>`;
}

function burst(box: PxRect, fill: string): string {
  const cx = (box.x0 + box.x1) / 2;
  const cy = (box.y0 + box.y1) / 2;
  const outer = Math.min(box.x1 - box.x0, box.y1 - box.y0) / 2;
  const points: string[] = [];
  for (let i = 0; i < 32; i += 1) {
    const radius = i % 2 === 0 ? outer : outer * 0.86;
    const angle = (Math.PI * 2 * i) / 32;
    points.push(
      `${(cx + radius * Math.sin(angle)).toFixed(1)},${(cy - radius * Math.cos(angle)).toFixed(1)}`,
    );
  }
  return `<polygon points="${points.join(' ')}" fill="${fill}"/>`;
}

function overlay(width: number, height: number, shapes: string[]): Buffer {
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}">${shapes.join('')}</svg>`,
  );
}

/** Zone où tracer le texte : celle de la mise en page, moins le retrait de sa plaque. */
function textArea(zone: TextZone, box: PxRect): PxRect {
  const w = box.x1 - box.x0;
  const h = box.y1 - box.y0;
  if (zone.plate === 'pill') {
    const pad = Math.round(h * 0.3);
    return { x0: box.x0 + pad, y0: box.y0, x1: box.x1 - pad, y1: box.y1 };
  }
  if (zone.plate === 'burst') {
    const padX = Math.round(w * 0.15);
    const padY = Math.round(h * 0.15);
    return { x0: box.x0 + padX, y0: box.y0 + padY, x1: box.x1 - padX, y1: box.y1 - padY };
  }
  return box;
}

async function logoImage(
  bytes: Uint8Array,
  box: PxRect,
): Promise<{ input: Buffer; left: number; top: number }> {
  const inset = Math.round((box.y1 - box.y0) * 0.12);
  const w = box.x1 - box.x0 - 2 * inset;
  const h = box.y1 - box.y0 - 2 * inset;
  const input = await sharp(bytes, { limitInputPixels: MAX_LOGO_PIXELS })
    .resize(w, h, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .ensureAlpha()
    .png()
    .toBuffer();
  return { input, left: box.x0 + inset, top: box.y0 + inset };
}

export async function renderVisual(input: RenderInput): Promise<RenderResult> {
  validate(input);
  const spec = layoutSpec(input.layoutId, input.format);
  const { width, height, zones } = spec;
  const brand = input.brand;
  const centre = { x: input.placement?.x ?? 0.5, y: input.placement?.y ?? 0.5 };
  const base = await coverScene(input.scene, width, height, centre);

  const composites: OverlayOptions[] = [];
  composites.push({
    input: overlay(
      width,
      height,
      spec.bands.map((band) =>
        rect(
          pxBox(band.box, width, height),
          toneColor(band.tone, brand),
          band.opacity,
          Math.round(band.radius * width),
        ),
      ),
    ),
    left: 0,
    top: 0,
  });
  if (input.cutout) {
    for (const placed of await poseProduct(
      input.cutout,
      pxBox(spec.product, width, height),
      input.placement,
      { width, height },
    )) {
      composites.push({
        input: placed.input,
        raw: placed.raw,
        left: placed.left,
        top: placed.top,
      });
    }
  }

  const texts = new Map<TextRole, TextLayer>();
  for (const layer of input.layers) {
    if (layer.role !== 'logo' && !texts.has(layer.role)) texts.set(layer.role, layer);
  }
  const hasLogo = input.layers.some((layer) => layer.role === 'logo') && input.brand.logo;
  const plates: string[] = [];
  if (hasLogo) {
    const box = pxBox(spec.logo, width, height);
    plates.push(rect(box, LIGHT, 1, Math.round((box.y1 - box.y0) * 0.2)));
  }
  for (const role of TEXT_ROLES) {
    const zone = zones[role];
    if (!texts.has(role) || zone.plate === 'none') continue;
    const box = pxBox(zone.box, width, height);
    const fill = toneColor(zone.surface, brand);
    plates.push(
      zone.plate === 'burst'
        ? burst(box, fill)
        : rect(box, fill, 1, Math.round((box.y1 - box.y0) / 2)),
    );
  }
  if (plates.length > 0)
    composites.push({ input: overlay(width, height, plates), left: 0, top: 0 });

  if (hasLogo && input.brand.logo) {
    const logo = await logoImage(input.brand.logo, pxBox(spec.logo, width, height));
    composites.push(logo);
  }

  const overflow: LayerOverflow[] = [];
  // Les textes s'ajustent en parallèle ; l'ordre des calques et des signalements reste celui de TEXT_ROLES.
  const fitted = await Promise.all(
    TEXT_ROLES.map(async (role) => {
      const layer = texts.get(role);
      if (!layer) return null;
      const zone = zones[role];
      const area = textArea(zone, pxBox(zone.box, width, height));
      const color = pickTextColor(toneColor(zone.surface, brand), layer.color);
      const fit = await fitText({
        text: layer.text,
        width: area.x1 - area.x0,
        height: area.y1 - area.y0,
        minPx: zone.minFontPx,
        maxPx: zone.maxFontPx,
        maxLines: zone.maxLines,
        align: zone.align,
        weight: zone.weight,
        color,
      });
      return { role, zone, area, fit };
    }),
  );
  for (const item of fitted) {
    if (!item) continue;
    const { role, zone, area, fit } = item;
    if (fit.tooLong) overflow.push({ role, reason: 'too_long', minFontPx: zone.minFontPx });
    if (fit.missing.length > 0) {
      overflow.push({
        role,
        reason: 'missing_glyph',
        minFontPx: zone.minFontPx,
        chars: fit.missing,
      });
    }
    composites.push({ input: Buffer.from(fit.svg), left: area.x0, top: area.y0 });
  }

  const png = await sharp(base, { raw: { width, height, channels: 3 } })
    .composite(composites)
    .png({ compressionLevel: 6 })
    .toBuffer();
  return { png, overflow, width, height };
}
