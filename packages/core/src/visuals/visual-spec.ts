// Le `spec` d'un visuel (colonne `visuals.spec`), versionné. La version 0 est celle de S21 : une scène seule, sans calques ni mise
// en page ; on la lit sans la modifier. La version 1 (S22) décrit la mise en page, la scène, le produit et ce qui a débordé.
import { AppError } from '@pubeka/contracts';
import { FORMATS, LAYOUT_IDS, TEXT_ROLES, type LayerOverflow } from '@pubeka/media';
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
