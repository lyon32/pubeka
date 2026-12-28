// Modèle de vue de `/abonnement` (S24) : fonctions pures, sans React. Rien n'est codé en dur ici : prix, limites et durées viennent de l'API.
// L'état affiché se déduit de la facturation (formule, statut, dates) ET de l'état de l'espace dans la session (suspension, verrouillage).
import { minorUnits } from '@pubeka/shared';
import { formatLocalMoney, formatXaf, type UiLocale } from '@pubeka/ui';
import type { Billing, BillingPlan, LedgerEntry, PriceView } from './api';

export type BillingState =
  'none' | 'trial' | 'trial_ended' | 'active' | 'grace' | 'read_only' | 'suspended' | 'canceled';

export type WorkspaceStatus = 'active' | 'grace' | 'locked' | 'read_only' | 'suspended';

function isPast(iso: string | null, now: Date): boolean {
  if (iso === null) return false;
  const time = new Date(iso).getTime();
  return !Number.isNaN(time) && time <= now.getTime();
}

/** L'état à raconter à la personne. La suspension de l'administration passe avant tout ; le reste suit le statut de l'abonnement. */
export function billingState(
  billing: Billing,
  workspaceStatus: WorkspaceStatus,
  now: Date,
): BillingState {
  if (workspaceStatus === 'suspended') return 'suspended';
  if (billing.plan === null) return 'none';
  if (billing.plan === 'trial') {
    const ended =
      billing.status !== 'trialing' ||
      isPast(billing.period_end, now) ||
      workspaceStatus === 'locked';
    return ended ? 'trial_ended' : 'trial';
  }
  if (billing.status === 'canceled' || workspaceStatus === 'locked') return 'canceled';
  if (billing.status === 'grace' || workspaceStatus === 'grace') return 'grace';
  if (billing.status === 'read_only' || workspaceStatus === 'read_only') return 'read_only';
  return 'active';
}

/** Une formule payée est en cours (active ou en grâce) : on peut en changer, ou la renouveler. */
export function hasPaidPlan(state: BillingState): boolean {
  return state === 'active' || state === 'grace' || state === 'read_only';
}

/** Le bouton « Commencer mon essai » : seulement si le serveur l'autorise ET si l'espace est actif. */
export function canStartTrial(billing: Billing, workspaceStatus: WorkspaceStatus): boolean {
  return billing.trial.available && workspaceStatus === 'active';
}

/**
 * Dernier jour utilisable d'une échéance, en UTC : l'échéance est une borne EXCLUSIVE (à minuit UTC du 24, le dernier jour utilisable
 * est le 23). On enlève une milliseconde puis on lit le jour : une échéance en milieu de journée reste ce jour-là. Toutes les dates de fin
 * de l'écran (carte, période, crédits du mois, montée, fin d'essai) passent par ici : le client lit une seule date. La grâce fait exception : « Renouvelle avant le » est l'échéance elle-même (`formatDeadline`, comme le bandeau).
 */
export function lastUsableDay(iso: string | null): string | null {
  if (iso === null) return null;
  const time = new Date(iso).getTime();
  return Number.isNaN(time) ? null : new Date(time - 1).toISOString();
}

const DISPLAY_LOCALE: Record<UiLocale, string> = { fr: 'fr-FR', en: 'en-US' };

/** « 05/01 » (français) ou « 01/05 » (anglais), en UTC. */
export function formatShortDate(iso: string | null, locale: UiLocale): string {
  if (iso === null) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(DISPLAY_LOCALE[locale], {
    day: '2-digit',
    month: '2-digit',
    timeZone: 'UTC',
  }).format(date);
}

/** « 5 janvier » / « January 5 », en UTC. */
export function formatLongDate(iso: string | null, locale: UiLocale): string {
  if (iso === null) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(DISPLAY_LOCALE[locale], {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(date);
}

export interface PriceText {
  /** La ligne principale : la monnaie du client au taux frais, sinon le FCFA. */
  main: string;
  /** Le FCFA facturé, dessous, seulement quand la ligne principale est une autre monnaie. */
  billed: string | null;
  /** Vrai quand le montant principal est converti (mention de la source des taux). */
  converted: boolean;
}

/** FCFA = montant facturé. XAF/XOF : même montant, aucun taux (EC-PAY-10). Taux absent ou périmé : `local` est null, FCFA seul. */
export function priceText(price: PriceView, locale: UiLocale): PriceText {
  const billed = formatXaf(price.xaf, locale);
  const local = price.local;
  if (local === null || local.currency === 'XAF' || local.currency === 'XOF' || !local.converted) {
    return { main: billed, billed: null, converted: false };
  }
  return {
    main: formatLocalMoney(local.amount_minor, local.currency, minorUnits(local.currency), locale),
    billed,
    converted: true,
  };
}

export interface Meter {
  key: 'campaigns' | 'pages' | 'members';
  used: number;
  limit: number;
  /** 0 à 100, jamais plus. */
  percent: number;
  full: boolean;
}

/** Les trois limites de l'espace ; une limite que le serveur ne donne pas n'est pas affichée. */
export function meters(quotas: Billing['quotas']): Meter[] {
  const rows: { key: Meter['key']; used: number | undefined; limit: number | undefined }[] = [
    { key: 'campaigns', used: quotas.campaigns_used, limit: quotas.campaigns_limit },
    { key: 'pages', used: quotas.pages_active, limit: quotas.pages_limit },
    { key: 'members', used: quotas.members, limit: quotas.members_limit },
  ];
  const result: Meter[] = [];
  for (const row of rows) {
    if (row.used === undefined || row.limit === undefined) continue;
    const percent = row.limit <= 0 ? 0 : Math.min(100, Math.round((row.used / row.limit) * 100));
    result.push({
      key: row.key,
      used: row.used,
      limit: row.limit,
      percent,
      full: row.limit > 0 && row.used >= row.limit,
    });
  }
  return result;
}

export type PlanAction = 'pay' | 'upgrade' | null;

/** Une montée se propose seulement pendant une période payée EN COURS : jamais pendant l'essai, ni abonnement terminé ou en délai. */
export function upgradeOffer(plan: BillingPlan, state: BillingState): BillingPlan['upgrade'] {
  return state === 'active' || state === 'read_only' ? plan.upgrade : null;
}

/**
 * Quel bouton sur une formule. Aucun paiement d'avance : pendant une période payée (`can_subscribe` faux) seule la montée existe, sur les
 * formules plus chères ; la même formule et les moins chères n'ont aucun bouton. Sinon (essai, aucune formule, délai, terminé) : [Payer].
 */
export function planAction(plan: BillingPlan, billing: Billing, state: BillingState): PlanAction {
  if (upgradeOffer(plan, state) !== null) return 'upgrade';
  return billing.can_subscribe ? 'pay' : null;
}

/** Pendant une période payée, il n'y a rien à payer avant la fin : vrai quand l'écran doit dire « tu pourras choisir le … ». */
export function waitsForPeriodEnd(billing: Billing, state: BillingState): boolean {
  return !billing.can_subscribe && (state === 'active' || state === 'read_only');
}

/** Les options de la formule que le serveur dit comprises (les clés inconnues de l'écran sont ignorées). */
export const KNOWN_FEATURES = [
  'optimizer',
  'comparative_stats',
  'pdf_export',
  'competitor_analysis',
] as const;
export function includedFeatures(plan: BillingPlan): (typeof KNOWN_FEATURES)[number][] {
  return KNOWN_FEATURES.filter((key) => plan.features[key] === true);
}

/** Libellé d'un mouvement : d'après `kind` seulement (`reason` est un texte du serveur en français, jamais affiché). */
export function ledgerLabelKey(entry: Pick<LedgerEntry, 'kind'>): string {
  return `ledger.kind.${entry.kind}`;
}

/** « +5 » ou « −3 » (vrai signe moins), pour les chiffres du registre. */
export function signedAmount(amount: number, locale: UiLocale): string {
  const n = new Intl.NumberFormat(DISPLAY_LOCALE[locale]).format(Math.abs(amount));
  if (amount > 0) return `+${n}`;
  if (amount < 0) return `\u2212${n}`;
  return n;
}
