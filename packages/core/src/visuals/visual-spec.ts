// Le `spec` d'un visuel (colonne `visuals.spec`), versionné. La version 0 est celle de S21 : une scène seule, sans calques ni mise
// en page ; on la lit sans la modifier. La version 1 (S22) décrit la mise en page, la scène, le produit et ce qui a débordé.
import { AppError } from '@pubeka/contracts';
import { FORMATS, LAYOUT_IDS, TEXT_ROLES, type Layer, type LayerOverflow } from '@pubeka/media';
import { z } from 'zod';

const hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/);

export const placementSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  scale: z.number().min(0.05).max(1),
  shadow: z.enum(['none', 'soft', 'soft_long']),
});

const overflowSchema = z.object({
  role: z.enum(TEXT_ROLES),
  reason: z.enum(['too_long', 'missing_glyph']),
  minFontPx: z.number(),
  chars: z.array(z.string()).optional(),
});

const specV1Schema = z.object({
  version: z.literal(1),
  source: z.enum(['designer', 'scene_edit']),
  concept: z.string(),
  layout_id: z.enum(LAYOUT_IDS),
  layout_library: z.literal(1),
  /** Format de la scène livrée (toujours 4:5 : un autre format est un recadrage de cette scène). */
  format: z.enum(FORMATS),
  scene: z.object({
    scene_prompt: z.string(),
    negative_prompt: z.string(),
    palette: z.array(hex).max(3),
    model_id: z.string(),
    level: z.enum(['standard', 'high']),
  }),
  product: z.object({
    cutout_path: z.string().nullable(),
    placement: placementSchema.nullable(),
  }),
  /** Couleurs fixées à la création : une modification de calque ne doit rien changer d'autre, même si le kit change. */
  brand: z.object({ primary_hex: hex, accent_hex: hex.nullable() }),
  self_check: z.record(z.string(), z.boolean()),
  flags: z.array(z.string()),
  overflow: z.array(overflowSchema),
  rev: z.number().int().min(0),
  edit_of: z.string().optional(),
});
export type VisualSpecV1 = z.infer<typeof specV1Schema>;

export type VisualSpec = { version: 0 } | VisualSpecV1;

/** Lit un `spec` de la base ; une forme inconnue est une erreur serveur (donnée corrompue), jamais un « ça passe ». */
export function readVisualSpec(json: unknown): VisualSpec {
  if (typeof json === 'object' && json !== null && 'version' in json && json.version === 0) {
    return { version: 0 };
  }
  const parsed = specV1Schema.safeParse(json);
  if (!parsed.success) throw new AppError('internal_error', { meta: { reason: 'visual_spec' } });
  return parsed.data;
}

export function overflowOf(spec: VisualSpecV1): LayerOverflow[] {
  return spec.overflow.map((o) => ({
    role: o.role,
    reason: o.reason,
    minFontPx: o.minFontPx,
    ...(o.chars === undefined ? {} : { chars: o.chars }),
  }));
}

const hexColor = z.string().regex(/^#[0-9A-Fa-f]{6}$/);
const layerSchema = z.union([
  z.object({ role: z.enum(TEXT_ROLES), text: z.string(), color: hexColor.optional() }),
  z.object({ role: z.literal('logo'), path: z.string() }),
]);

/** Calques gardés dans `visuals.layers` (donnée lue en base : validée, jamais prise telle quelle). */
export function readLayers(json: unknown): Layer[] {
  const parsed = z.array(layerSchema).safeParse(json);
  if (!parsed.success) throw new AppError('internal_error', { meta: { reason: 'visual_layers' } });
  return parsed.data.map((layer): Layer =>
    layer.role === 'logo'
      ? { role: 'logo', path: layer.path }
      : {
          role: layer.role,
          text: layer.text,
          ...(layer.color === undefined ? {} : { color: layer.color }),
        },
  );
}

/** Forme JSON des calques pour la base (objets simples, sans champ absent). */
export function layersToJson(layers: readonly Layer[]) {
  return layers.map((layer) =>
    layer.role === 'logo'
      ? { role: layer.role, path: layer.path }
      : {
          role: layer.role,
          text: layer.text,
          ...(layer.color === undefined ? {} : { color: layer.color }),
        },
  );
}

/** Chemins de `render_paths` (donnée lue en base) : seules les valeurs texte comptent. */
export function readRenderPaths(json: unknown): Record<string, string> {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return {};
  return Object.fromEntries(
    Object.entries(json).filter((e): e is [string, string] => typeof e[1] === 'string'),
  );
}
