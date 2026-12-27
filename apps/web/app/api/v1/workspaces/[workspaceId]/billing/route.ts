// GET /api/v1/workspaces/{workspaceId}/billing : abonnement, essai, crédits, quotas, formules et prix (propriétaire, S24).
// `allowLocked` : permise même quand l'espace est verrouillé, c'est l'écran qui permet de s'abonner (SECURITY_NOTES §2.5).
import { getBilling } from '@pubeka/core';
import { api } from '../../../../../../server/http/routes';

export const GET = api(
  { auth: 'member', roles: ['owner'], allowLocked: true, rateLimit: 'read' },
  async (ctx) => ({ status: 200, body: await getBilling(ctx) }),
);
