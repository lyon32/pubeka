// Lecture commune des fichiers d'une charge de fournisseur (donnée externe, validée par Zod).
// Aucun message du fournisseur n'est gardé : seulement des URL et un type.
import { z } from 'zod';
import type { MediaFile, MediaResult } from './types';

const httpsUrl = z.url({ protocol: /^https$/ });
const fileSchema = z.object({ url: httpsUrl, content_type: z.string().min(1).nullish() });
const payloadSchema = z.object({
  images: z.array(fileSchema).optional(),
  video: fileSchema.optional(),
});

function toMediaFile(f: z.infer<typeof fileSchema>): MediaFile {
  return { url: f.url, contentType: f.content_type ?? null };
}

/** Succès avec fichiers, ou `failed` si la charge n'en contient aucun de valide. */
export function resultFromPayload(payload: unknown): MediaResult {
  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success) return { kind: 'failed' };
  const files = [...(parsed.data.images ?? []), ...(parsed.data.video ? [parsed.data.video] : [])];
  return files.length === 0
    ? { kind: 'failed' }
    : { kind: 'succeeded', files: files.map(toMediaFile) };
}

const falErrorSchema = z.object({
  detail: z.array(z.object({ type: z.string() })),
});

/** fal : une erreur `content_policy_violation` est un contenu refusé, pas une panne. */
export function isFalContentPolicyError(payload: unknown): boolean {
  const parsed = falErrorSchema.safeParse(payload);
  return parsed.success && parsed.data.detail.some((d) => d.type === 'content_policy_violation');
}
