// Envoi du reçu et de l'alerte d'un paiement (S25, EC-PAY-12). Règle : ENVOYER, puis MARQUER. Un arrêt du serveur ou une panne d'e-mail
// entre les deux laisse le paiement « non notifié » : la tâche planifiée reprend, et le message repart avec la MÊME clé d'idempotence
// (par paiement et par nature) : le fournisseur d'e-mail n'envoie pas deux fois pendant 24 h
// (Resend, en-tête Idempotency-Key : https://resend.com/docs/api-reference/emails/send-email). Un échec d'envoi n'annule jamais une
// activation et ne fait jamais échouer un webhook : il est journalisé (identifiants seulement) et repris.
import { markPaymentNotified } from '@pubeka/db';
import { createLogger } from '@pubeka/shared';
import type { ServiceCtx } from '../context';
import type { ReviewDeps } from './payment-deps';

const logger = createLogger({ base: { module: 'payments' } });

/** Motif (avant le premier « : ») que la base écrit dans `review_reason`. */
export function reasonCode(reviewReason: string | null): string {
  return reviewReason?.split(':')[0] ?? 'unknown';
}

export type PaymentNotice =
  | { kind: 'receipt'; paymentId: string; workspaceId: string }
  | { kind: 'alert'; paymentId: string; workspaceId: string; reason: string };

/** `true` : le message est parti et marqué. `false` : à reprendre (rien n'est levé). */
export async function deliverPaymentNotice(
  ctx: ServiceCtx,
  deps: Pick<ReviewDeps, 'sendReceipt' | 'sendAlert'>,
  notice: PaymentNotice,
): Promise<boolean> {
  try {
    if (notice.kind === 'receipt') {
      await deps.sendReceipt({ paymentId: notice.paymentId, workspaceId: notice.workspaceId });
    } else {
      await deps.sendAlert({
        paymentId: notice.paymentId,
        workspaceId: notice.workspaceId,
        reason: notice.reason,
        notifyCustomer: notice.reason === 'upgrade_after_period_end',
      });
    }
  } catch (error) {
    logger.error('Envoi du reçu ou de l’alerte échoué, la tâche planifiée le reprendra', {
      requestId: ctx.requestId,
      paymentId: notice.paymentId,
      kind: notice.kind,
      err: error,
    });
    return false;
  }
  try {
    await markPaymentNotified(ctx.svc, notice.paymentId, notice.kind, ctx.now().toISOString());
  } catch (error) {
    // Parti mais non marqué : il repartira, avec la même clé d'idempotence.
    logger.warn('Message parti mais non marqué, il sera renvoyé avec la même clé', {
      requestId: ctx.requestId,
      paymentId: notice.paymentId,
      kind: notice.kind,
      err: error,
    });
    return false;
  }
  return true;
}
