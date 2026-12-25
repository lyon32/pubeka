// Sortie du Designer servie par la FAUSSE passerelle (PUBEKA_FAKE_PROVIDERS=ai : développement, préproduction, tests). Elle est
// calculée depuis la requête et respecte les règles que le code vérifie (textes de `copy` au caractère près, aucun chiffre dans la
// scène, 3 couleurs au plus). Aucun appel payant.
import type { AiCompletionRequest } from '@pubeka/agents';

const LAYOUTS = [
  'hero_bottom_band',
  'hero_top_title',
  'centered_badge_price',
  'promo_burst',
  'lifestyle_full_bleed',
  'minimal_frame',
] as const;
const COPY_ROLES = [
  ['headline', 'headline'],
  ['price', 'price'],
  ['cta', 'cta_label'],
  ['contact', 'contact'],
  ['promo', 'promo'],
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lastUserJson(request: AiCompletionRequest): Record<string, unknown> {
  const message = [...request.messages].reverse().find((m) => m.role === 'user');
  if (typeof message?.content !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(message.content);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function firstHex(input: Record<string, unknown>): string {
  const colors =
    isRecord(input.brand) && Array.isArray(input.brand.colors) ? input.brand.colors : [];
  const first: unknown = colors[0];
  return isRecord(first) && typeof first.hex === 'string' ? first.hex : '#808080';
}

function generate(input: Record<string, unknown>): unknown {
  const count = typeof input.count === 'number' ? input.count : 1;
  const copy = isRecord(input.copy) ? input.copy : {};
  const product = isRecord(input.product) && input.product.present === true;
  const layers = COPY_ROLES.flatMap(([role, key]) => {
    const text = copy[key];
    return typeof text === 'string' && text !== '' ? [{ role, text }] : [];
  });
  const headline = typeof copy.headline === 'string' ? copy.headline : '';
  const tooLong = headline.trim().split(/\s+/).filter(Boolean).length > 7;
  return {
    visuals: Array.from({ length: count }, (_, i) => ({
      concept: `Concept ${String(i + 1)}`,
      layout_id: LAYOUTS[i % LAYOUTS.length],
      scene: {
        scene_prompt: 'Soft daylight on a wooden table, shallow depth of field, warm natural tones',
        negative_prompt: 'text, letters, watermark, logo, distorted hands',
        palette: [firstHex(input)],
        product_placement: product ? { x: 0.5, y: 0.55, scale: 0.8, shadow: 'soft' } : null,
      },
      layers,
      self_check: {
        readability_1s: true,
        max_3_colors: true,
        no_text_in_scene: true,
        product_intact: true,
        brand_colors_used: true,
      },
      edit_report: null,
    })),
    flags: tooLong ? ['HEADLINE_TOO_LONG'] : [],
  };
}

const QUOTED = /[«"“]([^»"”]+)[»"”]/;
const AFTER = /\b(?:en|to|:)\s+(.+)$/i;

/** Mode edit : un nouveau texte (entre guillemets ou après « en »), un fond, ou une question. */
function edit(input: Record<string, unknown>): unknown {
  const instruction = typeof input.instruction === 'string' ? input.instruction : '';
  const wanted = QUOTED.exec(instruction)?.[1] ?? AFTER.exec(instruction)?.[1]?.trim();
  const role = /prix|price/i.test(instruction)
    ? 'price'
    : /num[ée]ro|number|contact|t[ée]l/i.test(instruction)
      ? 'contact'
      : /titre|headline/i.test(instruction)
        ? 'headline'
        : null;
  if (role !== null && wanted !== undefined) {
    return {
      type: 'layer_edit',
      patch: [{ role, op: 'set_text', value: wanted }],
      changed: [role],
      unchanged: ['scene'],
    };
  }
  if (/fond|background|sombre|dark|clair|light/i.test(instruction)) {
    return {
      type: 'scene_edit',
      scene_instruction: 'Make the background darker, keep everything else',
      changed: ['scene'],
      unchanged: ['layers'],
    };
  }
  return {
    type: 'ambiguous',
    question: 'Que voulez-vous changer : le texte, ou le fond ?',
    flags: ['AMBIGUOUS_EDIT'],
  };
}

export function fakeDesignerOutput(request: AiCompletionRequest): unknown {
  const input = lastUserJson(request);
  return 'instruction' in input ? edit(input) : generate(input);
}
