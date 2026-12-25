// Forme de `provider_params` d'un modèle de capacité `cutout` : le schéma de S21 exige `promptField`, qu'un détourage n'a pas.
import { z } from 'zod';

export const cutoutParamsSchema = z.strictObject({
  /** Nom du champ qui reçoit l'adresse signée de la photo. */
  imageField: z.string().min(1).max(60),
  /** Champs fixes envoyés tels quels. */
  body: z.record(z.string().min(1).max(60), z.unknown()).default({}),
});
export type CutoutParams = z.infer<typeof cutoutParamsSchema>;

export function parseCutoutParams(raw: unknown): CutoutParams | null {
  const parsed = cutoutParamsSchema.safeParse(raw);
  if (!parsed.success || 'imageField' in parsed.data.body) return null;
  return parsed.data;
}
