// POST /api/v1/workspaces/{workspaceId}/billing/trial : le propriétaire démarre son essai, une fois par compte (S24, EC-PAY-13).
// Corps `{}` strict. Rejeu pendant l'essai : 200 avec la même facturation, sans second effet : pas d'Idempotency-Key nécessaire.
import { startWorkspaceTrial } from '@pubeka/core';
import { api } from '../../../../../../../server/http/routes';
import { emptyBodySchema } from '../../../../campaigns/schemas';

export const POST = api(
  { auth: 'member', roles: ['owner'], writable: true, rateLimit: 'write', body: emptyBodySchema },
  async (ctx) => ({ status: 200, body: await startWorkspaceTrial(ctx) }),
);
