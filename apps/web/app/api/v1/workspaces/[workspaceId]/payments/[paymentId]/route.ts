// GET /api/v1/workspaces/{workspaceId}/payments/{paymentId} : l'état d'un paiement (propriétaire, S25), sondé par l'écran « Paiement en
// cours de vérification ». Tant qu'il est en attente, la lecture relit chez SasPay au plus une fois toutes les 15 secondes (jamais plus :
// 300 requêtes par minute pour tout le compte) ; une panne de SasPay ne fait pas échouer la lecture. Permise verrouillée ou suspendue.
import { readPayment } from '@pubeka/core';
import { api } from '../../../../../../../server/http/routes';
import { paymentDeps } from '../../../../billing/payment-services';

export const GET = api(
  { auth: 'member', roles: ['owner'], allowLocked: true, rateLimit: 'read' },
  async (ctx, { params }) => ({
    status: 200,
    body: await readPayment(ctx, paymentDeps(ctx.svc), params.paymentId ?? ''),
  }),
);
