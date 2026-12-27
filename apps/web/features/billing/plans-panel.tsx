'use client';
// Les formules : prix, ce que contient chacune, formule actuelle marquée, montée expliquée d'après `upgrade`, boutons de paiement grisés
// (« Bientôt disponible », S25). Rien n'est codé en dur : prix, crédits et limites viennent de l'API.
import { cn } from '@pubeka/ui';
import { Check } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { useUiLocale } from '../campaigns/money';
import { FxAttributionLink } from '../campaigns/money';
import { SoonButton } from '../shell/soon-button';
import type { Billing, BillingPlan } from './api';
import {
  formatLongDate,
  hasPaidPlan,
  includedFeatures,
  lastUsableDay,
  planAction,
  priceText,
  type BillingState,
} from './billing-model';
import { PriceBlock } from './price-text';

function PlanColumn({
  plan,
  billing,
  state,
  canPay,
}: {
  plan: BillingPlan;
  billing: Billing;
  state: BillingState;
  canPay: boolean;
}): ReactNode {
  const t = useTranslations('billing');
  const locale = useUiLocale();
  const current = billing.plan === plan.code && hasPaidPlan(state);
  const action = canPay ? planAction(plan, billing, state) : null;
  const upgrade = plan.upgrade;
  const titleId = `plan-${plan.code}`;
  return (
    <li
      className={cn(
        'bg-panel flex flex-col gap-5 rounded-lg p-5 sm:p-6',
        current ? 'border-focus border-2' : 'border-line border',
      )}
    >
      <div className="flex flex-col gap-3">
        <div className="flex min-h-8 items-center justify-between gap-3">
          <h3 id={titleId} className="text-title font-bold">
            {t(`plan.${plan.code}`)}
          </h3>
          {current ? (
            <span className="rounded-pill bg-ink text-bg text-meta px-3 py-1 font-semibold">
              {t('plans.current')}
            </span>
          ) : null}
        </div>
        <PriceBlock price={plan.price} large suffix={t('plans.per_month')} />
      </div>
      <ul className="flex flex-col gap-2">
        <li className="font-semibold">{t('plans.credits', { count: plan.monthly_credits })}</li>
        <li>{t('plans.campaigns', { count: plan.campaigns_per_period })}</li>
        <li>{t('plans.pages', { count: plan.max_pages })}</li>
        <li>{t('plans.members', { count: plan.max_members })}</li>
        {includedFeatures(plan).map((key) => (
          <li key={key} className="flex items-start gap-2">
            <Check aria-hidden="true" className="text-success mt-0.5 size-5 shrink-0" />
            {t(`plans.feature.${key}`)}
          </li>
        ))}
      </ul>
      {upgrade !== null && action === 'change' ? (
        <p className="text-meta border-line rounded-md border border-dashed p-3">
          {t('plans.upgrade', {
            amount: priceText(upgrade.amount, locale).main,
            credits: upgrade.extra_credits,
            date: formatLongDate(lastUsableDay(upgrade.period_end), locale),
          })}
        </p>
      ) : null}
      {action === null ? null : (
        <div className="mt-auto">
          <SoonButton variant={action === 'pay' ? 'primary' : 'quiet'} soonLabel={t('soon')}>
            {action === 'pay' ? t('pay') : t('change')}
          </SoonButton>
        </div>
      )}
    </li>
  );
}

export function PlansPanel({
  billing,
  state,
  canPay,
}: {
  billing: Billing;
  state: BillingState;
  /** Le propriétaire d'un espace non suspendu : sinon aucun bouton de paiement. */
  canPay: boolean;
}): ReactNode {
  const t = useTranslations('billing.plans');
  if (billing.plans.length === 0) return null;
  return (
    <section
      id="formules"
      aria-labelledby="plans-title"
      className="flex scroll-mt-6 flex-col gap-4"
    >
      <h2 id="plans-title" className="text-xl font-bold">
        {t('title')}
      </h2>
      <ul className="grid gap-4 min-[980px]:grid-cols-3">
        {billing.plans.map((plan) => (
          <PlanColumn key={plan.code} plan={plan} billing={billing} state={state} canPay={canPay} />
        ))}
      </ul>
      {billing.fx_attribution ? <FxAttributionLink /> : null}
    </section>
  );
}
