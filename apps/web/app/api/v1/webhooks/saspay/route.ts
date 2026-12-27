// POST /api/v1/webhooks/saspay : événements de paiement SasPay (API_SPEC §12, TR-SEC-04, TR-PAY-05, EC-PAY-03).
//  1. la signature (HMAC-SHA256 de « horodatage.corps brut », 5 minutes au plus) est vérifiée sur le corps BRUT avant toute lecture du JSON ;
//  2. le corps n'est qu'un SIGNAL : on enregistre la réception (empreinte du corps, aucune donnée personnelle), puis on relit la session et la
//     transaction chez SasPay ; rien n'est jamais confirmé d'après le corps ;
//  3. introuvable ou budget épuisé : réception gardée, la tâche `payments.sweep` la reprend, réponse 200 ;
//  4. panne (SasPay, base) : réception gardée ET erreur 5xx : SasPay réessaie (tout de suite, 30 s, 5 min, 30 min, 2 h) ;
//  5. un même corps relivré après un échec est retraité, après un succès il ne fait rien ; `webhook.test` et les événements inconnus : 200.
import { AppError } from '@pubeka/contracts';
import { parseSaspayWebhook, receiveSaspayWebhook, verifySaspayWebhook } from '@pubeka/core';
import { createLogger, getEnv } from '@pubeka/shared';
import { api } from '../../../../../server/http/routes';
import { paymentDeps } from '../../billing/payment-services';

const logger = createLogger({ base: { module: 'webhook-saspay' } });

export const POST = api(
  { auth: 'webhook', provider: 'saspay', rateLimit: 'none' },
  async (ctx, { rawBody, headers }) => {
    const secret = getEnv().SASPAY_WEBHOOK_SECRET;
    if (secret === undefined) {
      // Configuration manquante : on ne confirme rien et SasPay réessaie ; la tâche planifiée rattrape de toute façon.
      logger.error('SASPAY_WEBHOOK_SECRET absent : webhook refusé', { requestId: ctx.requestId });
      throw new AppError('provider_unavailable', { meta: { reason: 'webhook_secret_missing' } });
    }
    // 1. Signature d'abord : rien n'est lu avant.
    const check = verifySaspayWebhook({
      rawBody,
      signature: headers.get('x-webhook-signature') ?? '',
      timestamp: headers.get('x-webhook-timestamp') ?? '',
      secret,
      now: ctx.now(),
    });
    if (!check.valid) throw new AppError('webhook_signature_invalid');
    // 2. Forme : un corps signé mais illisible est journalisé et ignoré (200).
    const signal = parseSaspayWebhook(rawBody);
    if (signal === undefined) {
      logger.warn('Webhook SasPay : corps signé mais illisible, ignoré', {
        requestId: ctx.requestId,
      });
      return { status: 200, body: { status: 'ignored' } };
    }
    // 3. Relecture chez SasPay : une erreur remonte (5xx), la réception reste à reprendre.
    const result = await receiveSaspayWebhook(ctx, paymentDeps(ctx.svc), rawBody, signal);
    if (result.status === 'deferred') {
      logger.info('Webhook SasPay : paiement pas encore trouvé, repris par la tâche planifiée', {
        requestId: ctx.requestId,
      });
    }
    return { status: 200, body: { status: result.status } };
  },
);
