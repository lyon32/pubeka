// Paiement SasPay (S25, migration 0034) : appels aux fonctions SQL protégées. Serveur uniquement (service_role).
// Toute décision d'argent se prend dans `confirmPayment` (une fonction SQL, sous le verrou de l'espace). L'heure est un paramètre.
import type { ServiceClient } from './client';
import type { Database } from './database.types';
import { toAppError, unwrap } from './errors';

export type PaymentPurpose = Database['public']['Enums']['payment_purpose'];
export type PaymentStatus = Database['public']['Enums']['payment_status'];

/** Le type généré ignore que la base rend parfois null. */
function orNull<T>(value: T | null | undefined): T | null {
  return value ?? null;
}

export type ReserveCheckoutOutcome = 'created' | 'existing' | 'replace' | 'refused';
const RESERVE_OUTCOMES: readonly string[] = ['created', 'existing', 'replace', 'refused'];
function isReserveOutcome(v: string): v is ReserveCheckoutOutcome {
  return RESERVE_OUTCOMES.includes(v);
}

export interface CheckoutReservation {
  /** `created` : à envoyer à SasPay puis `attachCheckout`. `existing` : même demande (adresse nulle = session en cours de création).
   *  `replace` : `paymentId` est l'ANCIENNE demande, à annuler chez SasPay puis `expirePayment`, puis redemander. */
  outcome: ReserveCheckoutOutcome;
  /** Seulement si `refused` : workspace_not_found, key_conflict, invalid_plan, invalid_credits, amount_mismatch, period_in_progress, upgrade_period_too_long, no_subscription, not_higher_plan, invalid_pages, invalid_members. */
  reason: string | null;
  paymentId: string | null;
  status: PaymentStatus | null;
  checkoutId: string | null;
  checkoutUrl: string | null;
  checkoutExpiresAt: string | null;
}

/** Réserve la session de paiement d'un espace (une seule en attente par objet). Le montant est recalculé par la base. */
export async function reserveCheckout(
  svc: ServiceClient,
  args: {
    workspaceId: string;
    purpose: PaymentPurpose;
    amountXaf: number;
    idempotencyKey: string;
    at: string;
    planCode?: string;
    creditsQty?: number;
    /** Choix du client (formule demandée seulement) : Pages et membres gardés. Jamais décidé par le serveur. */
    keepPageIds?: readonly string[];
    keepMemberIds?: readonly string[];
  },
): Promise<CheckoutReservation> {
  const rows = unwrap(
    await svc.rpc('reserve_checkout', {
      p_workspace: args.workspaceId,
      p_purpose: args.purpose,
      p_amount_xaf: args.amountXaf,
      p_idempotency_key: args.idempotencyKey,
      p_at: args.at,
      ...(args.planCode === undefined ? {} : { p_plan_code: args.planCode }),
      ...(args.creditsQty === undefined ? {} : { p_credits_qty: args.creditsQty }),
      ...(args.keepPageIds === undefined ? {} : { p_keep_pages: [...args.keepPageIds] }),
      ...(args.keepMemberIds === undefined ? {} : { p_keep_members: [...args.keepMemberIds] }),
    }),
  );
  const row = rows[0];
  if (row === undefined || !isReserveOutcome(row.outcome))
    throw toAppError({ message: 'Réponse inattendue de reserve_checkout' });
  return {
    outcome: row.outcome,
    reason: orNull<string>(row.reason),
    paymentId: orNull<string>(row.payment_id),
    status: orNull<PaymentStatus>(row.payment_status),
    checkoutId: orNull<string>(row.checkout_id),
    checkoutUrl: orNull<string>(row.checkout_url),
    checkoutExpiresAt: orNull<string>(row.checkout_expires_at),
  };
}

/** Attache l'identifiant et l'adresse de la session SasPay. `false` : la demande n'est plus en attente ou porte une autre session. */
export async function attachCheckout(
  svc: ServiceClient,
  args: { paymentId: string; checkoutId: string; checkoutUrl: string; expiresAt?: string },
): Promise<boolean> {
  return unwrap(
    await svc.rpc('attach_checkout', {
      p_payment: args.paymentId,
      p_checkout_id: args.checkoutId,
      p_checkout_url: args.checkoutUrl,
      ...(args.expiresAt === undefined ? {} : { p_expires_at: args.expiresAt }),
    }),
  );
}

/** en attente → échoué. `true` si la ligne a changé. Un paiement échoué ou expiré peut encore être confirmé si l'argent arrive. */
export async function failPayment(
  svc: ServiceClient,
  paymentId: string,
  at: string,
): Promise<boolean> {
  return unwrap(await svc.rpc('fail_payment', { p_payment: paymentId, p_at: at }));
}

/** en attente → expiré. `true` si la ligne a changé. */
export async function expirePayment(
  svc: ServiceClient,
  paymentId: string,
  at: string,
): Promise<boolean> {
  return unwrap(await svc.rpc('expire_payment', { p_payment: paymentId, p_at: at }));
}

export interface PaymentToReview {
  paymentId: string;
  workspaceId: string;
  /** Nul : le serveur a planté avant `attachCheckout` ; à expirer. */
  checkoutId: string | null;
  checkoutExpiresAt: string | null;
  createdAt: string;
}

/**
 * Paiements en attente créés et non relus depuis `before`, au plus `limit` (1 à 1000) : jamais relus d'abord, puis les relus le plus
 * anciennement. Une ligne relue (`markPaymentChecked`) passe derrière toutes les autres : un lot borné n'en affame aucune.
 */
export async function paymentsToReview(
  svc: ServiceClient,
  args: { before: string; limit: number },
): Promise<PaymentToReview[]> {
  const rows = unwrap(
    await svc.rpc('payments_to_review', {
      p_before: args.before,
      p_limit: args.limit,
    }),
  );
  return rows.map((r) => ({
    paymentId: r.id,
    workspaceId: r.workspace_id,
    checkoutId: orNull<string>(r.provider_checkout_id),
    checkoutExpiresAt: orNull<string>(r.checkout_expires_at),
    createdAt: r.created_at,
  }));
}

/** Note la relecture chez SasPay. */
export async function markPaymentChecked(
  svc: ServiceClient,
  paymentId: string,
  at: string,
): Promise<boolean> {
  return unwrap(await svc.rpc('mark_payment_checked', { p_payment: paymentId, p_at: at }));
}

/** `true` seulement la première fois pour cette nature : c'est celui qui reçoit `true` qui envoie le reçu ou l'alerte. */
export async function markPaymentNotified(
  svc: ServiceClient,
  paymentId: string,
  kind: 'receipt' | 'alert',
  at: string,
): Promise<boolean> {
  return unwrap(
    await svc.rpc('mark_payment_notified', { p_payment: paymentId, p_kind: kind, p_at: at }),
  );
}

export type ConfirmOutcome = 'applied' | 'already_succeeded' | 'manual' | 'not_found';
const CONFIRM_OUTCOMES: readonly string[] = ['applied', 'already_succeeded', 'manual', 'not_found'];
function isConfirmOutcome(v: string): v is ConfirmOutcome {
  return CONFIRM_OUTCOMES.includes(v);
}
export type ConfirmEffect = 'subscribed' | 'upgraded' | 'credits_purchased' | 'none';
const CONFIRM_EFFECTS: readonly string[] = ['subscribed', 'upgraded', 'credits_purchased', 'none'];
function isConfirmEffect(v: string): v is ConfirmEffect {
  return CONFIRM_EFFECTS.includes(v);
}

export interface PaymentConfirmation {
  outcome: ConfirmOutcome;
  /** Vrai au premier passage seulement (c'est lui qui envoie le reçu ou l'alerte). */
  changed: boolean;
  /** Si `manual` : workspace_missing, currency_mismatch, amount_mismatch, debited_invalid, transaction_mismatch, transaction_already_used,
   *  period_in_progress, upgrade_period_too_long, upgrade_without_subscription, upgrade_after_period_end, upgrade_stale, upgrade_not_higher. */
  reason: string | null;
  workspaceId: string | null;
  status: PaymentStatus | null;
  effect: ConfirmEffect;
  planCode: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  creditsAdded: number;
  /** Formule payée seulement. `applied` : Pages non gardées désactivées ; `choice_missing` : l'espace reste au-dessus de la limite. */
  pagesStatus: ChoiceStatus;
  /** Pages désactivées par ce paiement (rejeu : les mêmes) : leurs publicités vivantes sont à mettre en pause. */
  pagesDeactivated: string[];
  membersStatus: ChoiceStatus;
  /** Membres retirés par ce paiement (rejeu : les mêmes), comme un retrait normal. */
  membersRemoved: string[];
}

export type ChoiceStatus = 'not_needed' | 'applied' | 'choice_missing';
const CHOICE_STATUSES: readonly string[] = ['not_needed', 'applied', 'choice_missing'];
function isChoiceStatus(v: string): v is ChoiceStatus {
  return CHOICE_STATUSES.includes(v);
}

/**
 * LA décision d'argent : confirme un paiement relu chez SasPay (`verify`), jamais d'après le corps d'un webhook. Rejouable sans second
 * effet ; possible depuis en attente, expiré et échoué. Montants en francs CFA entiers, devise relue.
 */
export async function confirmPayment(
  svc: ServiceClient,
  args: {
    paymentId: string;
    transactionId: string;
    requestedAmount: number;
    currency: string;
    debitedAmount: number;
    at: string;
    feeMode?: 'ADD_ON' | 'DEDUCTED';
    method?: string;
  },
): Promise<PaymentConfirmation> {
  const rows = unwrap(
    await svc.rpc('confirm_payment', {
      p_payment: args.paymentId,
      p_transaction_id: args.transactionId,
      p_requested_amount: args.requestedAmount,
      p_currency: args.currency,
      p_debited_amount: args.debitedAmount,
      p_at: args.at,
      ...(args.feeMode === undefined ? {} : { p_fee_mode: args.feeMode }),
      ...(args.method === undefined ? {} : { p_method: args.method }),
    }),
  );
  const row = rows[0];
  if (
    row === undefined ||
    !isConfirmOutcome(row.outcome) ||
    !isConfirmEffect(row.effect) ||
    !isChoiceStatus(row.pages_status) ||
    !isChoiceStatus(row.members_status)
  )
    throw toAppError({ message: 'Réponse inattendue de confirm_payment' });
  return {
    outcome: row.outcome,
    changed: row.changed,
    reason: orNull<string>(row.reason),
    workspaceId: orNull<string>(row.workspace_id),
    status: orNull<PaymentStatus>(row.payment_status),
    effect: row.effect,
    planCode: orNull<string>(row.plan_code),
    periodStart: orNull<string>(row.period_start),
    periodEnd: orNull<string>(row.period_end),
    creditsAdded: row.credits_added,
    pagesStatus: row.pages_status,
    pagesDeactivated: row.pages_deactivated,
    membersStatus: row.members_status,
    membersRemoved: row.members_removed,
  };
}

export interface SaspayWebhookReceipt {
  id: string;
  state: 'received' | 'processed' | 'failed';
  isNew: boolean;
}

/** Réception durable d'un webhook (empreinte du corps, jamais le corps ni le numéro de téléphone). `processed` : rien à refaire. */
export async function recordSaspayWebhook(
  svc: ServiceClient,
  args: {
    bodySha256: string;
    event: string;
    at: string;
    transactionId?: string;
    reference?: string;
  },
): Promise<SaspayWebhookReceipt> {
  const rows = unwrap(
    await svc.rpc('record_saspay_webhook', {
      p_body_sha256: args.bodySha256,
      p_event: args.event,
      p_at: args.at,
      ...(args.transactionId === undefined ? {} : { p_transaction_id: args.transactionId }),
      ...(args.reference === undefined ? {} : { p_reference: args.reference }),
    }),
  );
  const row = rows[0];
  const state = row?.state;
  if (row === undefined || (state !== 'received' && state !== 'processed' && state !== 'failed'))
    throw toAppError({ message: 'Réponse inattendue de record_saspay_webhook' });
  return { id: row.id, state, isNew: row.is_new };
}

/** Clôt un traitement : `ok` → processed ; sinon failed (à retraiter). `false` si déjà traité ou inconnu. */
export async function finishSaspayWebhook(
  svc: ServiceClient,
  args: { id: string; ok: boolean; at: string; error?: string },
): Promise<boolean> {
  return unwrap(
    await svc.rpc('finish_saspay_webhook', {
      p_id: args.id,
      p_ok: args.ok,
      p_at: args.at,
      ...(args.error === undefined ? {} : { p_error: args.error }),
    }),
  );
}

export interface SaspayWebhookToRetry {
  id: string;
  event: string;
  transactionId: string | null;
  reference: string | null;
  attempts: number;
}

/** Webhooks reçus ou échoués, reçus avant `before`, au plus `limit` (1 à 1000) : les moins essayés d'abord. */
export async function saspayWebhooksToRetry(
  svc: ServiceClient,
  args: { before: string; limit: number },
): Promise<SaspayWebhookToRetry[]> {
  const rows = unwrap(
    await svc.rpc('saspay_webhooks_to_retry', {
      p_before: args.before,
      p_limit: args.limit,
    }),
  );
  return rows.map((r) => ({
    id: r.id,
    event: r.event,
    transactionId: orNull<string>(r.transaction_id),
    reference: orNull<string>(r.reference),
    attempts: r.attempts,
  }));
}
