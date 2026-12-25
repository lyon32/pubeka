// Bibliothèque fermée de mises en page : 8 identifiants × 4 formats = 32 entrées (S22, décision 2).
// Les zones viennent du code, jamais de l'IA. Chaque entrée est calculée en pixels sur une « fenêtre » puis
// convertie en fractions de l'image. Pour les Stories (9:16), la fenêtre est la zone de sécurité elle-même
// (y de 14 % à 80 %) : rien ne peut en sortir, bande et logo compris.
import {
  FORMATS,
  LAYOUT_IDS,
  STORIES_SAFE,
  TEXT_ROLES,
  type Band,
  type Box,
  type LayoutId,
  type LayoutSpec,
  type TextRole,
  type TextZone,
  type Tone,
  type VisualFormat,
} from './types';

export const FORMAT_SIZES: Record<VisualFormat, { width: number; height: number }> = {
  '4:5': { width: 1080, height: 1350 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
  '1.91:1': { width: 1200, height: 628 },
};

/** Interligne commun au rendu (Satori) et au calcul des hauteurs de zone. */
export const LINE_HEIGHT = 1.15;

/** Plancher absolu d'une police, en pixels pour 1080 de large (EC-CRED-13). */
export const ABSOLUTE_MIN_FONT_PX = 36;

/**
 * Tailles pour 1080 px de large, mises à l'échelle par w/1080. 🔶 Valeurs minimales provisoires (Q3 du plan) :
 * une seule table à changer si la personne en décide autrement.
 */
const ROLE_METRICS: Record<TextRole, { min: number; max: number; weight: 600 | 800 }> = {
  headline: { min: 56, max: 76, weight: 800 },
  price: { min: 64, max: 88, weight: 800 },
  cta: { min: 40, max: 48, weight: 800 },
  contact: { min: 36, max: 42, weight: 600 },
  promo: { min: 44, max: 56, weight: 800 },
};

type PxBox = [number, number, number, number];
type Align = 'left' | 'center' | 'right';
type Plate = 'none' | 'pill' | 'burst';

interface PxZone {
  box: PxBox;
  lines: number;
  align: Align;
  surface: Tone;
  plate: Plate;
}
interface PxBand {
  box: PxBox;
  tone: Tone;
  opacity: number;
  radius: number;
}
interface Draft {
  zones: Partial<Record<TextRole, PxZone>>;
  bands: PxBand[];
  product: PxBox;
  productAfter: PxBox | null;
  logo: PxBox;
  empty: PxBox;
}

interface Frame {
  /** Image entière. */
  width: number;
  height: number;
  /** Fenêtre utile : toute l'image, sauf Stories (zone de sécurité). */
  windowHeight: number;
  offsetY: number;
  k: number;
  margin: number;
  gap: number;
  landscape: boolean;
  square: boolean;
}

function frameOf(format: VisualFormat): Frame {
  const { width, height } = FORMAT_SIZES[format];
  const k = width / 1080;
  const stories = format === '9:16';
  const landscape = format === '1.91:1';
  return {
    width,
    height,
    windowHeight: stories
      ? Math.round(height * (1 - STORIES_SAFE.top - STORIES_SAFE.bottom))
      : height,
    offsetY: stories ? Math.round(height * STORIES_SAFE.top) : 0,
    k,
    margin: Math.round((landscape ? 36 : 60) * k),
    gap: Math.round((landscape ? 10 : 16) * k),
    landscape,
    square: format === '1:1',
  };
}

const px = (value: number, f: Frame): number => Math.round(value * f.k);

function emptyDraft(): Draft {
  return {
    zones: {},
    bands: [],
    product: [0, 0, 0, 0],
    productAfter: null,
    logo: [0, 0, 0, 0],
    empty: [0, 0, 0, 0],
  };
}

function maxFont(role: TextRole, f: Frame): number {
  return Math.round(ROLE_METRICS[role].max * f.k);
}

function heightOf(role: TextRole, f: Frame, lines: number, plate: Plate): number {
  const text = Math.ceil(lines * maxFont(role, f) * LINE_HEIGHT);
  return plate === 'none' ? text + px(6, f) : text + Math.round(0.4 * maxFont(role, f));
}

interface ZoneOptions {
  surface: Tone;
  lines?: number;
  align?: Align;
  plate?: Plate;
}

function defaultPlate(role: TextRole): Plate {
  return role === 'price' || role === 'cta' || role === 'promo' ? 'pill' : 'none';
}

/** Pose une zone à (x, y) sur la largeur w ; rend sa hauteur. */
function put(
  d: Draft,
  f: Frame,
  role: TextRole,
  x: number,
  y: number,
  w: number,
  o: ZoneOptions,
): number {
  const lines = o.lines ?? (role === 'headline' ? 2 : 1);
  const plate = o.plate ?? defaultPlate(role);
  const h = heightOf(role, f, lines, plate);
  d.zones[role] = {
    box: [x, y, x + w, y + h],
    lines,
    align: o.align ?? 'left',
    surface: o.surface,
    plate,
  };
  return h;
}

interface RowItem {
  role: TextRole;
  share: number;
  o: ZoneOptions;
}

/** Zones côte à côte, centrées verticalement dans la rangée ; rend la hauteur de la rangée. */
function row(d: Draft, f: Frame, x: number, y: number, w: number, items: RowItem[]): number {
  const total = items.reduce((sum, item) => sum + item.share, 0);
  const usable = w - f.gap * (items.length - 1);
  const heights = items.map((item) =>
    heightOf(item.role, f, item.o.lines ?? 1, item.o.plate ?? defaultPlate(item.role)),
  );
  const rowHeight = Math.max(...heights);
  let cursor = x;
  items.forEach((item, index) => {
    const width = Math.round((usable * item.share) / total);
    const h = heights[index] ?? rowHeight;
    put(d, f, item.role, cursor, y + Math.round((rowHeight - h) / 2), width, item.o);
    cursor += width + f.gap;
  });
  return rowHeight;
}

interface Palette {
  surface: Tone;
  price: Tone;
  cta: Tone;
  promo: Tone;
}
const ON_DARK: Palette = { surface: 'dark', price: 'accent', cta: 'brand', promo: 'accent' };
const ON_LIGHT: Palette = { surface: 'light', price: 'brand', cta: 'dark', promo: 'accent' };
const ON_BRAND: Palette = { surface: 'brand', price: 'light', cta: 'dark', promo: 'light' };

interface ContentOptions {
  headlineLines?: number;
  ctaLines?: number;
  align?: Align;
  /** Prix et contact sur une même rangée (bandeau large) ou l'un sous l'autre (colonne). */
  inRow: boolean;
}

/** Empile titre, prix, contact et bouton à partir de y ; rend le y de fin. */
function content(
  d: Draft,
  f: Frame,
  x: number,
  y: number,
  w: number,
  pal: Palette,
  o: ContentOptions,
): number {
  const align = o.align ?? 'left';
  let cursor = y;
  cursor +=
    put(d, f, 'headline', x, cursor, w, {
      surface: pal.surface,
      lines: o.headlineLines ?? 2,
      align,
    }) + f.gap;
  if (o.inRow) {
    cursor +=
      row(d, f, x, cursor, w, [
        { role: 'price', share: 0.56, o: { surface: pal.price, align: 'center' } },
        { role: 'contact', share: 0.44, o: { surface: pal.surface, align: 'right' } },
      ]) + f.gap;
    cursor += put(d, f, 'cta', x, cursor, w, {
      surface: pal.cta,
      lines: o.ctaLines ?? 1,
      align: 'center',
    });
  } else {
    cursor += put(d, f, 'price', x, cursor, w, { surface: pal.price, align: 'center' }) + f.gap;
    cursor +=
      put(d, f, 'cta', x, cursor, w, {
        surface: pal.cta,
        lines: o.ctaLines ?? 1,
        align: 'center',
      }) + f.gap;
    cursor += put(d, f, 'contact', x, cursor, w, { surface: pal.surface, align });
  }
  return cursor;
}

/** Hauteur d'un bloc de contenu, mesurée sur un brouillon jetable. */
function measure(run: (d: Draft, y: number) => number): number {
  return run(emptyDraft(), 0);
}

function logoBox(f: Frame, x: number, y: number): PxBox {
  return [x, y, x + px(220, f), y + px(96, f)];
}

/** Pastille de promotion posée sur la scène, en haut à droite. */
function promoCorner(d: Draft, f: Frame, tone: Tone, burst: boolean): void {
  if (burst) {
    const side = px(380, f);
    const x = f.width - f.margin - side + Math.round(f.margin / 2);
    const y = f.margin;
    d.zones.promo = {
      box: [x, y, x + side, y + side],
      lines: 2,
      align: 'center',
      surface: tone,
      plate: 'burst',
    };
    return;
  }
  put(d, f, 'promo', f.width - f.margin - px(320, f), f.margin, px(320, f), {
    surface: tone,
    align: 'center',
  });
}

interface BandVariant {
  pal: Palette;
  band: { tone: Tone; opacity: number; card: boolean };
  frame?: boolean;
  burst?: boolean;
  /** Part de la largeur que prend la zone du produit. */
  productWide: boolean;
  /** `before_after` : deux emplacements pour le produit. */
  two?: boolean;
}

/** Bandeau en bas (portrait, carré) ou colonne à droite (paysage) : hero_bottom_band et variantes. */
function bandLayout(f: Frame, v: BandVariant): Draft {
  if (f.landscape) return columnLayout(f, 'right', v);
  const d = emptyDraft();
  const inset = v.band.card ? f.margin : 0;
  const pad = v.band.card ? px(36, f) : f.margin;
  const padY = px(28, f);
  const x = inset + pad;
  const w = f.width - 2 * (inset + pad);
  const contentHeight = measure((tmp, y) => content(tmp, f, x, y, w, v.pal, { inRow: true }));
  const bandHeight = contentHeight + 2 * padY;
  const bandBottom = f.windowHeight - inset;
  const bandTop = bandBottom - bandHeight;
  content(d, f, x, bandTop + padY, w, v.pal, { inRow: true });
  d.bands.push({
    box: [inset, bandTop, f.width - inset, bandBottom],
    tone: v.band.tone,
    opacity: v.band.opacity,
    radius: v.band.card ? 0.04 : 0,
  });
  if (v.frame) {
    addFrame(d, f, v.band.tone, { right: f.width, bottom: bandTop, closed: false });
  }
  d.logo = logoBox(f, f.margin, f.margin);
  promoCorner(d, f, v.pal.promo, v.burst === true);
  const top = f.square && v.two ? f.margin + px(40, f) : d.logo[3] + f.gap;
  let x0 = v.productWide ? px(120, f) : Math.round(f.width * 0.42);
  let x1 = f.width - (v.productWide ? px(120, f) : f.margin);
  let y0 = top;
  if (f.square) {
    // Carré : produit entre le logo (à gauche) et la pastille (à droite), sans les recouvrir.
    x0 = Math.max(x0, d.logo[2] + f.gap);
    x1 = Math.min(x1, f.width - f.margin - px(320, f) - f.gap);
    y0 = f.margin;
  }
  const burstBox = d.zones.promo?.box;
  if (v.burst === true && burstBox) {
    // Léger chevauchement voulu : au plus 3 % de la largeur de la zone du produit (borne de 5 % testée).
    x1 = Math.min(x1, burstBox[0] + Math.round(0.03 * (x1 - x0)));
  }
  d.product = [x0, y0, x1, bandTop - f.gap];
  if (v.two) {
    const half = Math.round(f.width / 2);
    d.product = [f.margin, top + px(60, f), half - f.gap, bandTop - f.gap];
    d.productAfter = [half + f.gap, top + px(60, f), f.width - f.margin, bandTop - f.gap];
  }
  d.empty = d.bands[0]?.box ?? [0, bandTop, f.width, bandBottom];
  return d;
}

/** Filets fins de la mise en page minimale : trois côtés jusqu'au bandeau, quatre autour de la scène en paysage. */
function addFrame(
  d: Draft,
  f: Frame,
  tone: Tone,
  area: { right: number; bottom: number; closed: boolean },
): void {
  const edge = px(14, f);
  const line = px(8, f);
  const right = area.right - edge;
  d.bands.push(
    { box: [edge, edge, right, edge + line], tone, opacity: 1, radius: 0 },
    { box: [edge, edge, edge + line, area.bottom], tone, opacity: 1, radius: 0 },
    { box: [right - line, edge, right, area.bottom], tone, opacity: 1, radius: 0 },
  );
  if (area.closed) {
    d.bands.push({
      box: [edge, area.bottom - edge - line, right, area.bottom - edge],
      tone,
      opacity: 1,
      radius: 0,
    });
  }
}

/** Colonne de texte à droite ou à gauche, produit de l'autre côté (paysage, split_left_product). */
function columnLayout(
  f: Frame,
  side: 'left' | 'right',
  v: Pick<BandVariant, 'pal' | 'band' | 'burst' | 'two' | 'frame'> & { align?: Align },
): Draft {
  const d = emptyDraft();
  const portrait = !f.landscape;
  const colWidth = Math.round(f.width * (portrait ? 0.54 : 0.5));
  const colX = side === 'right' ? f.width - colWidth : 0;
  const pad = px(portrait ? 36 : 40, f);
  const x = colX + pad;
  const w = colWidth - 2 * pad;
  const opts: ContentOptions = {
    inRow: false,
    headlineLines: portrait ? 3 : 2,
    ctaLines: 2,
    align: v.align ?? 'left',
  };
  const contentHeight = measure((tmp, y) => content(tmp, f, x, y, w, v.pal, opts));
  const start = Math.max(px(24, f), Math.round((f.windowHeight - contentHeight) / 2));
  content(d, f, x, start, w, v.pal, opts);
  d.bands.push({
    box: [colX, 0, colX + colWidth, f.windowHeight],
    tone: v.band.tone,
    opacity: v.band.opacity,
    radius: 0,
  });
  const free = side === 'right' ? 0 : colWidth;
  const m = portrait ? f.margin : Math.round(f.margin * 0.9);
  const left = free + m;
  const right = free + (f.width - colWidth) - m;
  d.logo = [left, m, left + px(portrait ? 220 : 170, f), m + px(portrait ? 96 : 70, f)];
  const promoW = px(portrait ? 320 : v.burst === true ? 250 : 300, f);
  const promoH = v.burst === true ? promoW : heightOf('promo', f, 1, 'pill');
  const promoX = left;
  const promoY = f.windowHeight - m - promoH;
  if (v.burst === true) {
    d.zones.promo = {
      box: [promoX, promoY, promoX + promoW, promoY + promoH],
      lines: 2,
      align: 'center',
      surface: v.pal.promo,
      plate: 'burst',
    };
  } else {
    put(d, f, 'promo', promoX, promoY, promoW, { surface: v.pal.promo, align: 'center' });
  }
  const top = d.logo[3] + f.gap;
  // Pastille en étoile : le produit prend le reste de la largeur plutôt que de passer dessous.
  d.product =
    v.burst === true
      ? [promoX + promoW + f.gap, m, right, f.windowHeight - m]
      : [left, top, right, promoY - f.gap];
  if (v.two) {
    const mid = Math.round((left + right) / 2);
    d.product = [left, top, mid - f.gap, promoY - f.gap];
    d.productAfter = [mid + f.gap, top, right, promoY - f.gap];
  }
  if (v.frame) {
    addFrame(d, f, v.band.tone, { right: colX, bottom: f.windowHeight, closed: true });
  }
  d.empty = d.bands[0]?.box ?? [colX, 0, colX + colWidth, f.windowHeight];
  return d;
}

/** Bandeau de couleur en haut avec le titre, produit au milieu, rangée de prix et bouton en bas. */
function topTitle(f: Frame): Draft {
  if (f.landscape) {
    return columnLayout(f, 'left', {
      pal: ON_BRAND,
      band: { tone: 'brand', opacity: 1, card: false },
    });
  }
  const d = emptyDraft();
  const padY = px(32, f);
  const x = f.margin;
  const w = f.width - 2 * f.margin;
  const headlineH = put(d, f, 'headline', x, padY, w, { surface: 'brand', lines: 2 });
  const topBand = padY * 2 + headlineH;
  d.bands.push({ box: [0, 0, f.width, topBand], tone: 'brand', opacity: 1, radius: 0 });
  const bottomHeight = measure((tmp, y) => {
    let c = y;
    c +=
      row(tmp, f, x, c, w, [
        { role: 'price', share: 0.56, o: { surface: 'accent', align: 'center' } },
        { role: 'contact', share: 0.44, o: { surface: 'dark', align: 'right' } },
      ]) + f.gap;
    return c + put(tmp, f, 'cta', x, c, w, { surface: 'brand', align: 'center' });
  });
  const padBottom = px(28, f);
  const bottomTop = f.windowHeight - bottomHeight - 2 * padBottom;
  let c = bottomTop + padBottom;
  c +=
    row(d, f, x, c, w, [
      { role: 'price', share: 0.56, o: { surface: 'accent', align: 'center' } },
      { role: 'contact', share: 0.44, o: { surface: 'dark', align: 'right' } },
    ]) + f.gap;
  put(d, f, 'cta', x, c, w, { surface: 'light', align: 'center' });
  d.bands.push({
    box: [0, bottomTop, f.width, f.windowHeight],
    tone: 'dark',
    opacity: 0.7,
    radius: 0,
  });
  d.logo = logoBox(f, f.margin, topBand + f.gap);
  const promoW = px(320, f);
  put(d, f, 'promo', f.width - f.margin - promoW, topBand + f.gap, promoW, {
    surface: 'accent',
    align: 'center',
  });
  const top = d.logo[3] + f.gap;
  d.product = [px(120, f), top, f.width - px(120, f), bottomTop - f.gap];
  d.empty = [0, 0, f.width, topBand];
  return d;
}

/** Titre en bandeau translucide, produit au centre, grand prix qui chevauche son bas, bouton, contact. */
function badgePrice(f: Frame): Draft {
  if (f.landscape) {
    return columnLayout(f, 'right', {
      pal: ON_DARK,
      band: { tone: 'dark', opacity: 0.78, card: false },
      align: 'center',
    });
  }
  const d = emptyDraft();
  const x = f.margin;
  const w = f.width - 2 * f.margin;
  const padY = px(28, f);
  const headlineH = put(d, f, 'headline', x, padY, w, {
    surface: 'dark',
    lines: 2,
    align: 'center',
  });
  const topBand = padY * 2 + headlineH;
  d.bands.push({ box: [0, 0, f.width, topBand], tone: 'dark', opacity: 0.78, radius: 0 });
  const bottomContent = measure((tmp, y) => {
    let c = y;
    c += put(tmp, f, 'price', x, c, w, { surface: 'accent', align: 'center' }) + f.gap;
    c += put(tmp, f, 'cta', x, c, w, { surface: 'brand', align: 'center' }) + f.gap;
    return c + put(tmp, f, 'contact', x, c, w, { surface: 'dark', align: 'center' });
  });
  const bottomTop = f.windowHeight - bottomContent - 2 * padY;
  let c = bottomTop + padY;
  const priceW = Math.round(w * 0.74);
  c +=
    put(d, f, 'price', x + Math.round((w - priceW) / 2), c, priceW, {
      surface: 'accent',
      align: 'center',
    }) + f.gap;
  c += put(d, f, 'cta', x, c, w, { surface: 'brand', align: 'center' }) + f.gap;
  put(d, f, 'contact', x, c, w, { surface: 'dark', align: 'center' });
  d.bands.push({
    box: [0, bottomTop, f.width, f.windowHeight],
    tone: 'dark',
    opacity: 0.78,
    radius: 0,
  });
  d.logo = logoBox(f, f.margin, topBand + f.gap);
  const promoW = px(300, f);
  put(d, f, 'promo', f.width - f.margin - promoW, topBand + f.gap, promoW, {
    surface: 'accent',
    align: 'center',
  });
  const top = d.logo[3] + f.gap;
  d.product = [px(170, f), top, f.width - px(170, f), bottomTop - f.gap];
  d.empty = [0, 0, f.width, topBand];
  return d;
}

const VARIANTS: Record<LayoutId, (f: Frame) => Draft> = {
  hero_bottom_band: (f) =>
    bandLayout(f, {
      pal: ON_DARK,
      band: { tone: 'dark', opacity: 0.86, card: false },
      productWide: true,
    }),
  hero_top_title: topTitle,
  split_left_product: (f) =>
    columnLayout(f, 'right', {
      pal: ON_BRAND,
      band: { tone: 'brand', opacity: 1, card: false },
    }),
  centered_badge_price: badgePrice,
  promo_burst: (f) =>
    bandLayout(f, {
      pal: ON_DARK,
      band: { tone: 'dark', opacity: 0.86, card: false },
      burst: true,
      productWide: true,
    }),
  lifestyle_full_bleed: (f) =>
    bandLayout(f, {
      pal: ON_DARK,
      band: { tone: 'dark', opacity: 0.66, card: true },
      productWide: false,
    }),
  minimal_frame: (f) =>
    bandLayout(f, {
      pal: ON_LIGHT,
      band: { tone: 'light', opacity: 1, card: false },
      frame: true,
      productWide: true,
    }),
  before_after: (f) =>
    bandLayout(f, {
      pal: ON_DARK,
      band: { tone: 'dark', opacity: 0.86, card: false },
      productWide: true,
      two: true,
    }),
};

const round5 = (value: number): number => Math.round(value * 100000) / 100000;

function toBox(box: PxBox, f: Frame): Box {
  return [
    round5(box[0] / f.width),
    round5((box[1] + f.offsetY) / f.height),
    round5(box[2] / f.width),
    round5((box[3] + f.offsetY) / f.height),
  ];
}

export function describeEmptyZone(box: Box): string {
  const [x0, y0, x1, y1] = box;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const vertical = cy < 0.4 ? 'top' : cy > 0.6 ? 'bottom' : 'middle';
  const horizontal = cx < 0.4 ? 'left' : cx > 0.6 ? 'right' : 'center';
  if (x1 - x0 >= 0.85)
    return `the ${vertical} ${String(Math.round((y1 - y0) * 100))}% of the frame`;
  if (y1 - y0 >= 0.85)
    return `the ${horizontal} ${String(Math.round((x1 - x0) * 100))}% of the frame`;
  return `the ${vertical} ${horizontal} area of the frame`;
}

function finalize(id: LayoutId, format: VisualFormat, f: Frame, d: Draft): LayoutSpec {
  const zones = {} as Record<TextRole, TextZone>;
  for (const role of TEXT_ROLES) {
    const z = d.zones[role];
    if (!z) throw new Error(`mise en page ${id} ${format} : zone ${role} manquante`);
    const metrics = ROLE_METRICS[role];
    zones[role] = {
      box: toBox(z.box, f),
      minFontPx: Math.ceil(metrics.min * f.k),
      maxFontPx: Math.round(metrics.max * f.k),
      maxLines: z.lines,
      align: z.align,
      weight: metrics.weight,
      surface: z.surface,
      plate: z.plate,
    };
  }
  const bands: Band[] = d.bands.map((b) => ({
    box: toBox(b.box, f),
    tone: b.tone,
    opacity: b.opacity,
    radius: b.radius,
  }));
  const empty = toBox(d.empty, f);
  return {
    id,
    format,
    width: f.width,
    height: f.height,
    product: toBox(d.product, f),
    productAfter: d.productAfter ? toBox(d.productAfter, f) : null,
    logo: toBox(d.logo, f),
    zones,
    bands,
    emptyZone: empty,
    emptyZoneLabel: describeEmptyZone(empty),
  };
}

const cache = new Map<string, LayoutSpec>();

/** Zones, tailles minimales et zone vide d'une mise en page dans un format. */
export function layoutSpec(id: LayoutId, format: VisualFormat): LayoutSpec {
  const key = `${id}|${format}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const builder = VARIANTS[id];
  const f = frameOf(format);
  const spec = finalize(id, format, f, builder(f));
  cache.set(key, spec);
  return spec;
}

/** Les 32 combinaisons, pour les tests et le contrôle des zones. */
export function allLayoutSpecs(): LayoutSpec[] {
  return LAYOUT_IDS.flatMap((id) => FORMATS.map((format) => layoutSpec(id, format)));
}
