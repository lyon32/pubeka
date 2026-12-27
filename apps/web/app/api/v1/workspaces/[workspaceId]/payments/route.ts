// GET /api/v1/workspaces/{workspaceId}/payments : l'historique des paiements, du plus récent au plus ancien, curseur signé (propriétaire, S25).
// `allowLocked` : le client voit ses paiements même quand l'espace est verrouillé (c'est là qu'il vient payer).
import { listPayments } from '@pubeka/core';
import { api } from '../../../../../../server/http/routes';
import { ledgerQuery } from '../../../billing/schemas';
import { cursorCodec } from '../../../campaigns/services';

export const GET = api(
  { auth: 'member', roles: ['owner'], allowLocked: true, rateLimit: 'read', query: ledgerQuery },
  async (ctx, { query }) => ({
    status: 200,
    body: await listPayments(ctx, { limit: query.limit, cursor: query.cursor }, cursorCodec()),
  }),
);
