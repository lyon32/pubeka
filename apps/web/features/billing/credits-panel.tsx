'use client';
// Crédits : le total en grand, puis d'où ils viennent (du mois avec sa date d'expiration, offerts, achetés qui n'expirent jamais),
// le prix d'un crédit, et [Acheter des crédits] (S25 : ouvre le récapitulatif de paiement).
import { Button, Card } from '@pubeka/ui';
import { useLocale, useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { useUiLocale } from '../campaigns/money';
import type { Billing } from './api';
import type { CheckoutRequest } from './checkout-dialog';
import { formatLongDate, lastUsableDay, priceText } from './billing-model';

function Row({
  label,
  note,
  value,
}: {
  label: string;
  note: string | null;
  value: number;
}): ReactNode {
  const locale = useLocale();
  return (
    <div className="flex items-baseline justify-between gap-4 py-3">
      <dt className="flex min-w-0 flex-col">
        <span className="font-semibold">{label}</span>
        {note === null ? null : <span className="text-meta text-muted">{note}</span>}
      </dt>
      <dd className="text-lg font-bold tabular-nums">
        {new Intl.NumberFormat(locale).format(value)}
      </dd>
    </div>
  );
}

export function CreditsPanel({
  billing,
  canBuy,
  onBuy,
}: {
  billing: Billing;
  canBuy: boolean;
  onBuy: (request: CheckoutRequest, opener: HTMLElement) => void;
}): ReactNode {
  const t = useTranslations('billing');
  const locale = useLocale();
  const ui = useUiLocale();
  const { credits } = billing;
  const expires = formatLongDate(lastUsableDay(billing.credits_expire_at), ui);

  return (
    <Card aria-labelledby="credits-title" role="region" className="flex flex-col gap-4 sm:p-8">
      <h2 id="credits-title" className="text-meta text-muted font-semibold">
        {t('credits.title')}
      </h2>
      <p className="flex flex-col">
        <span className="text-5xl leading-none font-bold tabular-nums">
          {new Intl.NumberFormat(locale).format(credits.total)}
        </span>
        <span className="text-muted mt-2">{t('credits.total')}</span>
      </p>
      <dl className="border-line divide-line divide-y border-y">
        <Row
          label={t('credits.monthly')}
          note={
            credits.monthly > 0 && expires !== ''
              ? t('credits.monthly_note', { date: expires })
              : null
          }
          value={credits.monthly}
        />
        <Row label={t('credits.bonus')} note={t('credits.bonus_note')} value={credits.bonus} />
        <Row
          label={t('credits.purchased')}
          note={t('credits.purchased_note')}
          value={credits.purchased}
        />
      </dl>
      <p className="text-meta text-muted">
        {t('credits.price', { price: priceText(billing.credit_price, ui).main })}
      </p>
      {canBuy ? (
        <Button
          type="button"
          variant="quiet"
          onClick={(event) => {
            onBuy({ purpose: 'credits' }, event.currentTarget);
          }}
          className="w-full sm:w-auto sm:self-start"
        >
          {t('buy_credits')}
        </Button>
      ) : null}
    </Card>
  );
}
