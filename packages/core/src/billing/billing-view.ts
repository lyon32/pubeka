// GET /workspaces/{ws}/billing : l'abonnement, l'essai, les crédits, les quotas, les formules et leurs prix (propriétaire, S24).
// Les crédits du mois sont réglés (expirés puis attribués) AVANT de lire le solde : personne n'attend le passage de la tâche du jour.
// Sans essai ni formule : `plan` et `status` valent null. Pendant l'essai : `plan` vaut `trial`. Prix : voir ./price.ts (FCFA facturé).
import {
  graceEndsAt,
  workspaceAccess,
  type AccessSubscription,
  type SubscriptionStatus,
} from '@pubeka/billing';
import { AppError } from '@pubeka/contracts';
import {
  billingSettings,
  campaignQuotaUsed,
  creditBalances,
  one,
  settleWorkspaceCredits,
  unwrap,
  workspaceBillingPeriod,
  type CreditBalances,
} from '@pubeka/db';
import type { MemberCtx, PlanCode } from '../context';
import { listPlans } from '../public/public-info';
import { assertRole } from '../workspaces/guards';
import {
  campaignsLimitOf,
  limitsFor,
  planLimits,
  DEFAULT_LIMITS_PLAN,
} from '../workspaces/plan-limits';
import {
  needsFxRates,
  priceView,
  pricingFor,
  type DisplayPricing,
  type PriceView,
  type RateRow,
} from './price';
import { upgradeOffer } from './upgrade-offer';

export interface BillingPlanView {
  code: PlanCode;
  price: PriceView;
  monthly_credits: number;
  campaigns_per_period: number;
  max_pages: number;
  max_members: number;
  features: Record<string, boolean>;
  upgrade: {
    amount: PriceView;
    savings: PriceView;
    extra_credits: number;
    credits_now: number;
    credits_after: number;
    next_month_credits: number;
    period_end: string;
  } | null;
}

export interface Billing {
  plan: 'trial' | PlanCode | null;
  status: SubscriptionStatus | null;
  period_start: string | null;
  period_end: string | null;
  grace_until: string | null;
  /** Faux pendant une période payée : aucun paiement d'avance, seule la montée est possible. */
  can_subscribe: boolean;
  trial: { available: boolean; campaigns: number; visuals: number; days: number };
  credits: CreditBalances;
  credits_expire_at: string | null;
  credit_price: PriceView;
  quotas: {
    campaigns_used: number;
    campaigns_limit: number;
    pages_active: number;
    pages_limit: number;
    members: number;
    members_limit: number;
    credits_available: number;
  };
  plans: BillingPlanView[];
  fx_attribution: boolean;
}

interface SubscriptionRow {
  plan_code: string;
  status: SubscriptionStatus;
  period_start: string;
  period_end: string;
  grace_until: string | null;
}

const PLAN_CODES: readonly PlanCode[] = ['starter', 'pro', 'business'];

function asPlanCode(code: string): PlanCode {
  const found = PLAN_CODES.find((c) => c === code);
  if (found === undefined) throw new AppError('internal_error');
  return found;
}

async function displayPricing(ctx: MemberCtx, currency: string): Promise<DisplayPricing> {
  const rows: RateRow[] = needsFxRates(currency)
    ? unwrap(
        await ctx.svc
          .from('exchange_rates')
          .select('quote, rate, fetched_at, provider_updated_at')
          .eq('base', 'USD')
          .in('quote', ['XAF', currency]),
      )
    : [];
  return pricingFor(currency, rows, ctx.now());
}

export async function getBilling(ctx: MemberCtx): Promise<Billing> {
  assertRole(ctx, ['owner']);
  const { svc } = ctx;
  const workspaceId = ctx.workspace.id;
  const now = ctx.now();
  const at = now.toISOString();
  await settleWorkspaceCredits(svc, workspaceId, at);

  const subRows = unwrap(
    await svc
      .from('subscriptions')
      .select('plan_code, status, period_start, period_end, grace_until')
      .eq('workspace_id', workspaceId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(1),
  );
  const sub: SubscriptionRow | null = subRows[0] ?? null;
  const owner = one<{ trial_used: boolean; currency_display: string }>(
    await svc
      .from('profiles')
      .select('trial_used, currency_display')
      .eq('id', ctx.user.id)
      .maybeSingle(),
  );
  const [settings, period, balances, used, plans, limits, members, pages] = await Promise.all([
    billingSettings(svc),
    workspaceBillingPeriod(svc, workspaceId, at),
    creditBalances(svc, workspaceId),
    campaignQuotaUsed(svc, workspaceId, at),
    listPlans(ctx),
    planLimits(svc),
    svc.from('workspace_members').select('profile_id').eq('workspace_id', workspaceId),
    svc.from('pages').select('id').eq('workspace_id', workspaceId).eq('active', true),
  ]);
  const pricing = await displayPricing(ctx, owner.currency_display);

  const accessSub: AccessSubscription | null =
    sub === null
      ? null
      : { status: sub.status, period_end: sub.period_end, grace_until: sub.grace_until };
  const current = sub === null ? null : asPlanCode(sub.plan_code);
  const limitsOf = limitsFor(limits, current ?? DEFAULT_LIMITS_PLAN);
  // Montée de formule : seulement depuis une formule PAYÉE en cours (accès actif), vers une formule plus chère.
  const paidInPeriod =
    sub !== null &&
    accessSub !== null &&
    sub.status !== 'trialing' &&
    workspaceAccess(accessSub, now) === 'active';
  const upgradeFrom = paidInPeriod ? plans.find((p) => p.code === current) : undefined;
  const planViews: BillingPlanView[] = plans.map((plan) => {
    const upgrade =
      sub !== null && upgradeFrom !== undefined
        ? upgradeOffer({
            current: upgradeFrom,
            target: plan,
            sub,
            now,
            creditsNow: balances.total,
          })
        : null;
    return {
      code: plan.code,
      price: priceView(plan.price_xaf, pricing),
      monthly_credits: plan.monthly_credits,
      campaigns_per_period: plan.campaigns_per_period,
      max_pages: plan.max_pages,
      max_members: plan.max_members,
      features: plan.features,
      upgrade:
        upgrade === null
          ? null
          : {
              amount: priceView(upgrade.amountXaf, pricing),
              savings: priceView(upgrade.savingsXaf, pricing),
              extra_credits: upgrade.extraCredits,
              credits_now: upgrade.creditsNow,
              credits_after: upgrade.creditsAfter,
              next_month_credits: upgrade.nextMonthCredits,
              period_end: upgrade.periodEnd,
            },
    };
  });
  const creditPrice = priceView(settings.creditPriceXaf, pricing);
  const converted =
    creditPrice.local?.converted === true ||
    planViews.some(
      (p) =>
        p.price.local?.converted === true ||
        p.upgrade?.amount.local?.converted === true ||
        p.upgrade?.savings.local?.converted === true,
    );
  return {
    plan: sub === null ? null : sub.status === 'trialing' ? 'trial' : asPlanCode(sub.plan_code),
    status: sub?.status ?? null,
    period_start: sub?.period_start ?? null,
    period_end: sub?.period_end ?? null,
    grace_until: accessSub === null ? null : (graceEndsAt(accessSub)?.toISOString() ?? null),
    can_subscribe: !paidInPeriod,
    trial: {
      available: !owner.trial_used && sub === null,
      campaigns: settings.trialCampaigns,
      visuals: settings.trialVisuals,
      days: settings.trialDays,
    },
    credits: balances,
    credits_expire_at: period?.periodEnd ?? null,
    credit_price: creditPrice,
    quotas: {
      campaigns_used: used,
      campaigns_limit: campaignsLimitOf(
        current === null || sub === null ? null : { status: sub.status, limitsOf: current },
        limits,
        settings.trialCampaigns,
      ),
      pages_active: unwrap(pages).length,
      pages_limit: limitsOf.max_pages,
      members: unwrap(members).length,
      members_limit: limitsOf.max_members,
      credits_available: balances.total,
    },
    plans: planViews,
    fx_attribution: converted,
  };
}
