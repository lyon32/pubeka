// POST /api/v1/workspaces/{workspaceId}/checkout : une session de paiement SasPay (propriétaire, S25, TR-SEC-05, EC-PAY-01/02).
// `Idempotency-Key` obligatoire (rejeu : même réponse, `Idempotent-Replayed`) ; 201 session créée, 200 une session de cette demande existait.
// Le corps dit QUOI payer, jamais combien : le prix est calculé par le serveur et recalculé par la base. Permise en lecture seule, en grâce
// et VERROUILLÉ (le client doit pouvoir payer), refusée en suspension (`writable: 'not_suspended'`, SECURITY_NOTES §2.1).
import { checkoutRequestSchema, createCheckout } from '@pubeka/core';
import { api } from '../../../../../../server/http/routes';
import { paymentDeps } from '../../../billing/payment-services';

export const POST = api(
  {
    auth: 'member',
    roles: ['owner'],
    writable: 'not_suspended',
    idempotent: true,
    rateLimit: 'write',
    body: checkoutRequestSchema,
  },
  async (ctx, { body, headers }) => {
    // `api()` a déjà exigé un UUID dans l'en-tête.
    const key = headers.get('idempotency-key') ?? '';
    const { created, checkout } = await createCheckout(ctx, paymentDeps(ctx.svc), body, key);
    return { status: created ? 201 : 200, body: checkout };
  },
);
