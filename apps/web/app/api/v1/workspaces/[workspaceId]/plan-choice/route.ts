// GET /api/v1/workspaces/{workspaceId}/plan-choice : les Pages actives et les membres, pour choisir ce qu'on garde avant de payer une formule
// plus petite (propriétaire). `allowLocked` : permise même quand l'espace est verrouillé, c'est là qu'on paie ; `GET /pages` et `GET /members` restent fermées.
import { getPlanChoice } from '@pubeka/core';
import { api } from '../../../../../../server/http/routes';

export const GET = api(
  { auth: 'member', roles: ['owner'], allowLocked: true, rateLimit: 'read' },
  async (ctx) => ({ status: 200, body: await getPlanChoice(ctx) }),
);
