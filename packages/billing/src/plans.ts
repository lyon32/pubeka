// Montants des formules et des crédits (S24, plans-et-credits §1). Fonctions pures, en entiers : aucun taux, aucune TVA
// (décision du 17/10/2026), aucun frais de paiement (S25). Le prix d'une formule vient de la base ; rien n'est codé en dur ici.

export interface PlanPrice {
  code: string;
  price_xaf: number;
  monthly_credits: number;
}

export interface UpgradeQuote {
  /** Différence de prix, en FCFA : ce que le client paie pour monter de formule. */
  amount_xaf: number;
  /** Crédits du mois en plus. */
  extra_credits: number;
  /** La montée de formule ne déplace pas la fin de période. */
  keeps_period_end: true;
}

function assertAmount(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${name} doit être un entier positif`);
}

/**
 * Montée de formule en cours de période : le client paie la différence de prix, reçoit la différence de crédits, et la période
 * garde sa date de fin. Lève si la cible n'est pas plus chère que la formule actuelle.
 */
export function upgradeQuote(
  current: PlanPrice,
  target: PlanPrice,
  period: { period_end: Date | string },
): UpgradeQuote {
  if (Number.isNaN(new Date(period.period_end).getTime()))
    throw new RangeError('Fin de période illisible');
  for (const plan of [current, target]) {
    assertAmount(plan.price_xaf, `Le prix de ${plan.code}`);
    assertAmount(plan.monthly_credits, `Les crédits de ${plan.code}`);
  }
  if (target.price_xaf <= current.price_xaf)
    throw new RangeError(`${target.code} n'est pas une formule supérieure à ${current.code}`);
  return {
    amount_xaf: target.price_xaf - current.price_xaf,
    extra_credits: Math.max(0, target.monthly_credits - current.monthly_credits),
    keeps_period_end: true,
  };
}

export const MAX_CREDITS_PER_PURCHASE = 1000;

/** Prix d'un achat de crédits, en FCFA entiers : quantité de 1 à 1000, prix du crédit entier et positif. */
export function creditsAmountXaf(qty: number, creditPriceXaf: number): number {
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_CREDITS_PER_PURCHASE)
    throw new RangeError(
      `La quantité doit être un entier de 1 à ${String(MAX_CREDITS_PER_PURCHASE)}`,
    );
  if (!Number.isSafeInteger(creditPriceXaf) || creditPriceXaf < 1)
    throw new RangeError('Le prix du crédit doit être un entier positif');
  return qty * creditPriceXaf;
}

/**
 * EC-PAY-10 : le franc CFA de l'Afrique centrale (XAF) et celui de l'Afrique de l'Ouest (XOF) ont la même valeur (1 pour 1).
 * Aucun taux n'est lu, même si la base en contient deux différents : seule l'unité d'affichage change.
 */
export function isCfaFranc(code: string): boolean {
  return code === 'XAF' || code === 'XOF';
}

export function sameCfaValue(a: string, b: string): boolean {
  return isCfaFranc(a) && isCfaFranc(b);
}
