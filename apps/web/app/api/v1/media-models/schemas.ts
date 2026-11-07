// Requête de GET /media-models : paramètres `capability` et `use_case` d'openapi.yaml, stricts
// (paramètre inconnu ou valeur hors liste → 400). Les listes viennent de `core` (une définition).
import { MEDIA_CAPABILITIES, MEDIA_USE_CASES } from '@pubeka/core';
import { z } from 'zod';

export const listMediaModelsQuery = z.strictObject({
  capability: z.enum(MEDIA_CAPABILITIES).optional(),
  use_case: z.enum(MEDIA_USE_CASES).optional(),
});
