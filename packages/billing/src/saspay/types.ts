// Port SasPay : ce que le serveur sait demander à SasPay. Le vrai client (`client.ts`) et le faux (`fake-saspay.ts`) le remplissent.
// Documentation : https://docs.saspay.me/api-reference/payments

export type CheckoutSessionStatus = 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELLED';
export type TransactionStatus = 'PENDING' | 'SUCCESS' | 'FAILED' | 'CANCELLED';
export type FeeChargeMode = 'ADD_ON' | 'DEDUCTED';

export interface CreateCheckoutInput {
  /** Francs CFA entiers, jamais un montant du navigateur. */
  readonly amountXaf: number;
  readonly description: string;
  readonly customerEmail: string;
  readonly customerName: string;
  /** Redirection 3 s après un paiement RÉUSSI seulement. */
  readonly returnUrl: string;
  /** Fin de vie de la session (au plus 24 h ; jamais au-delà de la fin de l'abonnement pour une montée). */
  readonly expiresAt?: Date;
  /** Notre identifiant de paiement, en `metadata`, pour retrouver une session orpheline chez SasPay. Aucune donnée personnelle. */
  readonly paymentId?: string;
}

export interface CreatedCheckout {
  readonly checkoutId: string;
  readonly checkoutUrl: string;
  /** ISO 8601 UTC, nul si SasPay n'en donne pas. */
  readonly expiresAt: string | null;
}

export interface CheckoutStatusReading {
  readonly checkoutId: string;
  readonly status: CheckoutSessionStatus;
  readonly transactionId: string | null;
  readonly transactionStatus: TransactionStatus | null;
}

export interface VerifiedTransaction {
  readonly transactionId: string;
  readonly status: TransactionStatus;
  /** Francs CFA lus chez SasPay (entiers ; un montant à centimes reste non entier et la base le refuse). */
  readonly requestedAmount: number;
  readonly debitedAmount: number;
  /** Devise relue chez SasPay, telle quelle. */
  readonly currency: string;
  readonly feeChargeMode: FeeChargeMode | null;
}

export interface SaspayPort {
  /** Une seule tentative, jamais relancée : en cas de résultat incertain, `SaspayError` de nature `uncertain`. */
  createCheckout(input: CreateCheckoutInput): Promise<CreatedCheckout>;
  getCheckoutStatus(checkoutId: string): Promise<CheckoutStatusReading>;
  verifyTransaction(transactionId: string): Promise<VerifiedTransaction>;
  /** `cancelled: false` : la session n'était plus en attente (déjà payée, expirée ou annulée) ; relire son statut. */
  cancelCheckout(checkoutId: string): Promise<{ readonly cancelled: boolean }>;
}

/**
 * - `uncertain` : la demande a pu aboutir chez SasPay (délai dépassé, coupure, réponse 5xx ou illisible) ; ne jamais relancer en silence.
 * - `unavailable` : lecture impossible pour l'instant, sans effet d'argent ; relançable.
 * - `rejected` : SasPay a refusé la demande (4xx) ; rien n'a été créé.
 * - `rate_limited` : trop de requêtes (429) ; rien n'a été créé.
 * - `not_found` : session ou transaction inconnue.
 * - `invalid_response` : réponse lisible mais pas de la forme documentée (lecture seulement).
 * - `config` : adresse ou clé refusée par la garde, aucun appel n'est parti.
 */
export type SaspayErrorKind =
  | 'uncertain'
  | 'unavailable'
  | 'rejected'
  | 'rate_limited'
  | 'not_found'
  | 'invalid_response'
  | 'config';

/** Erreur du client : jamais la clé, jamais le corps d'une réponse, seulement la nature, l'état HTTP et le code de SasPay. */
export class SaspayError extends Error {
  constructor(
    readonly kind: SaspayErrorKind,
    message: string,
    readonly httpStatus?: number,
    readonly providerCode?: string,
  ) {
    super(message);
    this.name = 'SaspayError';
  }
}
