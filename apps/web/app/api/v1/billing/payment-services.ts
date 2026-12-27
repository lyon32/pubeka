import 'server-only';
// Dépendances du paiement SasPay pour les routes : le client SasPay (vrai ou faux selon `PUBEKA_FAKE_PROVIDERS`, garde d'adresse
// comprise) et les deux envois (reçu, alerte). Les e-mails passent par le transport existant du site (faux fournisseur en test, Resend
// sinon). `PAYMENT_ALERT_EMAIL` absente : l'alerte ne part pas, une erreur est journalisée et l'envoi est repris par la tâche planifiée.
import { createPaymentSenders, createSaspayPort, type PaymentDeps } from '@pubeka/core';
import type { ServiceClient } from '@pubeka/db';
import { getEnv } from '@pubeka/shared';
import { transportFor } from '../invitations/invitation-services';

export function paymentDeps(svc: ServiceClient): PaymentDeps {
  const env = getEnv();
  return {
    saspay: createSaspayPort(env),
    appUrl: env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, ''),
    ...createPaymentSenders(svc, { transport: transportFor(env), alertTo: env.PAYMENT_ALERT_EMAIL }),
  };
}
