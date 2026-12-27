'use client';
// Un prix à l'écran : la monnaie du client en grand quand un taux de moins de 48 h existe, le FCFA facturé dessous ; sinon le FCFA seul.
// Aucune TVA, aucun frais ajouté (décisions S24). L'attribution du taux est montrée UNE fois par section, pas sous chaque prix.
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { useUiLocale } from '../campaigns/money';
import type { PriceView } from './api';
import { priceText } from './billing-model';

export function PriceBlock({
  price,
  large = false,
  suffix,
}: {
  price: PriceView;
  large?: boolean;
  /** Mot qui suit le prix (« par mois »). */
  suffix?: string;
}): ReactNode {
  const t = useTranslations('billing.plans');
  const locale = useUiLocale();
  const text = priceText(price, locale);
  return (
    <span className="inline-flex flex-col tabular-nums">
      <span
        className={
          large ? 'text-ink text-3xl font-bold whitespace-nowrap' : 'text-ink text-lg font-bold'
        }
      >
        {text.converted ? t('approx', { amount: text.main }) : text.main}
      </span>
      {suffix === undefined ? null : <span className="text-meta text-muted">{suffix}</span>}
      {text.billed === null ? null : (
        <span className="text-meta text-muted">{t('billed', { amount: text.billed })}</span>
      )}
    </span>
  );
}
