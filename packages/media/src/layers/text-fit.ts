// Ajuste un texte à sa zone (S22, EC-CRED-13). On ne se fie pas à la hauteur que Satori annonce : un mot plus large
// que la zone y est coupé alors que la hauteur est bonne (239 px pour 240 pendant l'essai D-3). On trace donc le texte
// sur un canevas plus grand que la zone, et on mesure les tracés réellement dessinés, en largeur ET en hauteur.
// Docs : https://github.com/vercel/satori (options `fonts`, `loadAdditionalAsset`, style `lineClamp`).
import satori from 'satori';
import { LINE_HEIGHT } from './layouts';
import { SORA_FONTS } from './fonts/sora';

export interface FitRequest {
  text: string;
  /** Zone de texte, en pixels. */
  width: number;
  height: number;
  minPx: number;
  maxPx: number;
  maxLines: number;
  align: 'left' | 'center' | 'right';
  weight: 600 | 800;
  /** #RRGGBB. */
  color: string;
}

export interface FitResult {
  fontPx: number;
  /** Le texte à la taille retenue, dans un canevas de la taille de la zone (coupe propre au bord). */
  svg: string;
  /** Même à la plus petite taille, le texte dépasse la zone en largeur ou en hauteur. */
  tooLong: boolean;
  /** Caractères que Sora ne contient pas (Satori les afficherait en carré). */
  missing: string[];
  /** Nombre de lignes tracées à la taille retenue. */
  lines: number;
  /** Encombrement réellement dessiné à la taille retenue. */
  ink: { width: number; height: number };
}

const FONT_FAMILY = 'Sora, SoraExt';
/** Un seul rendu mesure plus que la zone : marge de chaque côté, en part de la zone. */
const MARGIN_X = 0.25;
const MARGIN_Y = 0.5;

/** Arbre minimal pour Satori ; le texte est une chaîne, jamais du balisage. */
interface Node {
  type: 'div';
  props: { style: Record<string, string | number>; children?: string | Node };
}

const NBSP = '\u00A0';

/**
 * Espaces insécables posées au rendu (le texte enregistré ne change pas) : entre groupes de chiffres, entre un
 * chiffre et un mot court (4 lettres au plus) ou une monnaie, et entre « F » et « CFA ». « 24 h » et « 25 000 F »
 * ne se coupent donc jamais en fin de ligne.
 */
export function keepTogether(text: string): string {
  return text
    .replace(/(\d) (?=\d)/g, `$1${NBSP}`)
    .replace(/(\d) (?=(?:\p{L}{1,4}|[%€$£])(?![\p{L}\d]))/gu, `$1${NBSP}`)
    .replace(/(\d\u00A0F) (?=CFA(?![\p{L}\d]))/gu, `$1${NBSP}`);
}

function textNode(req: FitRequest, fontPx: number, color: string, clamp: boolean): Node {
  return {
    type: 'div',
    props: {
      style: {
        width: req.width,
        flexShrink: 0,
        fontFamily: FONT_FAMILY,
        fontWeight: req.weight,
        fontSize: fontPx,
        lineHeight: LINE_HEIGHT,
        textAlign: req.align,
        color,
        ...(clamp ? { lineClamp: req.maxLines, textOverflow: 'ellipsis' } : {}),
      },
      children: keepTogether(req.text),
    },
  };
}

function frame(req: FitRequest, offsetX: number, offsetY: number, child: Node): Node {
  return {
    type: 'div',
    props: {
      style: {
        position: 'absolute',
        left: offsetX,
        top: offsetY,
        width: req.width,
        height: req.height,
        display: 'flex',
        alignItems: 'center',
      },
      children: child,
    },
  };
}

interface Rendered {
  svg: string;
  missing: Set<string>;
}

async function renderSvg(
  tree: Node,
  width: number,
  height: number,
  glyphs: Set<string>,
): Promise<string> {
  return satori(tree as Parameters<typeof satori>[0], {
    width,
    height,
    fonts: SORA_FONTS.map((font) => ({ ...font })),
    loadAdditionalAsset: (code: string, segment: string) => {
      for (const char of Array.from(segment)) if (char.trim() !== '') glyphs.add(char);
      return Promise.resolve(code === 'emoji' ? EMPTY_IMAGE : []);
    },
  });
}

/** Image vide : un émoji absent de Sora est signalé, pas dessiné. */
const EMPTY_IMAGE =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=';

const PATH_TAG = /<path\b[^>]*?\sd="([^"]*)"/g;
const NUMBER = /-?\d*\.?\d+(?:e-?\d+)?/g;

/**
 * Encombrement tracé d'un SVG de Satori. Satori écrit le texte en tracés (<path d="M… L… Q… Z">, coordonnées
 * absolues) : la boîte englobante se lit dans ces coordonnées, sans rasteriser. Un test la compare à la mesure
 * par pixels (2 px d'écart au plus).
 */
export function pathBounds(
  svg: string,
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const boxes = pathBoxes(svg);
  if (boxes.length === 0) return null;
  return {
    minX: Math.min(...boxes.map((box) => box.minX)),
    minY: Math.min(...boxes.map((box) => box.minY)),
    maxX: Math.max(...boxes.map((box) => box.maxX)),
    maxY: Math.max(...boxes.map((box) => box.maxY)),
  };
}

interface PathBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Une boîte par <path> (un tracé par glyphe chez Satori). */
function pathBoxes(svg: string): PathBox[] {
  const boxes: PathBox[] = [];
  for (const match of svg.matchAll(PATH_TAG)) {
    const box: PathBox = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (const command of (match[1] ?? '').split(/(?=[A-DF-Za-df-z])/)) {
      const letter = command.charAt(0);
      if (letter === '') continue;
      // Seules M, L, Q, Z en absolu sont lues : une autre commande (relative, courbe, arc) fausserait la mesure en silence.
      if (!'MLQZ'.includes(letter)) {
        throw new Error(
          `pathBounds : commande SVG « ${letter} » non prise en charge (Satori a changé ?)`,
        );
      }
      if (letter === 'Z') continue;
      const values = (command.slice(1).match(NUMBER) ?? []).map(Number);
      for (let i = 0; i + 1 < values.length; i += 2) {
        const x = values[i] ?? 0;
        const y = values[i + 1] ?? 0;
        box.minX = Math.min(box.minX, x);
        box.maxX = Math.max(box.maxX, x);
        box.minY = Math.min(box.minY, y);
        box.maxY = Math.max(box.maxY, y);
      }
    }
    if (box.minX !== Infinity) boxes.push(box);
  }
  return boxes;
}

/** Nombre de lignes tracées : les glyphes dont le centre vertical est à moins de 0,7 interligne forment une ligne. */
export function countLines(svg: string, fontPx: number): number {
  const centres = pathBoxes(svg)
    .map((box) => (box.minY + box.maxY) / 2)
    .sort((x, y) => x - y);
  const gap = 0.7 * fontPx * LINE_HEIGHT;
  let lines = 0;
  let reference = -Infinity;
  for (const centre of centres) {
    if (centre - reference > gap) {
      lines += 1;
      reference = centre;
    }
  }
  return lines;
}

/** Encombrement du texte à `fontPx`, tracé sur un canevas élargi pour que tout débordement soit visible. */
async function measureInk(
  req: FitRequest,
  fontPx: number,
): Promise<{ width: number; height: number; left: number; top: number; lines: number }> {
  const marginX = Math.ceil(req.width * MARGIN_X);
  const marginY = Math.ceil(req.height * MARGIN_Y);
  const canvasW = req.width + 2 * marginX;
  const canvasH = req.height + 2 * marginY;
  const tree: Node = {
    type: 'div',
    props: {
      style: { display: 'flex', position: 'relative', width: canvasW, height: canvasH },
      children: frame(req, marginX, marginY, textNode(req, fontPx, '#000000', false)),
    },
  };
  const svg = await renderSvg(tree, canvasW, canvasH, new Set());
  const bounds = pathBounds(svg);
  if (!bounds) return { width: 0, height: 0, left: 0, top: 0, lines: 0 };
  // Positions relatives au coin de la zone : négatives si le texte déborde à gauche ou en haut.
  return {
    width: bounds.maxX - bounds.minX,
    height: bounds.maxY - bounds.minY,
    left: bounds.minX - marginX,
    top: bounds.minY - marginY,
    lines: countLines(svg, fontPx),
  };
}

type Ink = Awaited<ReturnType<typeof measureInk>>;

function fits(req: FitRequest, ink: Ink): boolean {
  return (
    ink.left >= -1 &&
    ink.top >= -1 &&
    ink.left + ink.width <= req.width + 1 &&
    ink.top + ink.height <= req.height + 1 &&
    ink.lines <= req.maxLines
  );
}

function assertRequest(req: FitRequest): void {
  if (!(req.width > 0 && req.height > 0)) throw new RangeError('zone de texte vide');
  if (!(req.minPx > 0 && req.maxPx >= req.minPx))
    throw new RangeError('tailles de police invalides');
}

/**
 * Plus grande taille entière de `minPx` à `maxPx` pour laquelle le texte tient dans la zone. Si même `minPx` ne tient
 * pas, on garde `minPx` (jamais plus petit), on coupe proprement à `maxLines` et on signale `tooLong`.
 */
export async function fitText(req: FitRequest): Promise<FitResult> {
  assertRequest(req);
  const measured = new Map<number, Ink>();
  const measure = async (size: number): Promise<Ink> => {
    const known = measured.get(size);
    if (known) return known;
    const ink = await measureInk(req, size);
    measured.set(size, ink);
    return ink;
  };
  // 1) Le cas courant : le texte tient à la plus grande taille, une seule mesure.
  let best = req.maxPx;
  const atMax = await measure(req.maxPx);
  if (!fits(req, atMax)) {
    // 2) Sinon on cherche la plus grande taille qui tient. Premier essai : la taille qu'on déduit du débordement
    //    (l'encombrement est proportionnel à la taille), puis dichotomie.
    const ratio = Math.min(
      atMax.width > 0 ? req.width / atMax.width : 1,
      atMax.height > 0 ? req.height / atMax.height : 1,
    );
    let low = req.minPx;
    let high = req.maxPx - 1;
    let guess = Math.min(high, Math.max(low, Math.floor(req.maxPx * ratio)));
    while (low < high) {
      const mid = Math.min(high, Math.max(low + 1, guess));
      guess = Math.ceil((low + high) / 2);
      if (fits(req, await measure(mid))) low = mid;
      else high = mid - 1;
    }
    best = low;
  }
  const bestInk = await measure(best);
  // 3) Même la plus petite taille ne tient pas : on garde cette taille, jamais moins, et on le signale.
  const tooLong = best === req.minPx && !fits(req, bestInk);
  const rendered = await renderFinal(req, best, tooLong);
  return {
    fontPx: best,
    svg: rendered.svg,
    tooLong,
    missing: [...rendered.missing],
    lines: bestInk.lines,
    ink: { width: bestInk.width, height: bestInk.height },
  };
}

/** Rendu final à la taille de la zone ; `clamp` coupe proprement à `maxLines` quand le texte est trop long. */
async function renderFinal(req: FitRequest, fontPx: number, clamp: boolean): Promise<Rendered> {
  const missing = new Set<string>();
  const svg = await renderSvg(
    {
      type: 'div',
      props: {
        style: { display: 'flex', width: req.width, height: req.height },
        children: frame(req, 0, 0, textNode(req, fontPx, req.color, clamp)),
      },
    },
    req.width,
    req.height,
    missing,
  );
  return { svg, missing };
}
