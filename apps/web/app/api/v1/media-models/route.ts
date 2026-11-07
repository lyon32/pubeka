// GET /api/v1/media-models : modèles visibles (actifs et testés) avec niveaux et crédits.
// Tout utilisateur connecté ; le catalogue est commun à tous les espaces. Lecture seule.
import { listMediaModels } from '@pubeka/core';
import { api } from '../../../../server/http/routes';
import { listMediaModelsQuery } from './schemas';

export const GET = api(
  { auth: 'user', rateLimit: 'read', query: listMediaModelsQuery },
  async (ctx, { query }) => ({
    status: 200,
    body: await listMediaModels(ctx, query),
  }),
);
