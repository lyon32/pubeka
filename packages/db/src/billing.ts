// Crédits du mois, essai et quota de campagnes (S24, migration 0033) : appels aux fonctions SQL protégées. Serveur uniquement.
// L'heure est toujours un paramètre (`at`), jamais lue par la base : le serveur passe `ctx.now()`.
import type { ServiceClient } from './client';
import type { Database } from './database.types';
import { check, toAppError, unwrap } from './errors';

export type SubscriptionStatus = Database['public']['Enums']['subscription_status'];

/** Le type généré ignore que la base rend parfois null. */
function orNull<T>(value: T | null | undefined): T | null {
  return value ?? null;
}

export interface SettleResult {
  /** Crédits du mois échus, retirés du solde. */
  expired: number;
  /** Crédits du mois attribués. */
  granted: number;
}

/**
 * Règle les crédits du mois d'un espace à l'instant `at`, sous le verrou de l'espace : expire le solde mensuel échu, puis attribue le
 * mois en cours. Rejouable sans double effet. Les mois manqués ne sont jamais rattrapés ; bonus et achetés n'expirent jamais.
 */
export async function settleWorkspaceCredits(
  svc: ServiceClient,
  workspaceId: string,
  at: string,
): Promise<SettleResult> {
  const rows = unwrap(
    await svc.rpc('settle_workspace_credits', { p_workspace: workspaceId, p_at: at }),
  );
  const row = rows[0];
  if (row === undefined)
    throw toAppError({ message: 'Réponse inattendue de settle_workspace_credits' });
  return { expired: row.expired, granted: row.granted };
}

/** Espaces ayant des crédits à expirer ou à attribuer, triés par id, après `after`, au plus `limit` (1 à 1000). */
export async function workspacesToSettleCredits(
  svc: ServiceClient,
  args: { at: string; limit: number; after?: string },
): Promise<string[]> {
  return unwrap(
    await svc.rpc('workspaces_to_settle_credits', {
      p_at: args.at,
      p_limit: args.limit,
      ...(args.after === undefined ? {} : { p_after: args.after }),
    }),
  );
}

export type StartTrialOutcome = 'started' | 'already_running' | 'trial_already_used' | 'not_owner';
const TRIAL_OUTCOMES: readonly string[] = [
  'started',
  'already_running',
  'trial_already_used',
  'not_owner',
];
function isTrialOutcome(v: string): v is StartTrialOutcome {
  return TRIAL_OUTCOMES.includes(v);
}

/**
 * Démarre l'essai du propriétaire (un seul par compte). Rejeu pendant l'essai : `already_running`, sans second effet. Réglage
 * « trial » absent ou illisible : exception (`internal_error`), rien n'est écrit.
 */
export async function startTrial(
  svc: ServiceClient,
  args: { workspaceId: string; userId: string; at: string },
): Promise<StartTrialOutcome> {
  const out = unwrap(
    await svc.rpc('start_trial', {
      p_workspace: args.workspaceId,
      p_user: args.userId,
      p_at: args.at,
    }),
  );
  if (!isTrialOutcome(out)) throw toAppError({ message: 'Réponse inattendue de start_trial' });
  return out;
}

export interface CampaignQuotaHold {
  allowed: boolean;
  used: number;
  limit: number;
  /** Nulle quand l'espace n'a ni essai ni formule en cours. */
  planCode: string | null;
  status: SubscriptionStatus | null;
}

/**
 * Retient une place de campagne dans la période en cours, sous le verrou de l'espace. Déjà retenue dans cette période : `allowed`
 * sans second décompte. Sans essai ni formule : `allowed` faux, limite 0. Campagne d'un autre espace ou inconnue : `not_found`.
 */
export async function holdCampaignQuota(
  svc: ServiceClient,
  args: { workspaceId: string; campaignId: string; at: string },
): Promise<CampaignQuotaHold> {
  const rows = unwrap(
    await svc.rpc('hold_campaign_quota', {
      p_workspace: args.workspaceId,
      p_campaign: args.campaignId,
      p_at: args.at,
    }),
  );
  const row = rows[0];
  if (row === undefined) throw toAppError({ message: 'Réponse inattendue de hold_campaign_quota' });
  return {
    allowed: row.allowed,
    used: row.used,
    limit: row.quota_limit,
    planCode: orNull<string>(row.plan_code),
    status: orNull<SubscriptionStatus>(row.status),
  };
}

/** Rend la place de cette campagne (publication échouée). Idempotent. */
export async function releaseCampaignQuota(
  svc: ServiceClient,
  workspaceId: string,
  campaignId: string,
): Promise<void> {
  check(
    await svc.rpc('release_campaign_quota', { p_workspace: workspaceId, p_campaign: campaignId }),
  );
}

/** Places retenues dans la période en cours (0 hors période). */
export async function campaignQuotaUsed(
  svc: ServiceClient,
  workspaceId: string,
  at: string,
): Promise<number> {
  return unwrap(await svc.rpc('campaign_quota_used', { p_workspace: workspaceId, p_at: at }));
}

export interface WorkspaceBillingPeriod {
  /** Formule de l'abonnement (`starter` pour l'essai : voir `status`). */
  planCode: string;
  status: SubscriptionStatus;
  periodStart: string;
  /** Fin de l'essai, ou fin du mois de crédits en cours (non rabotée par la fin de l'abonnement). */
  periodEnd: string;
  monthlyCredits: number;
  campaignsLimit: number;
}

/** Essai en cours, ou mois en cours d'une formule active, en grâce ou annulée ; `null` hors période. */
export async function workspaceBillingPeriod(
  svc: ServiceClient,
  workspaceId: string,
  at: string,
): Promise<WorkspaceBillingPeriod | null> {
  const rows = unwrap(
    await svc.rpc('workspace_billing_period', { p_workspace: workspaceId, p_at: at }),
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    planCode: row.plan_code,
    status: row.status,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    monthlyCredits: row.monthly_credits,
    campaignsLimit: row.campaigns_limit,
  };
}

export interface BillingSettings {
  creditPriceXaf: number;
  trialCampaigns: number;
  trialVisuals: number;
  trialDays: number;
}

/** Réglages de facturation (prix du crédit, limites de l'essai). Absent ou illisible : exception, aucune valeur inventée. */
export async function billingSettings(svc: ServiceClient): Promise<BillingSettings> {
  const rows = unwrap(await svc.rpc('billing_settings'));
  const row = rows[0];
  if (row === undefined) throw toAppError({ message: 'Réponse inattendue de billing_settings' });
  return {
    creditPriceXaf: row.credit_price_xaf,
    trialCampaigns: row.trial_campaigns,
    trialVisuals: row.trial_visuals,
    trialDays: row.trial_days,
  };
}
