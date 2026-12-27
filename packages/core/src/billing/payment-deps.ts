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

/**
 * Ce qu'il faut pour relire et confirmer un paiement (route, webhook, tâche planifiée). Les deux envois sont « au moins une fois » : ils
 * peuvent être rappelés pour le même paiement (reprise) et DOIVENT porter une clé d'idempotence stable par paiement et par nature
 * (`payment-receipt/<id>`, `payment-alert/<id>`) ; une erreur levée = pas parti, repris plus tard.
 */
export interface ReviewDeps {
  saspay: SaspayPort;
  sendReceipt: (receipt: PaymentReceipt) => Promise<void>;
  sendAlert: (alert: PaymentAlert) => Promise<void>;
}

export interface PaymentDeps extends ReviewDeps {
  /** Adresse de l'application (`NEXT_PUBLIC_APP_URL`) : le client revient sur l'écran de vérification après le paiement. */
  appUrl: string;
}

/** Écran « Paiement en cours de vérification » : SasPay y renvoie le client 3 secondes après un paiement RÉUSSI seulement. */
export const PAYMENT_RETURN_PATH = '/abonnement/verification';
