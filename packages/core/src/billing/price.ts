// Prix affichés (S24, décision 8) : le montant FACTURÉ est toujours en FCFA entier (`xaf`). `local` n'est qu'une aide d'affichage dans la
// monnaie du client, calculée avec des taux FRAIS (moins de 48 h, fx/freshness). Aucun taux inventé : taux absent ou périmé, dollar ou
// monnaie inconnue → `local` vaut null. EC-PAY-10 : le FCFA de l'Afrique de l'Ouest (XOF) a la même valeur que le XAF, aucun taux n'est lu.
import { sameCfaValue } from '@pubeka/billing';
import { isKnownCurrency } from '@pubeka/shared';
import { convertBetweenCurrencies, type CurrencyRate } from '../fx/convert-between';
import { isFxFresh, type FxAgeFields } from '../fx/freshness';

export interface LocalPrice {
  amount_minor: number;
  currency: string;
  /** Faux pour le XOF : même valeur que le XAF, aucun taux. */
  converted: boolean;
}

export interface PriceView {
  xaf: number;
  local: LocalPrice | null;
}

export type DisplayPricing =
  | { kind: 'none' }
  | { kind: 'same_value'; currency: string }
  | { kind: 'converted'; xaf: CurrencyRate; target: CurrencyRate };

export interface RateRow extends FxAgeFields {
  quote: string;
  rate: number;
}

/** Faut-il lire les taux de change pour cette monnaie d'affichage ? Jamais pour le FCFA, le dollar ou une monnaie inconnue. */
export function needsFxRates(currency: string): boolean {
  return (
    currency !== 'USD' &&
    currency !== 'XAF' &&
    !sameCfaValue('XAF', currency) &&
    isKnownCurrency(currency)
  );
}

function freshestRate(rows: readonly RateRow[], quote: string, now: Date): number | null {
  const latest = rows
    .filter((row) => row.quote === quote)
    .reduce<RateRow | null>(
      (best, row) => (best === null || row.fetched_at > best.fetched_at ? row : best),
      null,
    );
  return latest !== null && isFxFresh(latest, now) ? latest.rate : null;
}

/** Règle de conversion pour la monnaie d'affichage du propriétaire. `rows` : taux du dollar vers XAF et vers la monnaie. */
export function pricingFor(currency: string, rows: readonly RateRow[], now: Date): DisplayPricing {
  if (currency === 'XAF') return { kind: 'none' };
  if (sameCfaValue('XAF', currency)) return { kind: 'same_value', currency };
  if (!needsFxRates(currency)) return { kind: 'none' };
  const xaf = freshestRate(rows, 'XAF', now);
  const target = freshestRate(rows, currency, now);
  if (xaf === null || target === null) return { kind: 'none' };
  return {
    kind: 'converted',
    xaf: { code: 'XAF', perUsd: xaf },
    target: { code: currency, perUsd: target },
  };
}

export function priceView(xaf: number, pricing: DisplayPricing): PriceView {
  switch (pricing.kind) {
    case 'none':
      return { xaf, local: null };
    case 'same_value':
      return { xaf, local: { amount_minor: xaf, currency: pricing.currency, converted: false } };
    case 'converted':
      return {
        xaf,
        local: {
          amount_minor: convertBetweenCurrencies(xaf, pricing.xaf, pricing.target),
          currency: pricing.target.code,
          converted: true,
        },
      };
  }
}
