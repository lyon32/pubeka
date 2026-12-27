// Relecture et confirmation d'un paiement SasPay (S25, TR-PAY-05). Le webhook n'est qu'un signal : on relit la SESSION chez SasPay, puis la
// TRANSACTION (`verify`), et la décision d'argent se prend dans UNE fonction SQL (`confirm_payment`) avec les valeurs relues. Rien n'est
// jamais cru d'un corps de webhook. Rejouable : un paiement déjà confirmé ne produit aucun second effet.
import { SaspayError, type VerifiedTransaction } from '@pubeka/billing';
import { AppError } from '@pubeka/contracts';
import {
  confirmPayment,
  expirePayment,
  failPayment,
  markPaymentChecked,
  unwrap,
  type ConfirmEffect,
} from '@pubeka/db';
import { createLogger } from '@pubeka/shared';
import type { ServiceCtx } from '../context';
import type { ReviewDeps } from './payment-deps';
import { deliverPaymentNotice, reasonCode } from './payment-notices';

const logger = createLogger({ base: { module: 'payments' } });

export type PaymentReview =
  /** Le paiement est réglé (activé) ou en revue manuelle (argent reçu, rien d'activé). */
  | {
      state: 'settled';
      outcome: 'applied' | 'already_succeeded' | 'manual';
      reason: string | null;
      effect: ConfirmEffect;
    }
  /**
   * Pas encore payé. `attempt_failed` : un essai a échoué mais la session reste ouverte (le client réessaie sur place) : le paiement
   * n'est PAS fermé. `in_progress` : un paiement mobile attend la validation du client. `no_session` : aucune session SasPay (création
   * en cours ou interrompue).
   */
  | { state: 'open'; detail: 'waiting' | 'in_progress' | 'attempt_failed' | 'no_session' }
  /** La session est expirée ou annulée sans paiement : la ligne est fermée (elle peut encore être confirmée si l'argent arrive). */
  | { state: 'closed'; detail: 'expired' | 'cancelled' }
  /** SasPay se contredit (session payée, transaction non réussie) : rien n'est confirmé, à relire plus tard. */
  | { state: 'inconsistent' }
  | { state: 'not_found' };

/** Une panne ou un refus de SasPay devient `payment_provider_error` (502), sans clé ni corps de réponse. */
export function providerError(error: unknown): AppError {
  if (error instanceof SaspayError) {
    return new AppError('payment_provider_error', {
      meta: { reason: error.kind === 'config' ? 'unavailable' : error.kind },
      cause: error,
    });
  }
  return new AppError('internal_error', { cause: error });
}

export async function onPaymentConfirmed(
  ctx: ServiceCtx,
  deps: ReviewDeps,
  paymentId: string,
): Promise<PaymentReview> {
  const { svc } = ctx;
  const at = ctx.now().toISOString();
  const rows = unwrap(
    await svc
      .from('payments')
      .select(
        'id, status, workspace_id, provider_checkout_id, review_reason, receipt_sent_at, alert_sent_at',
      )
      .eq('id', paymentId)
      .limit(1),
  );
  const pay = rows[0];
  if (pay === undefined) return { state: 'not_found' };
  if (pay.status === 'succeeded') {
    // Déjà réglé : on ne relit rien chez SasPay, mais un reçu pas encore parti repart (reprise après un arrêt ou une panne d'e-mail).
    if (pay.receipt_sent_at === null) {
      await deliverPaymentNotice(ctx, deps, {
        kind: 'receipt',
        paymentId,
        workspaceId: pay.workspace_id,
      });
    }
    return { state: 'settled', outcome: 'already_succeeded', reason: null, effect: 'none' };
  }
  if (pay.status === 'manual') {
    const reason = reasonCode(pay.review_reason);
    if (pay.alert_sent_at === null) {
      await deliverPaymentNotice(ctx, deps, {
        kind: 'alert',
        paymentId,
        workspaceId: pay.workspace_id,
        reason,
      });
    }
    return { state: 'settled', outcome: 'manual', reason, effect: 'none' };
  }
  if (pay.provider_checkout_id === null) return { state: 'open', detail: 'no_session' };

  let session;
  let verified: VerifiedTransaction | undefined;
  try {
    session = await deps.saspay.getCheckoutStatus(pay.provider_checkout_id);
    // La transaction est TOUJOURS relue dès que la session est payée : `verify` fait foi, pas le statut résumé de la session.
    if (session.status === 'PAID' && session.transactionId !== null) {
      verified = await deps.saspay.verifyTransaction(session.transactionId);
    }
  } catch (error) {
    throw providerError(error);
  }
  await markPaymentChecked(svc, paymentId, at);

  if (session.status === 'EXPIRED') {
    await expirePayment(svc, paymentId, at);
    return { state: 'closed', detail: 'expired' };
  }
  if (session.status === 'CANCELLED') {
    await failPayment(svc, paymentId, at);
    return { state: 'closed', detail: 'cancelled' };
  }
  if (session.status === 'PENDING') {
    // Un essai échoué dans une session encore ouverte ne ferme pas le paiement : le client peut réessayer sur place.
    const detail =
      session.transactionStatus === 'PENDING'
        ? 'in_progress'
        : session.transactionStatus === null
          ? 'waiting'
          : 'attempt_failed';
    return { state: 'open', detail };
  }
  // Session payée : on ne confirme que si la transaction relue est un SUCCESS de la même transaction.
  if (verified?.status !== 'SUCCESS' || verified.transactionId !== session.transactionId) {
    return { state: 'inconsistent' };
  }
  if (verified.feeChargeMode !== 'ADD_ON' || verified.debitedAmount === verified.requestedAmount) {
    // Le compte SasPay a ignoré `ADD_ON` : le client a payé le prix, sans frais. On active quand même (le paiement est valide).
    logger.warn('Frais à la charge du client ignorés par SasPay : le prix seul a été débité', {
      paymentId,
      feeChargeMode: verified.feeChargeMode,
    });
  }
  const confirmation = await confirmPayment(svc, {
    paymentId,
    transactionId: verified.transactionId,
    requestedAmount: verified.requestedAmount,
    currency: verified.currency,
    debitedAmount: verified.debitedAmount,
    at,
    ...(verified.feeChargeMode === null ? {} : { feeMode: verified.feeChargeMode }),
  });
  if (confirmation.outcome === 'not_found') return { state: 'not_found' };

  // Seul le premier passage (`changed`) envoie ; un rejeu (`already_succeeded`) n'envoie rien ici : si le message n'est pas parti,
  // la tâche planifiée le reprend. L'envoi précède le marquage et ne fait jamais échouer la confirmation.
  if (confirmation.changed) {
    if (confirmation.outcome === 'manual') {
      await deliverPaymentNotice(ctx, deps, {
        kind: 'alert',
        paymentId,
        workspaceId: pay.workspace_id,
        reason: confirmation.reason ?? 'unknown',
      });
    } else if (confirmation.outcome === 'applied') {
      await deliverPaymentNotice(ctx, deps, {
        kind: 'receipt',
        paymentId,
        workspaceId: pay.workspace_id,
      });
    }
  }
  return {
    state: 'settled',
    outcome: confirmation.outcome,
    reason: confirmation.reason,
    effect: confirmation.effect,
  };
}
