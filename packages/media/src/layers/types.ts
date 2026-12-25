// Types du rendu des calques (S22, LLD §6.15). Contrat partagé avec core/visuals et l'agent Designer :
// ne pas changer un nom sans prévenir. Les zones viennent du code (layouts.ts), jamais de l'IA.

export const FORMATS = ['4:5', '9:16', '1:1', '1.91:1'] as const;
export type VisualFormat = (typeof FORMATS)[number];

/** Les 8 mises en page de la bibliothèque v1 (docs/agents/03 §7.3), sans suffixe de version. */
export const LAYOUT_IDS = [
  'hero_bottom_band',
  'hero_top_title',
  'split_left_product',
  'centered_badge_price',
  'promo_burst',
  'lifestyle_full_bleed',
  'minimal_frame',
  'before_after',
] as const;
export type LayoutId = (typeof LAYOUT_IDS)[number];

export const TEXT_ROLES = ['headline', 'price', 'cta', 'contact', 'promo'] as const;
export type TextRole = (typeof TEXT_ROLES)[number];

/** `color` : #RRGGBB demandé par le client ; le code le garde seulement s'il reste lisible (4,5:1). */
export interface TextLayer {
  role: TextRole;
  text: string;
  color?: string;
}
/** `path` : chemin de stockage, `core` lit les octets et les passe dans `RenderBrand.logo`. */
export interface LogoLayer {
  role: 'logo';
  path: string;
}
export type Layer = TextLayer | LogoLayer;

/** Fractions 0..1. `x`, `y` : centre du produit dans la scène livrée (sert au recadrage des autres formats) ;
 * `scale` : part de la zone du produit qu'il occupe (1 = toute la zone, 0,4 au minimum). */
export interface ProductPlacement {
  x: number;
  y: number;
  scale: number;
  shadow: 'none' | 'soft' | 'soft_long';
}

/** Seules couleurs de marque du rendu : celles du kit du client. */
export interface RenderBrand {
  primaryHex: string;
  accentHex?: string;
  logo?: Uint8Array;
}

export interface RenderInput {
  scene: Uint8Array;
  cutout: Uint8Array | null;
  placement: ProductPlacement | null;
  layoutId: LayoutId;
  format: VisualFormat;
  layers: Layer[];
  brand: RenderBrand;
}

export interface LayerOverflow {
  role: TextRole;
  reason: 'too_long' | 'missing_glyph';
  minFontPx: number;
  chars?: string[];
}

export interface RenderResult {
  png: Uint8Array;
  overflow: LayerOverflow[];
  width: number;
  height: number;
}

/** Zones de sécurité des Stories : rien (texte, logo, bande) dans les 14 % du haut ni les 20 % du bas. */
export const STORIES_SAFE = { top: 0.14, bottom: 0.2 } as const;

/** Rectangle en fractions de l'image : [x0, y0, x1, y1]. */
export type Box = readonly [x0: number, y0: number, x1: number, y1: number];

/** Couleur de fond d'un calque : kit du client (`brand`, `accent`) ou jeton du design system (`dark` Obsidienne, `light` Craie). */
export type Tone = 'brand' | 'accent' | 'dark' | 'light';

export interface TextZone {
  box: Box;
  /** En pixels de l'image finale : taille de référence (1080 px de large) × w/1080, jamais sous 36 px de référence. */
  minFontPx: number;
  maxFontPx: number;
  maxLines: number;
  align: 'left' | 'center' | 'right';
  weight: 600 | 800;
  /** Couleur derrière le texte, pour choisir un texte lisible. */
  surface: Tone;
  /** Forme posée sous le texte ; `none` : le texte repose sur une bande. */
  plate: 'none' | 'pill' | 'burst';
}

export interface Band {
  box: Box;
  tone: Tone;
  opacity: number;
  /** Rayon des coins, en fraction de la largeur de l'image. */
  radius: number;
}

export interface LayoutSpec {
  id: LayoutId;
  format: VisualFormat;
  width: number;
  height: number;
  product: Box;
  /** Seconde photo de `before_after` ; S22 n'en a qu'une, elle n'est jamais posée. */
  productAfter: Box | null;
  logo: Box;
  zones: Record<TextRole, TextZone>;
  bands: Band[];
  /** Zone que la scène doit laisser vide, et sa description pour le prompt de la scène. */
  emptyZone: Box;
  emptyZoneLabel: string;
}
