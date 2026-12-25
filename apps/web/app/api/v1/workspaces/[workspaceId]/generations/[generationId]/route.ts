// GET /api/v1/workspaces/{workspaceId}/generations/{generationId} : état, position dans la file, visuels prêts (adresses signées
// de 15 minutes), bascule proposée. Tout membre ; une génération d'un autre espace est introuvable (404).
import { getGeneration } from '@pubeka/core';
import { api } from '../../../../../../../server/http/routes';
import { generationIdParam } from '../../../../generations/params';
import { mediaRuntime } from '../../../../generations/services';

export const GET = api({ auth: 'member', rateLimit: 'read' }, async (ctx, { params }) => ({
  status: 200,
  body: await getGeneration(ctx, mediaRuntime().deps, generationIdParam(params)),
}));
