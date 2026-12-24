// Corps de POST /generations (openapi `GenerationRequest`). `packages/contracts` n'a que le type généré : le schéma
// Zod strict est ici. `VisualSpec` arrive en S22 : le `spec` écrit en S21 est brut et versionné (version 0).
import { CAPABILITIES } from '@pubeka/media';
import { z } from 'zod';

export const generationRequestSchema = z.strictObject({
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
});

export type GenerationRequest = z.infer<typeof generationRequestSchema>;
