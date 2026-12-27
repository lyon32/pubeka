// Dépendances injectées du paiement SasPay (S25) : le client SasPay (vrai ou faux) et les deux envois que `core` déclenche sans les faire
// lui-même. L'envoi réel (e-mail, alerte à la personne) arrive à l'étape 5 ; `core` ne connaît ni Resend ni HTTP.
import type { SaspayPort } from '@pubeka/billing';

/** Reçu à envoyer au propriétaire. L'envoyeur relit la ligne du paiement : frais exacts (`fees_xaf`), total débité (`debited_xaf`). */
export interface PaymentReceipt {
  paymentId: string;
  workspaceId: string;
}

/**
 * Argent reçu mais rien d'activé (revue manuelle) : alerte à la personne. `notifyCustomer` : le client doit aussi être prévenu
 * (décision du 27/12/2026 : montée payée après la fin de l'abonnement, rien n'est activé). Aucune donnée personnelle.
 */
export interface PaymentAlert {
  paymentId: string;
  workspaceId: string;
  reason: string;
  notifyCustomer: boolean;
}

export interface PaymentDeps {
  saspay: SaspayPort;
  /** Adresse de l'application (`NEXT_PUBLIC_APP_URL`) : le client revient sur l'écran de vérification après le paiement. */
  appUrl: string;
  /** Appelée une seule fois par paiement (`markPaymentNotified` donne le droit d'envoyer). */
  sendReceipt: (receipt: PaymentReceipt) => Promise<void>;
  sendAlert: (alert: PaymentAlert) => Promise<void>;
}

/** Écran « Paiement en cours de vérification » : SasPay y renvoie le client 3 secondes après un paiement RÉUSSI seulement. */
export const PAYMENT_RETURN_PATH = '/abonnement/verification';
