// Corps de POST /generations (openapi `GenerationRequest`). `packages/contracts` n'a que le type généré : le schéma
// Zod strict est ici. `VisualSpec` (S22, `core/visuals`) lit le `spec` de S21 (version 0) et celui de S22 (version 1).
import { CAPABILITIES, LAYOUT_IDS } from '@pubeka/media';
import { z } from 'zod';

/** Plafond de la colonne `generation_jobs.request` (0026) : 20 000 octets du texte jsonb. */
const MAX_COPY = 120;

export const MAX_REQUEST_BYTES = 20_000;

/** Taille jsonb::text, par excès : l'UTF-8 du JSON plus une espace après chaque `,` et chaque `:` (comptées partout). */
function jsonbBytesUpperBound(value: unknown): number {
  const text = JSON.stringify(value);
  const extra = (text.match(/[,:]/g) ?? []).length;
  return new TextEncoder().encode(text).length + extra;
}

export const generationRequestSchema = z
  .strictObject({
    capability: z.enum(CAPABILITIES),
    model_id: z.string().min(1).max(100),
    level: z.enum(['standard', 'high']),
    count: z.number().int().min(1).max(6).default(3),
    format: z.enum(['4:5', '9:16', '1:1', '1.91:1']).optional(),
    duration_s: z.union([z.literal(5), z.literal(10), z.literal(15), z.literal(30)]).optional(),
    page_id: z.uuid().optional(),
    campaign_id: z.uuid().optional(),
    product_image_path: z.string().max(300).optional(),
    reference_paths: z.array(z.string().max(300)).max(10).optional(),
    similar_to_visual_id: z.uuid().optional(),
    answers: z
      .array(z.strictObject({ question_id: z.string().max(20), answer: z.string().max(500) }))
      .max(5)
      .optional(),
    /** S22 : textes du client, posés tels quels par le code (jamais réécrits par l'IA). */
    copy: z
      .strictObject({
        headline: z.string().min(1).max(MAX_COPY).optional(),
        price: z.string().min(1).max(MAX_COPY).optional(),
        cta_label: z.string().min(1).max(MAX_COPY).optional(),
        contact: z.string().min(1).max(MAX_COPY).optional(),
        promo: z.string().min(1).max(MAX_COPY).optional(),
      })
      .optional(),
    visual_brief: z.string().max(500).optional(),
    /** S22 : modification de la scène d'un visuel existant (capacité c3_edit). */
    edit_of_visual_id: z.uuid().optional(),
    instruction: z.string().max(500).optional(),
  })
  .refine((request) => jsonbBytesUpperBound(request) <= MAX_REQUEST_BYTES);

export type GenerationRequest = z.infer<typeof generationRequestSchema>;

/** « Similaire » : la direction du visuel source, écrite par le serveur dans la demande gardée (jamais reçue du navigateur). */
export const inspirationSchema = z.strictObject({
  concept: z.string().max(300),
  layout_id: z.enum(LAYOUT_IDS),
  palette: z.array(z.string().regex(/^#[0-9A-Fa-f]{6}$/)).max(3),
});
export type Inspiration = z.infer<typeof inspirationSchema>;

/** La demande gardée dans la génération : le corps validé, plus l'`inspiration` posée par le serveur. `null` : illisible. */
export function parseStoredRequest(
  raw: unknown,
): { request: GenerationRequest; inspiration: Inspiration | null } | null {
  const record = z.record(z.string(), z.unknown()).safeParse(raw);
  if (!record.success) return null;
  const { inspiration, ...body } = record.data;
  const request = generationRequestSchema.safeParse(body);
  if (!request.success) return null;
  if (inspiration === undefined) return { request: request.data, inspiration: null };
  const parsed = inspirationSchema.safeParse(inspiration);
  return parsed.success ? { request: request.data, inspiration: parsed.data } : null;
}
