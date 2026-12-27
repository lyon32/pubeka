// GET /api/v1/workspaces/{workspaceId}/credits/ledger : mouvements de crédits, du plus récent au plus ancien, curseur signé (propriétaire, S24).
// `allowLocked` : permise quand l'espace est verrouillé (SECURITY_NOTES §2.5).
import { listCreditLedger } from '@pubeka/core';
import { api } from '../../../../../../../server/http/routes';
import { ledgerQuery } from '../../../../billing/schemas';
import { cursorCodec } from '../../../../campaigns/services';

export const GET = api(
  { auth: 'member', roles: ['owner'], allowLocked: true, rateLimit: 'read', query: ledgerQuery },
  async (ctx, { query }) => ({
    status: 200,
    body: await listCreditLedger(ctx, { limit: query.limit, cursor: query.cursor }, cursorCodec()),
  }),
);
