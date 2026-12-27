// Schémas Zod stricts des routes de facturation (champ inconnu → 400). `limit` est revérifié par le cas d'usage (1 à 100).
import { z } from 'zod';

export const ledgerQuery = z.strictObject({
  limit: z.coerce.number().int().optional(),
  cursor: z.string().max(200).optional(),
});
