// Modèle de vue des paiements (S25) : fonctions pures, sans React. Les montants viennent du serveur ; ici on choisit seulement les mots.
import { ApiError, ApiTimeoutError, isPageLost } from '../../lib/api';
import { UnsafeCheckoutUrlError, type Payment, type PaymentStatus } from './api';

/** Quantités proposées d'un clic (APPFLOW §15.3) ; la saisie libre va de 1 à 1 000 (contrat `CheckoutRequest`). */
export const CREDIT_PRESETS = [1, 5, 10, 20] as const;
export const CREDITS_MIN = 1;
export const CREDITS_MAX = 1000;

/** « 12 » → 12 ; vide, décimal, négatif ou trop grand → null (jamais de quantité devinée). */
export function parseCreditsQty(text: string): number | null {
  if (!/^\d{1,4}$/.test(text.trim())) return null;
  const value = Number(text.trim());
  return value >= CREDITS_MIN && value <= CREDITS_MAX ? value : null;
}

/** Les motifs de refus d'un paiement que le serveur nomme (`409 conflict`, `meta.reason`), chacun avec son message. */
export const CHECKOUT_REASONS = [
  'period_in_progress',
  'upgrade_period_too_long',
  'no_subscription',
  'not_higher_plan',
  'payment_not_pending',
  'checkout_expired',
  'payment_in_progress',
] as const;
export type CheckoutReason = (typeof CHECKOUT_REASONS)[number];

export type CheckoutErrorKind =
  | CheckoutReason
  | 'conflict'
  /** 409 `page_lost` : une Page gardée a été perdue chez Meta ; la liste est relue. */
  | 'page_lost'
  /** 402 : l'espace a plus de Pages ou de membres que la formule visée, et aucun choix n'est arrivé (données périmées). */
  | 'choice_required'
  /** 400 : le choix envoyé n'est plus valable (une Page ou une personne a changé). */
  | 'choice_invalid'
  | 'provider'
  | 'network'
  /** Aucune réponse dans le délai : le paiement a peut-être été créé ; on réessaie avec la MÊME clé, jamais une nouvelle demande. */
  | 'no_answer'
  | 'link'
  | 'forbidden'
  | 'suspended'
  | 'too_many'
  | 'unknown';

function reasonOf(error: ApiError): CheckoutReason | null {
  const reason: unknown = error.problem?.meta?.reason;
  return CHECKOUT_REASONS.find((known) => known === reason) ?? null;
}

/** Quelle phrase dire pour une erreur de paiement. Une coupure (aucune réponse) se réessaie avec la MÊME demande. */
export function checkoutErrorKind(error: unknown): CheckoutErrorKind {
  if (error instanceof UnsafeCheckoutUrlError) return 'link';
  if (error instanceof ApiTimeoutError) return 'no_answer';
  if (!(error instanceof ApiError)) return 'network';
  if (error.code === 'workspace_suspended') return 'suspended';
  if (error.status === 402 && error.problem?.meta?.reason === 'choice_required') {
    return 'choice_required';
  }
  if (
    error.status === 400 &&
    (error.problem?.errors ?? []).some(
      (issue) => issue.field === 'keep_page_ids' || issue.field === 'keep_member_ids',
    )
  ) {
    return 'choice_invalid';
  }
  if (isPageLost(error)) return 'page_lost';
  if (error.status === 409) return reasonOf(error) ?? 'conflict';
  if (error.status === 502) return 'provider';
  if (error.status === 403) return 'forbidden';
  if (error.status === 429) return 'too_many';
  return 'unknown';
}

/** Ces erreurs se réparent en réessayant la même demande ; les autres demandent de changer quelque chose. */
export function isRetryable(kind: CheckoutErrorKind): boolean {
  return (
    kind === 'network' ||
    kind === 'no_answer' ||
    kind === 'provider' ||
    kind === 'link' ||
    kind === 'too_many'
  );
}

/** Le même mot partout : un état d'un paiement et sa teinte (jamais la couleur seule). */
export function statusTone(status: PaymentStatus): 'success' | 'warn' | 'error' | 'neutral' {
  switch (status) {
    case 'succeeded':
      return 'success';
    case 'pending':
    case 'manual':
      return 'warn';
    case 'failed':
      return 'error';
    case 'expired':
      return 'neutral';
  }
}

/** Référence courte à donner au support : le début de l'identifiant du paiement. */
export function referenceOf(payment: Pick<Payment, 'id'>): string {
  return payment.id.replaceAll('-', '').slice(0, 8).toUpperCase();
}

/** Identifiant lu dans l'adresse : un UUID, sinon rien (aucun appel inutile). */
export function parsePaymentId(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw) ? raw : null;
}
