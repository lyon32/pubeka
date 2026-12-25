// GET /api/v1/workspaces/{workspaceId}/credits/balance : le solde total, tout membre (le détail par catégorie reste au propriétaire).
import { getCreditBalance } from '@pubeka/core';
import { api } from '../../../../../../../server/http/routes';

export const GET = api({ auth: 'member', rateLimit: 'read' }, async (ctx) => ({
  status: 200,
  body: await getCreditBalance(ctx),
}));
