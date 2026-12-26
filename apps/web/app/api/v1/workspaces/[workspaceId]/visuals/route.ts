// GET /api/v1/workspaces/{workspaceId}/visuals : l'atelier des visuels. Tout membre. Curseur opaque ; jamais un chemin de stockage.
import { listVisualsView } from '@pubeka/core';
import { api } from '../../../../../../server/http/routes';
import { mediaRuntime } from '../../../generations/services';
import { visualListQuery } from '../../../visuals/params';

export const GET = api(
  { auth: 'member', rateLimit: 'read', query: visualListQuery },
  async (ctx, { query }) => ({
    status: 200,
    body: await listVisualsView(ctx, mediaRuntime().deps, {
      ...(query.filter === undefined ? {} : { filter: query.filter }),
      includeExpired: query.include_expired === 'true',
      limit: query.limit ?? 24,
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    }),
  }),
);
