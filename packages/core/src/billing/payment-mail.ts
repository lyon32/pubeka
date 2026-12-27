// E-mails du paiement (S25) : le reçu du client, le message au client dont la montée est arrivée après la fin de son abonnement, et
// l'alerte à la personne qui gère Pubeka. Textes simples FR et EN, dans la langue du PROPRIÉTAIRE ; l'alerte est en français (adresse
// `PAYMENT_ALERT_EMAIL`, jamais écrite en dur). Aucune TVA, aucun numéro de téléphone, aucune donnée de carte. Chaque message porte une clé
// d'idempotence stable par paiement et par nature : le fournisseur n'envoie pas deux fois pendant 24 h
// (https://resend.com/docs/api-reference/emails/send-email, en-tête Idempotency-Key).
import { unwrap, type ServiceClient } from '@pubeka/db';
import { createLogger } from '@pubeka/shared';
import type { Locale } from '../context';
import type { PaymentAlert, PaymentReceipt, ReviewDeps } from './payment-deps';

const logger = createLogger({ base: { module: 'payments' } });

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  /** Même paiement et même nature = même clé. */
  idempotencyKey: string;
}
export type MailTransport = (message: MailMessage) => Promise<void>;

/** Délai maximal d'un envoi : le webhook de paiement et la tâche n'attendent jamais l'e-mail plus longtemps. */
export const MAIL_TIMEOUT_MS = 10_000;

/** Resend (POST https://api.resend.com/emails). Le corps d'erreur du fournisseur n'est jamais gardé. */
export function resendTransport(
  args: { apiKey: string; from: string },
  fetchImpl: typeof fetch = fetch,
): MailTransport {
  return async (message) => {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${args.apiKey}`,
        'content-type': 'application/json',
        'idempotency-key': message.idempotencyKey,
      },
      body: JSON.stringify({
        from: args.from,
        to: [message.to],
        subject: message.subject,
        text: message.text,
      }),
      signal: AbortSignal.timeout(MAIL_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Resend : statut ${String(res.status)}`);
  };
}

export interface PaymentFacts {
  paymentId: string;
  workspaceId: string;
  purpose: 'subscription' | 'upgrade' | 'credits';
  planCode: string | null;
  creditsQty: number | null;
  amountXaf: number;
  feesXaf: number;
  debitedXaf: number | null;
  paidAt: string | null;
  /** Fin de l'abonnement (formule payée ou montée). */
  periodEnd: string | null;
}

const PLAN = { starter: 'Starter', pro: 'Pro', business: 'Business' } as Record<string, string>;
const planName = (code: string | null): string => (code === null ? '' : (PLAN[code] ?? code));

function money(amount: number, locale: Locale): string {
  return `${new Intl.NumberFormat(locale === 'fr' ? 'fr-FR' : 'en-GB').format(amount)} F`;
}
function day(iso: string | null, locale: Locale): string {
  if (iso === null) return '';
  return new Intl.DateTimeFormat(locale === 'fr' ? 'fr-FR' : 'en-GB', {
    dateStyle: 'long',
    timeZone: 'UTC',
  }).format(new Date(iso));
}
const total = (p: PaymentFacts): number => p.debitedXaf ?? p.amountXaf + p.feesXaf;

function object(p: PaymentFacts, locale: Locale): string {
  const plan = planName(p.planCode);
  if (p.purpose === 'credits') {
    return locale === 'fr'
      ? `${String(p.creditsQty ?? 0)} crédits`
      : `${String(p.creditsQty ?? 0)} credits`;
  }
  if (p.purpose === 'upgrade') return locale === 'fr' ? `Passage à ${plan}` : `Upgrade to ${plan}`;
  return locale === 'fr' ? `Abonnement ${plan}, un mois` : `${plan} subscription, one month`;
}

/** Reçu : objet, prix, frais SasPay exacts, total débité, date, fin de l'abonnement ou crédits ajoutés, référence. Pas de TVA. */
export function receiptMessage(p: PaymentFacts, to: string, locale: Locale): MailMessage {
  const fr = locale === 'fr';
  const ending =
    p.purpose === 'credits'
      ? fr
        ? `Crédits ajoutés : ${String(p.creditsQty ?? 0)}.`
        : `Credits added: ${String(p.creditsQty ?? 0)}.`
      : p.periodEnd === null
        ? ''
        : fr
          ? `Ton abonnement finit le ${day(p.periodEnd, locale)}.`
          : `Your subscription ends on ${day(p.periodEnd, locale)}.`;
  const lines = fr
    ? [
        'Bonjour,',
        '',
        'Ton paiement est bien reçu. Voici ton reçu.',
        '',
        `Objet : ${object(p, locale)}`,
        `Prix : ${money(p.amountXaf, locale)}`,
        `Frais de paiement SasPay : ${money(p.feesXaf, locale)}`,
        `Total débité : ${money(total(p), locale)}`,
        `Date : ${day(p.paidAt, locale)}`,
        ending,
        `Référence : ${p.paymentId}`,
        '',
        "L'équipe Pubeka",
      ]
    : [
        'Hello,',
        '',
        'Your payment has been received. Here is your receipt.',
        '',
        `Item: ${object(p, locale)}`,
        `Price: ${money(p.amountXaf, locale)}`,
        `SasPay payment fees: ${money(p.feesXaf, locale)}`,
        `Total charged: ${money(total(p), locale)}`,
        `Date: ${day(p.paidAt, locale)}`,
        ending,
        `Reference: ${p.paymentId}`,
        '',
        'The Pubeka team',
      ];
  return {
    to,
    subject: fr
      ? `Pubeka : reçu de ton paiement de ${money(total(p), locale)}`
      : `Pubeka: receipt for your payment of ${money(total(p), locale)}`,
    text: lines.filter((line, i) => line !== '' || lines[i - 1] !== '').join('\n'),
    idempotencyKey: `payment-receipt/${p.paymentId}`,
  };
}

/**
 * Montée payée après la fin de l'abonnement : rien n'a été activé. On dit seulement ce qui est vrai : le paiement est bien noté et
 * l'équipe prend contact. Aucune promesse de remboursement ni de délai.
 */
export function lateUpgradeMessage(p: PaymentFacts, to: string, locale: Locale): MailMessage {
  const fr = locale === 'fr';
  const plan = planName(p.planCode);
  const text = fr
    ? [
        'Bonjour,',
        '',
        `Nous avons bien reçu ton paiement de ${money(total(p), locale)} pour passer à ${plan}.`,
        "Ton abonnement était déjà terminé quand il est arrivé : rien n'a été activé.",
        '',
        "Ton paiement est bien noté et l'équipe Pubeka va te contacter à ce sujet.",
        `Référence : ${p.paymentId}`,
        '',
        "L'équipe Pubeka",
      ]
    : [
        'Hello,',
        '',
        `We received your payment of ${money(total(p), locale)} to upgrade to ${plan}.`,
        'Your subscription had already ended when it arrived: nothing was activated.',
        '',
        'Your payment is recorded and the Pubeka team will contact you about it.',
        `Reference: ${p.paymentId}`,
        '',
        'The Pubeka team',
      ];
  return {
    to,
    subject: fr ? 'Pubeka : nous avons bien reçu ton paiement' : 'Pubeka: we received your payment',
    text: text.join('\n'),
    idempotencyKey: `payment-notice/${p.paymentId}`,
  };
}

const REASONS: Record<string, string> = {
  workspace_missing: "L'espace du client n'existe plus.",
  currency_mismatch: 'SasPay a débité une autre monnaie que le franc CFA.',
  amount_mismatch: "Le montant payé n'est pas celui qui était demandé.",
  debited_invalid: 'Le montant débité est anormal (plus petit que le prix demandé).',
  transaction_mismatch: "La transaction n'est pas celle qui était attendue pour ce paiement.",
  transaction_already_used: 'Cette transaction a déjà servi pour un autre paiement.',
  period_in_progress:
    "Le client a payé une formule alors que son mois payé n'était pas fini (aucun paiement d'avance).",
  upgrade_period_too_long:
    "La montée a été payée alors que la fin de l'abonnement dépasse le mois en cours.",
  upgrade_without_subscription: "La montée a été payée, mais le client n'a aucun abonnement.",
  upgrade_after_period_end:
    "La montée a été payée après la fin de l'abonnement. Le client a été prévenu par e-mail.",
  upgrade_stale: 'La formule du client a changé depuis la demande de montée.',
  upgrade_not_higher: "La formule demandée n'est pas plus élevée que celle du client.",
};

/** Alerte à la personne qui gère Pubeka : identifiants, motif en français simple, montants. Jamais un numéro de téléphone. */
export function alertMessage(p: PaymentFacts, reason: string, to: string): MailMessage {
  const text = [
    'Bonjour,',
    '',
    "Un paiement a été reçu par SasPay, mais rien n'a été activé. Il faut le regarder.",
    '',
    `Motif : ${REASONS[reason] ?? `motif inconnu (${reason})`}`,
    `Montant demandé : ${money(p.amountXaf, 'fr')}`,
    `Montant débité : ${p.debitedXaf === null ? 'inconnu' : money(p.debitedXaf, 'fr')}`,
    `Objet : ${object(p, 'fr')}`,
    `Paiement : ${p.paymentId}`,
    `Espace : ${p.workspaceId}`,
    '',
    'Pubeka',
  ];
  return {
    to,
    subject: `Pubeka : paiement à vérifier (${reason})`,
    text: text.join('\n'),
    idempotencyKey: `payment-alert/${p.paymentId}`,
  };
}

export interface PaymentMailConfig {
  transport: MailTransport;
  /** `PAYMENT_ALERT_EMAIL`. Absente : l'alerte ne part pas (erreur journalisée), elle est reprise plus tard. */
  alertTo: string | undefined;
}

async function loadFacts(svc: ServiceClient, paymentId: string): Promise<PaymentFacts> {
  const rows = unwrap(
    await svc
      .from('payments')
      .select(
        'id, workspace_id, purpose, plan_code, credits_qty, amount_xaf, fees_xaf, debited_xaf, paid_at',
      )
      .eq('id', paymentId)
      .limit(1),
  );
  const row = rows[0];
  if (row === undefined) throw new Error('Paiement introuvable pour son message');
  const subscriptions =
    row.purpose === 'credits'
      ? []
      : unwrap(
          await svc
            .from('subscriptions')
            .select('period_end')
            .eq('workspace_id', row.workspace_id)
            .limit(1),
        );
  const purpose = row.purpose;
  return {
    paymentId: row.id,
    workspaceId: row.workspace_id,
    purpose,
    planCode: row.plan_code,
    creditsQty: row.credits_qty,
    amountXaf: row.amount_xaf,
    feesXaf: row.fees_xaf,
    debitedXaf: row.debited_xaf,
    paidAt: row.paid_at,
    periodEnd: subscriptions[0]?.period_end ?? null,
  };
}

/** Le propriétaire de l'espace : adresse et langue. */
async function loadOwner(
  svc: ServiceClient,
  workspaceId: string,
): Promise<{ email: string; locale: Locale }> {
  const members = unwrap(
    await svc
      .from('workspace_members')
      .select('profile_id')
      .eq('workspace_id', workspaceId)
      .eq('role', 'owner')
      .limit(1),
  );
  const ownerId = members[0]?.profile_id;
  if (ownerId === undefined) throw new Error("Aucun propriétaire pour l'espace du paiement");
  const profiles = unwrap(
    await svc.from('profiles').select('email, ui_language').eq('id', ownerId).limit(1),
  );
  const profile = profiles[0];
  if (profile === undefined) throw new Error('Profil du propriétaire introuvable');
  return { email: profile.email, locale: profile.ui_language === 'en' ? 'en' : 'fr' };
}

/** Les deux envois que `core` déclenche : reçu du client, alerte (et message au client si sa montée est arrivée trop tard). */
export function createPaymentSenders(
  svc: ServiceClient,
  config: PaymentMailConfig,
): Pick<ReviewDeps, 'sendReceipt' | 'sendAlert'> {
  return {
    sendReceipt: async (receipt: PaymentReceipt) => {
      const facts = await loadFacts(svc, receipt.paymentId);
      const owner = await loadOwner(svc, facts.workspaceId);
      await config.transport(receiptMessage(facts, owner.email, owner.locale));
    },
    sendAlert: async (alert: PaymentAlert) => {
      if (config.alertTo === undefined) {
        logger.error(
          "PAYMENT_ALERT_EMAIL absente : l'alerte d'un paiement à revoir ne peut pas partir, elle sera reprise",
          { paymentId: alert.paymentId, reason: alert.reason },
        );
        throw new Error('PAYMENT_ALERT_EMAIL absente');
      }
      const facts = await loadFacts(svc, alert.paymentId);
      await config.transport(alertMessage(facts, alert.reason, config.alertTo));
      if (alert.notifyCustomer) {
        const owner = await loadOwner(svc, facts.workspaceId);
        await config.transport(lateUpgradeMessage(facts, owner.email, owner.locale));
      }
    },
  };
}

/** `PUBEKA_FAKE_PROVIDERS` vaut `all`, ou une liste qui contient `email`. */
export function usesFakeEmail(env: { PUBEKA_FAKE_PROVIDERS?: string | undefined }): boolean {
  const list = env.PUBEKA_FAKE_PROVIDERS;
  if (list === undefined) return false;
  return list === 'all' || list.split(',').some((p) => p.trim() === 'email');
}

/**
 * Transport des tâches de fond (le site garde le sien, avec sa boîte d'envoi de test). Faux fournisseur : le message est jeté, rien ne
 * part. Non configuré : l'envoi échoue (jamais en silence), le reçu reste « non parti » et la tâche le reprendra.
 */
export function taskMailTransport(env: {
  PUBEKA_FAKE_PROVIDERS?: string | undefined;
  RESEND_API_KEY?: string | undefined;
  EMAIL_FROM_NOTIFICATIONS?: string | undefined;
}): MailTransport {
  if (usesFakeEmail(env)) return () => Promise.resolve();
  if (env.RESEND_API_KEY !== undefined && env.EMAIL_FROM_NOTIFICATIONS !== undefined) {
    return resendTransport({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM_NOTIFICATIONS });
  }
  return () => Promise.reject(new Error('Envoi d’e-mails non configuré (RESEND_API_KEY)'));
}
