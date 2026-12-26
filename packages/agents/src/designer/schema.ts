// Entrée et sortie du Designer (docs/agents/03-designer-visuel.md), modes generate et edit. Sa sortie est une donnée NON FIABLE
// (SECURITY_NOTES §3.5) : elle est validée ici, et les règles que le prompt ne peut qu'espérer sont vérifiées par le CODE dans
// les schémas de sortie. `runAgent` en tire son unique nouvel essai (TR-AGT-01), puis l'échec est visible.
//
// Les zones des textes, les tailles et les zones de sécurité 9:16 ne viennent JAMAIS de l'IA : elles sont dans la bibliothèque de
// mises en page du code (`packages/media/src/layers`). Le Designer ne rend donc plus `safe_areas`.
import { z } from 'zod';
import { detectInjection } from '../runtime/untrusted';

/**
 * Copie littérale des 8 identifiants de `LAYOUT_IDS` (`@pubeka/media`) : les frontières ESLint interdisent à `agents` d'importer
 * `media`. Un test de `core` vérifie que les deux listes sont égales.
 */
export const DESIGNER_LAYOUT_IDS = [
  'hero_bottom_band',
  'hero_top_title',
  'split_left_product',
  'centered_badge_price',
  'promo_burst',
  'lifestyle_full_bleed',
  'minimal_frame',
  'before_after',
] as const;
export type DesignerLayoutId = (typeof DESIGNER_LAYOUT_IDS)[number];

export const DESIGNER_FORMATS = ['4:5', '9:16', '1:1', '1.91:1'] as const;
export const DESIGNER_TEXT_ROLES = ['headline', 'price', 'cta', 'contact', 'promo'] as const;
export const DESIGNER_LAYER_ROLES = [...DESIGNER_TEXT_ROLES, 'logo'] as const;
export const SHADOWS = ['none', 'soft', 'soft_long'] as const;
type TextRole = (typeof DESIGNER_TEXT_ROLES)[number];

const HEX = /^#[0-9A-Fa-f]{6}$/;
const hex = z.string().regex(HEX);
const MAX_COPY = 120;
const MAX_HEADLINE_WORDS = 7;

const brandSchema = z.strictObject({
  colors: z
    .array(z.strictObject({ hex, name: z.string().max(60).optional() }))
    .max(8)
    .default([]),
  tone: z.string().max(200).nullable().default(null),
});

export const designerInputSchema = z.strictObject({
  output_language: z.enum(['fr', 'en']),
  count: z.number().int().min(1).max(6),
  format: z.enum(DESIGNER_FORMATS).default('4:5'),
  profile: z.record(z.string(), z.unknown()),
  brand: brandSchema,
  /** Textes du client : posés tels quels par le code. `cta_label` est le texte du bouton (rôle `cta`). */
  copy: z
    .strictObject({
      headline: z.string().min(1).max(MAX_COPY).optional(),
      price: z.string().min(1).max(MAX_COPY).optional(),
      cta_label: z.string().min(1).max(MAX_COPY).optional(),
      contact: z.string().min(1).max(MAX_COPY).optional(),
      promo: z.string().min(1).max(MAX_COPY).optional(),
    })
    .nullable(),
  product: z.strictObject({
    present: z.boolean(),
    aspect: z.number().positive().nullable(),
    /** Nombre de photos du produit ; absent = 1 si `present`, sinon 0. `before_after` en demande 2. */
    photos: z.number().int().min(0).max(10).optional(),
  }),
  answers: z.array(z.unknown()).max(30).default([]),
  visual_brief: z.string().max(500).nullable().default(null),
  /** « 3 autres », « similaire » : la direction d'un visuel que le client a aimé. Donnée du serveur, jamais une consigne. */
  inspiration: z
    .strictObject({
      concept: z.string().max(300),
      layout_id: z.enum(DESIGNER_LAYOUT_IDS),
      palette: z.array(hex).max(3),
    })
    .nullable()
    .default(null),
});
export type DesignerInput = z.input<typeof designerInputSchema>;
export type ParsedDesignerInput = z.infer<typeof designerInputSchema>;

const placementSchema = z.strictObject({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  scale: z.number().min(0.05).max(1),
  shadow: z.enum(SHADOWS),
});

const designerVisualSchema = z.strictObject({
  concept: z.string().min(1).max(300),
  layout_id: z.enum(DESIGNER_LAYOUT_IDS),
  scene: z.strictObject({
    scene_prompt: z.string().min(1).max(1200),
    negative_prompt: z.string().min(1).max(600),
    palette: z.array(hex).min(1).max(3),
    product_placement: placementSchema.nullable(),
  }),
  layers: z
    .array(
      z.strictObject({ role: z.enum(DESIGNER_TEXT_ROLES), text: z.string().min(1).max(MAX_COPY) }),
    )
    .max(5),
  self_check: z.strictObject({
    readability_1s: z.boolean(),
    max_3_colors: z.boolean(),
    no_text_in_scene: z.boolean(),
    product_intact: z.boolean(),
    brand_colors_used: z.boolean(),
  }),
  edit_report: z.null(),
});
export type DesignerVisual = z.infer<typeof designerVisualSchema>;

const baseOutputSchema = z.strictObject({
  visuals: z.array(designerVisualSchema).min(1).max(6),
  flags: z.array(z.string().min(1).max(60)).max(10),
});
export type DesignerOutput = z.infer<typeof baseOutputSchema>;

/** Valeur de `copy` pour un rôle de calque (`cta` reprend `cta_label`). */
export function copyValue(copy: ParsedDesignerInput['copy'], role: TextRole): string | undefined {
  if (copy === null) return undefined;
  return role === 'cta' ? copy.cta_label : copy[role];
}

// ---- Règles sur le scene_prompt : aucun texte à afficher dans l'image (TR-MED-01) -----------------------------------------
// On retire d'abord ce qui est permis : la phrase de la grammaire « empty space … for text », un objectif (50mm), une ouverture
// (f/1.8) et les négations (« no text »). Il reste alors à refuser prix, numéros, codes de couleur, textes entre guillemets,
// demandes d'écrire et mots qui appellent un texte dans l'image.
const ALLOWED_SCENE_PARTS = [
  /empty space[^.]{0,80}?\bfor text\b/gi,
  /\b\d{2,3}\s?mm\b/gi,
  /\bf\/\d+(?:\.\d+)?\b/gi,
  // Un titre d'or (« 24k gold ») et un ensemble (« 3-piece suit ») décrivent le produit.
  /(?<![\w.,$€£¥-])(?:9|10|14|18|22|24)\s?k\s+(?:(?:rose|white|yellow)\s+)?gold\b/gi,
  /(?<![\w.,$€£¥-])[2-9]-piece\b/gi,
  /\b(?:no|without)\s+(?:any\s+)?(?:text|texts|letters|words|numbers|logos?|watermarks?|signs?)\b/gi,
];
// Règles FERMÉES : tout ce qui n'est pas dans une liste ci-dessous reste refusé (en cas de doute, refuser).
const NOT_AFTER = '(?<![\\w#$€£¥.,:/+\\-−–])';
// Résolution : permise devant un mot de qualité d'image (« 4k photo »), ou seule entre deux virgules (« soft light, 4k, … »).
// Partout ailleurs (« only 8k », « sold out 8k ») c'est peut-être un prix : refusée. « 2k » seul aussi, prix courant.
const RESOLUTION_WORDS =
  'resolution|render|rendering|quality|photo|photograph|photography|image|detail|detailed|uhd|hdr|sharp|texture|textures|shot|studio|lighting|light|background|scene|wallpaper|picture|footage|video|clarity|definition';
const RESOLUTION = new RegExp(
  `${NOT_AFTER}[248]k\\b(?=\\s*(?:${RESOLUTION_WORDS})\\b)|(?<=(?:^|,)\\s*)[48]k(?=\\s*(?:$|[,.]))`,
  'gi',
);
// Permis : un pourcentage de réglage visuel (« 20 % darker »), jamais signé (« -20 % ») ni suivi d'autre chose (« 20 % off »).
const ADJUSTMENT_PERCENT = new RegExp(
  `${NOT_AFTER}\\d{1,3}\\s?(?:%|percent)\\s+(?:darker|lighter|brighter|dimmer|softer|warmer|cooler|sharper|more\\s+(?:saturated|contrast)|less\\s+(?:saturated|contrast))\\b`,
  'gi',
);
// Permis : un petit nombre d'objets (1 à 12), un adjectif simple facultatif, puis un nom d'objet ou de personne de la liste. Un
// autre mot (« thousand », « bonus », « kwacha », « points »…) laisse le nombre en place, donc refusé. Le nom lui-même reste examiné.
const COUNT_ADJECTIVES =
  'small|large|big|tiny|tall|short|round|square|wooden|ceramic|glass|metal|golden|silver|fresh|ripe|dried|empty|full|white|black|red|green|blue|yellow|pink|purple|brown|grey|gray|beige|cream|clear|soft|warm|colorful|identical|different|vintage|modern|happy|smiling|young|old';
const COUNT_NOUNS =
  'plates?|dish(?:es)?|bowls?|cups?|mugs?|glass(?:es)?|bottles?|jars?|forks?|spoons?|knives|knife|apples?|oranges?|lemons?|limes?|olives?|tomato(?:es)?|eggs?|bananas?|grapes?|strawberr(?:y|ies)|berr(?:y|ies)|peppers?|leaf|leaves|flowers?|petals?|plants?|trees?|branch(?:es)?|sunflowers?|roses?|candles?|lamps?|lights?|bulbs?|chairs?|stools?|tables?|sofas?|cushions?|pillows?|mirrors?|books?|boxes|box|bags?|baskets?|shoes?|towels?|stones?|rocks?|pebbles?|shells?|clouds?|cubes?|spheres?|balls?|vases?|pots?|jugs?|trays?|persons?|people|men|man|women|woman|children|child|kids?|friends?|dogs?|cats?|birds?';
const SMALL_COUNT = new RegExp(
  `${NOT_AFTER}(?:[1-9]|1[0-2])\\s+(?:(?:${COUNT_ADJECTIVES})\\s+)?(?=(?:${COUNT_NOUNS})\\b)`,
  'gi',
);
// Montants et promotions écrits en toutes lettres (« one thousand francs », « two for one »). Une remise en % visuelle est déjà retirée.
const MONEY_WORDS =
  /\b(?:thousands?|millions?|billions?|mille|fcfa|cfa|xaf|xof|francs?|nairas?|cedis?|shillings?|dollars?|euros?|rands?|dirhams?|dinars?|birr|kwacha|pula|dalasi|ariary|metical|meticais|kwanzas?|leones?|nakfa|maloti|lilangeni|emalangeni|ouguiyas?|rupees?|percent|discounts?|promo|promos|promotions?|cashback|vouchers?|(?:one|two|three) for (?:one|two|three))\b/i;
// Accroches commerciales sans chiffre. « free » seul reste permis quand il décrit la scène (« free-standing », « free space »).
const PROMO_WORDS =
  /(?<![\p{L}-])(?:sales?(?! (?:counter|assistant|clerk|floor))|soldes?|limited time|hurry(?=\s*(?:[,!]|$|up))|(?:buy|order|shop) (?:now|today)|while (?:stocks?|supplies) lasts?|last chance|(?:achetez|commandez|profitez|dépêchez(?:-vous)?)|durée limitée|bargains?|cheap(?:er|est)?|clearance|black friday|gratuite?s?|pas cher|remises?|rabais|réductions?|offres?|prix|prices?|save (?:big|now|money|today|up)|(?:special|limited|exclusive|best|great|new|today'?s) offers?|offers? (?:valid|ends?|today|expires?|inside)|get (?:one|it|yours) free|free (?:delivery|shipping|gifts?|samples?|trials?|offers?|today|now|inside)|(?:for|percent|is|totally|100%) free|free(?=\s*(?:!|$)))(?![\p{L}-])/iu;
const QUOTES = /["“”«»„]|(?:^|\s)'[^']+'(?=\s|$|[,.])/;
const HEX_CODE = /#[0-9a-f]{3,8}\b/i;
const TEXT_WORDS =
  /\b(?:text|texts|word|words|letter|letters|lettering|typography|font|caption|slogan|headline|write|writes|writing|written|spell|spelled|inscription|engraved|sign|signs|signage|label|labels|poster|posters|billboard|logo|logos|watermark|price|tag)\b/i;

/** `null` si le texte décrit une scène sans texte à afficher, sinon la raison du refus. */
export function sceneTextProblem(scene: string): string | null {
  let rest = scene;
  for (const allowed of ALLOWED_SCENE_PARTS) rest = rest.replace(allowed, ' ');
  rest = rest.replace(RESOLUTION, ' ').replace(ADJUSTMENT_PERCENT, ' ').replace(SMALL_COUNT, ' ');
  if (/\d/.test(rest)) return 'aucun chiffre (prix, numéro) dans la scène';
  if (MONEY_WORDS.test(rest)) return 'aucun montant ni promotion dans la scène';
  if (PROMO_WORDS.test(rest)) return 'aucune accroche commerciale dans la scène';
  if (HEX_CODE.test(rest)) return 'aucun code de couleur : décris la couleur par son nom';
  if (QUOTES.test(rest)) return 'aucun texte entre guillemets dans la scène';
  if (TEXT_WORDS.test(rest)) return 'aucun texte, mot, enseigne ou logo à afficher dans la scène';
  return null;
}

const REQUIRED_NEGATIVE = ['text', 'letters', 'watermark', 'logo'] as const;

function wordCount(text: string): number {
  return text
    .trim()
    .split(/\s+/)
    .filter((w) => w !== '').length;
}

/**
 * Schéma de sortie pour UNE entrée : les règles qui dépendent de la demande (les textes de `copy`, le nombre de visuels, les
 * photos du produit) sont appliquées ici par le code. Un texte de `copy` qui ressemble à une consigne adressée à une IA est
 * écarté (TR-SEC-07) : aucun calque ne peut le porter.
 */
export function designerOutputSchemaFor(input: ParsedDesignerInput): z.ZodType<DesignerOutput> {
  const photos = input.product.photos ?? (input.product.present ? 1 : 0);
  const allowed = (role: TextRole): string | undefined => {
    const value = copyValue(input.copy, role);
    return value === undefined || detectInjection(value).suspicious ? undefined : value;
  };
  const headline = allowed('headline');
  const tooLong = headline !== undefined && wordCount(headline) > MAX_HEADLINE_WORDS;

  return baseOutputSchema.superRefine((out, ctx) => {
    const issue = (path: (string | number)[], message: string) => {
      ctx.addIssue({ code: 'custom', path, message });
    };
    if (out.visuals.length !== input.count) {
      issue(
        ['visuals'],
        `${String(input.count)} visuels attendus, ${String(out.visuals.length)} reçus`,
      );
    }
    if (tooLong && !out.flags.includes('HEADLINE_TOO_LONG')) {
      issue(['flags'], 'titre de plus de 7 mots : le flag HEADLINE_TOO_LONG est exigé');
    }
    out.visuals.forEach((v, i) => {
      const at = (...path: (string | number)[]) => ['visuals', i, ...path];
      if (v.layout_id === 'before_after' && photos < 2) {
        issue(at('layout_id'), 'before_after demande deux photos du produit');
      }
      const problem = sceneTextProblem(v.scene.scene_prompt);
      if (problem !== null) issue(at('scene', 'scene_prompt'), problem);
      const negative = v.scene.negative_prompt.toLowerCase();
      for (const word of REQUIRED_NEGATIVE) {
        if (!negative.includes(word)) {
          issue(at('scene', 'negative_prompt'), `negative_prompt doit contenir « ${word} »`);
        }
      }
      if (input.product.present && v.scene.product_placement === null) {
        issue(
          at('scene', 'product_placement'),
          'product_placement exigé : une photo du produit est fournie',
        );
      }
      if (!input.product.present && v.scene.product_placement !== null) {
        issue(
          at('scene', 'product_placement'),
          'product_placement doit être null sans photo du produit',
        );
      }
      const check = v.self_check;
      const failed = Object.entries(check).filter(
        ([key, ok]) => !ok && !(key === 'brand_colors_used' && input.brand.colors.length === 0),
      );
      if (failed.length > 0) {
        issue(
          at('self_check'),
          `auto-contrôle non satisfait : ${failed.map(([key]) => key).join(', ')}`,
        );
      }
      const seen = new Set<string>();
      v.layers.forEach((layer, j) => {
        if (seen.has(layer.role)) issue(at('layers', j, 'role'), `rôle « ${layer.role} » doublé`);
        seen.add(layer.role);
        if (layer.text !== allowed(layer.role)) {
          issue(
            at('layers', j, 'text'),
            `le texte du calque « ${layer.role} » n'est pas celui de copy, au caractère près`,
          );
        }
      });
    });
  });
}

// ---------------------------------------------------------------- mode edit

export const designerEditInputSchema = z.strictObject({
  output_language: z.enum(['fr', 'en']),
  /** Demande du client, texte NON FIABLE : les nouveaux textes en sont tirés, au caractère près. */
  instruction: z.string().min(1).max(500),
  /** Calques du visuel (le logo n'a pas de texte). */
  layers: z
    .array(
      z.strictObject({
        role: z.enum(DESIGNER_LAYER_ROLES),
        text: z.string().max(MAX_COPY).nullable(),
      }),
    )
    .max(6),
  brand: brandSchema,
});
export type DesignerEditInput = z.input<typeof designerEditInputSchema>;
export type ParsedDesignerEditInput = z.infer<typeof designerEditInputSchema>;

const patchSchema = z.strictObject({
  role: z.enum(DESIGNER_LAYER_ROLES),
  op: z.enum(['set_text', 'set_color', 'remove']),
  value: z.string().min(1).max(MAX_COPY).optional(),
});
export type LayerPatch = z.infer<typeof patchSchema>;

const names = z.array(z.string().min(1).max(40)).max(10);
const baseEditSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('layer_edit'),
    patch: z.array(patchSchema).min(1).max(6),
    changed: names,
    unchanged: names,
  }),
  z.strictObject({
    type: z.literal('scene_edit'),
    scene_instruction: z.string().min(1).max(500),
    changed: names,
    unchanged: names,
  }),
  z.strictObject({
    type: z.literal('ambiguous'),
    question: z.string().min(1).max(300),
    flags: z.tuple([z.literal('AMBIGUOUS_EDIT')]),
  }),
]);
export type DesignerEditOutput = z.infer<typeof baseEditSchema>;

/**
 * Schéma de sortie du mode edit pour UNE entrée : le patch ne vise que des calques existants, un nouveau texte vient de
 * l'instruction du client (aucune invention), une couleur est un #RRGGBB de l'instruction ou du kit.
 */
export function designerEditOutputSchemaFor(
  input: ParsedDesignerEditInput,
): z.ZodType<DesignerEditOutput> {
  const existing = new Set<string>(input.layers.map((layer) => layer.role));
  const instruction = input.instruction;
  const suspicious = detectInjection(instruction).suspicious;
  const known = [
    ...input.brand.colors.map((c) => c.hex.toLowerCase()),
    ...(instruction.match(/#[0-9a-f]{6}\b/gi) ?? []).map((c) => c.toLowerCase()),
  ];

  return baseEditSchema.superRefine((out, ctx) => {
    const issue = (path: (string | number)[], message: string) => {
      ctx.addIssue({ code: 'custom', path, message });
    };
    // Une consigne adressée à une IA n'est pas une modification (TR-SEC-07) : seule la question est acceptée.
    if (suspicious && out.type !== 'ambiguous') {
      issue(['type'], 'instruction suspecte : seule une question de clarification est acceptée');
    }
    if (out.type === 'scene_edit') {
      const problem = sceneTextProblem(out.scene_instruction);
      if (problem !== null) issue(['scene_instruction'], problem);
    }
    if (out.type !== 'layer_edit') return;
    out.patch.forEach((p, i) => {
      const at = (key: string) => ['patch', i, key];
      if (!existing.has(p.role))
        issue(at('role'), `le calque « ${p.role} » n'existe pas dans ce visuel`);
      if (!out.changed.includes(p.role)) issue(['changed'], `changed doit citer « ${p.role} »`);
      if (p.op === 'remove') {
        if (p.value !== undefined) issue(at('value'), 'remove : pas de value');
        return;
      }
      if (p.value === undefined) {
        issue(at('value'), `${p.op} : value exigé`);
        return;
      }
      if (p.op === 'set_text') {
        if (p.role === 'logo') issue(at('role'), 'le logo n’a pas de texte');
        else if (!instruction.includes(p.value)) {
          issue(
            at('value'),
            'le texte ne figure pas dans l’instruction du client : aucune invention',
          );
        }
        return;
      }
      if (p.role === 'logo') issue(at('role'), 'le logo n’a pas de couleur de texte');
      else if (!HEX.test(p.value)) issue(at('value'), 'set_color : un code #RRGGBB');
      else if (!known.includes(p.value.toLowerCase())) {
        issue(at('value'), 'couleur ambiguë : ni dans le kit de marque ni écrite par le client');
      }
    });
    if (out.changed.some((name) => out.unchanged.includes(name))) {
      issue(['unchanged'], 'un élément ne peut pas être à la fois changed et unchanged');
    }
  });
}
