'use client';
// Les formules : prix, ce que contient chacune, formule actuelle marquée, montée expliquée d'après `upgrade` (valeurs du serveur, jamais
// calculées ici), boutons [Payer] et [Passer à …] (S25). Aucun paiement d'avance : pendant une période payée, seule la montée a un bouton.
// Rien n'est codé en dur : prix, crédits et limites viennent de l'API.
import { Button, cn, formatXaf } from '@pubeka/ui';
import { Check } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { useUiLocale } from '../campaigns/money';
import { FxAttributionLink } from '../campaigns/money';
import type { Billing, BillingPlan } from './api';
import type { CheckoutRequest } from './checkout-dialog';
import {
  formatLongDate,
  hasPaidPlan,
  includedFeatures,
  lastUsableDay,
  planAction,
  upgradeOffer,
  waitsForPeriodEnd,
  type BillingState,
} from './billing-model';
import { PriceBlock } from './price-text';

function PlanColumn({
  plan,
  billing,
  state,
  canPay,
  onPay,
}: {
  plan: BillingPlan;
  billing: Billing;
  state: BillingState;
  canPay: boolean;
  onPay: (request: CheckoutRequest, opener: HTMLElement) => void;
}): ReactNode {
  const t = useTranslations('billing');
  const locale = useUiLocale();
  const current = billing.plan === plan.code && hasPaidPlan(state);
  const action = canPay ? planAction(plan, billing, state) : null;
  const upgrade = upgradeOffer(plan, state);
  const titleId = `plan-${plan.code}`;
  const trialFirst = state === 'none' && billing.trial.available;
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
      {upgrade !== null && action === 'upgrade' ? (
        <p className="text-meta border-line rounded-md border border-dashed p-3">
          {t('plans.upgrade_offer', {
            plan: t(`plan.${plan.code}`),
            amount: formatXaf(upgrade.amount.xaf, locale),
            price: formatXaf(plan.price.xaf, locale),
            savings: formatXaf(upgrade.savings.xaf, locale),
          })}
        </p>
      ) : null}
      {action === null ? null : (
        <div className="mt-auto">
          <Button
            type="button"
            // Un seul bouton principal par écran : tant que [Commencer mon essai] est proposé, c'est lui.
            variant={trialFirst ? 'quiet' : 'primary'}
            aria-describedby={titleId}
            onClick={(event) => {
              onPay(
                action === 'upgrade'
                  ? { purpose: 'upgrade', planCode: plan.code }
                  : { purpose: 'subscription', planCode: plan.code },
                event.currentTarget,
              );
            }}
            className="w-full sm:w-auto"
          >
            {t(action === 'upgrade' ? 'upgrade_to' : 'pay_plan', { plan: t(`plan.${plan.code}`) })}
          </Button>
        </div>
      )}
    </li>
  );
}

export function PlansPanel({
  billing,
  state,
  canPay,
  onPay,
}: {
  billing: Billing;
  state: BillingState;
  /** Le propriétaire d'un espace non suspendu : sinon aucun bouton de paiement. */
  canPay: boolean;
  onPay: (request: CheckoutRequest, opener: HTMLElement) => void;
}): ReactNode {
  const t = useTranslations('billing.plans');
  const locale = useUiLocale();
  const wait = canPay && waitsForPeriodEnd(billing, state);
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
      {wait ? (
        <p className="text-muted max-w-[65ch]">
          {billing.period_end === null
            ? t('wait_nodate')
            : t('wait', {
                end: formatLongDate(lastUsableDay(billing.period_end), locale),
                next: formatLongDate(billing.period_end, locale),
              })}
        </p>
      ) : null}
      <ul className="grid gap-4 min-[980px]:grid-cols-3">
        {billing.plans.map((plan) => (
          <PlanColumn
            key={plan.code}
            plan={plan}
            billing={billing}
            state={state}
            canPay={canPay}
            onPay={onPay}
          />
        ))}
      </ul>
      {billing.fx_attribution ? <FxAttributionLink /> : null}
    </section>
  );
}
