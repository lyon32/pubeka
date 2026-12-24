// Paramètres d'adresse des routes « générations » : UUID, sinon 400.
import { isUuid } from '@pubeka/shared';
import { fieldError } from '../../../../server/http/problem';

export function generationIdParam(params: Record<string, string>): string {
  const value = params.generationId ?? '';
  if (!isUuid(value)) throw fieldError('generationId', 'invalid_format', 'UUID attendu');
  return value;
}
