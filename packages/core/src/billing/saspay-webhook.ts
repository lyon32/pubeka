// Webhook SasPay (S25, TR-PAY-05, EC-PAY-03). Le corps est un SIGNAL : il ne porte ni identifiant de session ni metadata (documentation
// SasPay) et son montant n'est jamais cru. Après la signature (vérifiée par la route, sur le corps brut), on enregistre la réception de
// façon durable (empreinte du corps seulement : jamais de numéro de téléphone), puis on retrouve le paiement :
//   1. la transaction est déjà liée à un paiement → on le relit ;
//   2. sinon les paiements récents du même montant, dont les SESSIONS sont relues chez SasPay : celle qui porte cette transaction est confirmée.
// Introuvable ou budget épuisé : la réception reste à reprendre par la tâche planifiée, réponse 200. Panne : la réception reste à
// reprendre ET l'erreur remonte pour que SasPay réessaie (5 envois, jusqu'à 2 h).
import { createHash } from 'node:crypto';
import type { SaspayWebhookSignal } from '@pubeka/billing';
import { AppError } from '@pubeka/contracts';
import { finishSaspayWebhook, recordSaspayWebhook, unwrap } from '@pubeka/db';
import type { ServiceCtx } from '../context';
import { onPaymentConfirmed, providerError } from './on-payment-confirmed';
import type { ReviewDeps } from './payment-deps';

/** Le seul événement qui peut activer quelque chose. `webhook.test` et tout autre événement : 200 sans effet. */
export const SUCCESS_EVENT = 'transaction.success';
/** Fenêtre de recherche d'un paiement (la session vit 24 h au plus ; la tâche relit les fermés 72 h). */
export const CANDIDATE_WINDOW_MS = 72 * 3_600_000;
/** Sessions relues par le webhook (SasPay attend 15 s au plus, la cible est 2 s) ; la tâche en relit davantage. */
export const WEBHOOK_CANDIDATES = 8;
export const SWEEP_CANDIDATES = 40;

export type WebhookResult =
  | { status: 'ignored' }
  | { status: 'duplicate' }
  | { status: 'processed' }
  | { status: 'deferred' };

type Found = 'processed' | 'deferred';

/** Sessions déjà lues pendant une passe de la tâche (par identifiant de session) : une session n'est lue qu'une fois pour tous les webhooks. */
export type StatusCache = Map<string, ReturnType<ReviewDeps['saspay']['getCheckoutStatus']>>;

/**
 * Retrouve le paiement d'une transaction et le relit chez SasPay. `processed` : au moins un paiement a été relu à cause de ce signal.
 * `deferred` : introuvable (ou budget épuisé), à reprendre. Lève une erreur de SasPay si rien n'a pu être lu.
 */
export async function resolveAndReview(
  ctx: ServiceCtx,
  deps: ReviewDeps,
  signal: { transactionId?: string; amountXaf?: number },
  budget: number,
  cache?: StatusCache,
): Promise<Found> {
  const { svc } = ctx;
  if (signal.transactionId !== undefined) {
    const linked = unwrap(
      await svc
        .from('payments')
        .select('id')
        .eq('provider_payment_id', signal.transactionId)
        .limit(1),
    );
    const known = linked[0];
    if (known !== undefined) {
      await onPaymentConfirmed(ctx, deps, known.id);
      return 'processed';
    }
  }
  const since = new Date(ctx.now().getTime() - CANDIDATE_WINDOW_MS).toISOString();
  const base = svc
    .from('payments')
    .select('id, provider_checkout_id')
    .in('status', ['pending', 'expired', 'failed'])
    .not('provider_checkout_id', 'is', null)
    .gte('created_at', since);
  const rows = unwrap(
    await (signal.amountXaf === undefined ? base : base.eq('amount_xaf', signal.amountXaf))
      .order('created_at', { ascending: false })
      .limit(budget),
  );
  // La lecture exclut déjà les lignes sans session (`not … is null`) : le type est restreint en conséquence.
  const candidates = rows.map((row) => ({ id: row.id, checkoutId: row.provider_checkout_id }));
  const readings = await Promise.allSettled(
    candidates.map((c) => {
      const known = cache?.get(c.checkoutId);
      if (known !== undefined) return known;
      const reading = deps.saspay.getCheckoutStatus(c.checkoutId);
      cache?.set(c.checkoutId, reading);
      return reading;
    }),
  );
  let matched = false;
  let failure: unknown;
  for (const [index, reading] of readings.entries()) {
    const candidate = candidates[index];
    if (candidate === undefined) continue;
    if (reading.status === 'rejected') {
      failure ??= reading.reason;
      continue;
    }
    const { status, transactionId } = reading.value;
    const theirs = signal.transactionId === undefined || transactionId === signal.transactionId;
    if (status === 'PAID' && transactionId !== null && theirs) {
      await onPaymentConfirmed(ctx, deps, candidate.id);
      matched = true;
    }
  }
  if (matched) return 'processed';
  if (failure !== undefined) throw providerError(failure);
  return 'deferred';
}

function errorCode(error: unknown): string {
  if (error instanceof AppError) {
    const reason = error.opts.meta?.reason;
    return typeof reason === 'string' ? `${error.code}:${reason}` : error.code;
  }
  return 'internal_error';
}

/** Clôt la réception sans jamais masquer l'erreur d'origine. */
async function finish(ctx: ServiceCtx, id: string, ok: boolean, error?: string): Promise<void> {
  try {
    await finishSaspayWebhook(ctx.svc, {
      id,
      ok,
      at: ctx.now().toISOString(),
      ...(error === undefined ? {} : { error }),
    });
  } catch {
    // La réception reste « reçue » : la tâche la reprendra.
  }
}

export async function receiveSaspayWebhook(
  ctx: ServiceCtx,
  deps: ReviewDeps,
  rawBody: string,
  signal: SaspayWebhookSignal,
): Promise<WebhookResult> {
  if (signal.event !== SUCCESS_EVENT) return { status: 'ignored' };
  const receipt = await recordSaspayWebhook(ctx.svc, {
    bodySha256: createHash('sha256').update(rawBody, 'utf8').digest('hex'),
    event: signal.event,
    at: ctx.now().toISOString(),
    ...(signal.transactionId === undefined ? {} : { transactionId: signal.transactionId }),
    ...(signal.reference === undefined ? {} : { reference: signal.reference }),
  });
  if (receipt.state === 'processed') return { status: 'duplicate' };
  let found: Found;
  try {
    found = await resolveAndReview(ctx, deps, signal, WEBHOOK_CANDIDATES);
  } catch (error) {
    await finish(ctx, receipt.id, false, errorCode(error));
    throw error;
  }
  if (found === 'deferred') {
    await finish(ctx, receipt.id, false, 'no_candidate');
    return { status: 'deferred' };
  }
  await finish(ctx, receipt.id, true);
  return { status: 'processed' };
}
