// Le design d'une génération (colonne `generation_jobs.design`), écrit UNE fois : ce que le Designer a décidé et le détourage.
import { LAYOUT_IDS, TEXT_ROLES } from '@pubeka/media';
import { z } from 'zod';
import { placementSchema } from './visual-spec';

const hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/);

export const designVisualSchema = z.object({
  concept: z.string(),
  layout_id: z.enum(LAYOUT_IDS),
  scene: z.object({
    scene_prompt: z.string(),
    negative_prompt: z.string(),
    palette: z.array(hex).max(3),
    product_placement: placementSchema.nullable(),
  }),
  layers: z.array(z.object({ role: z.enum(TEXT_ROLES), text: z.string() })),
  self_check: z.record(z.string(), z.boolean()),
  /** Signalements de ce visuel : `OMITTED_<RÔLE>` quand un texte du client n'a pas été placé par le Designer. */
  flags: z.array(z.string()).default([]),
});
export type DesignVisual = z.infer<typeof designVisualSchema>;

export const jobDesignSchema = z.object({
  version: z.literal(1),
  prompt_version: z.string(),
  /** L'index est le créneau (slot) du visuel. */
  visuals: z.array(designVisualSchema).min(1).max(6),
  cutout_path: z.string().nullable(),
  brand: z.object({
    primary_hex: hex,
    accent_hex: hex.nullable(),
    logo_path: z.string().nullable(),
  }),
  flags: z.array(z.string()),
});
export type JobDesign = z.infer<typeof jobDesignSchema>;

/** `null` : pas de design, ou illisible. */
export function readJobDesign(json: unknown): JobDesign | null {
  const parsed = jobDesignSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}
