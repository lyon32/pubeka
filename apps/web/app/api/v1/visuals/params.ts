// Paramètres d'adresse et de requête des routes « visuels » : UUID, sinon 400.
import { VISUAL_FILTERS } from '@pubeka/core';
import { isUuid } from '@pubeka/shared';
import { z } from 'zod';
import { fieldError } from '../../../../server/http/problem';

export function visualIdParam(params: Record<string, string>): string {
  const value = params.visualId ?? '';
  if (!isUuid(value)) throw fieldError('visualId', 'invalid_format', 'UUID attendu');
  return value;
}

/** `limit` : 1 à 100 (20 par défaut dans le contrat, 24 en base : la route envoie toujours une valeur). */
export const visualListQuery = z.strictObject({
  filter: z.enum(VISUAL_FILTERS).optional(),
  include_expired: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(200).optional(),
});

export const chooseBody = z.strictObject({ chosen: z.boolean() });
export const formatBody = z.strictObject({
  format: z.enum(['4:5', '9:16', '1:1', '1.91:1']),
});
