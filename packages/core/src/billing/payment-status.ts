// GET /workspaces/{ws}/payments/{id} : l'état d'un paiement pour l'écran « Paiement en cours de vérification » (S25). Tant que le paiement
// est en attente, la lecture relit chez SasPay AU PLUS UNE FOIS TOUTES LES 15 SECONDES par paiement : l'écran peut interroger sans
// saturer les 300 requêtes par minute du compte SasPay (3 clients qui patientent = environ 24 appels par minute). Le webhook et la tâche
// planifiée restent les chemins normaux ; cette relecture ne fait qu'accélérer l'écran. Une panne de SasPay ne fait jamais échouer la
// lecture : on rend l'état connu, la tentative est notée (elle espace la suivante) et l'écran réessaie.
import { AppError } from '@pubeka/contracts';
import { markPaymentChecked, unwrap } from '@pubeka/db';
import { createLogger } from '@pubeka/shared';
import type { MemberCtx } from '../context';
import { onPaymentConfirmed } from './on-payment-confirmed';
import type { ReviewDeps } from './payment-deps';
import { getPayment, type PaymentView } from './payment-views';

const logger = createLogger({ base: { module: 'payments' } });

export const REREAD_SPACING_MS = 15_000;

export async function readPayment(
  ctx: MemberCtx,
  deps: ReviewDeps,
  paymentId: string,
): Promise<PaymentView> {
  const view = await getPayment(ctx, paymentId);
  if (view.status !== 'pending') return view;
  const rows = unwrap(
    await ctx.svc
      .from('payments')
      .select('last_checked_at, provider_checkout_id')
      .eq('id', paymentId)
      .eq('workspace_id', ctx.workspace.id)
      .limit(1),
  );
  const row = rows[0];
  if (row === undefined || row.provider_checkout_id === null) return view;
  const last = row.last_checked_at === null ? null : Date.parse(row.last_checked_at);
  if (last !== null && ctx.now().getTime() - last < REREAD_SPACING_MS) return view;
  try {
    await onPaymentConfirmed(ctx, deps, paymentId);
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'payment_provider_error') throw error;
    logger.warn('Relecture chez SasPay impossible, l’état connu est rendu', {
      requestId: ctx.requestId,
      paymentId,
    });
    await markPaymentChecked(ctx.svc, paymentId, ctx.now().toISOString());
  }
  return getPayment(ctx, paymentId);
}
