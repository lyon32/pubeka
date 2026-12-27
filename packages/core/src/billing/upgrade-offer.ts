// Offre de montée de formule (S25) : ce que l'écran affiche, calculé ici et nulle part ailleurs. Mêmes règles que la base
// (`reserve_checkout`) : le client paie la différence de prix, reçoit la différence de crédits en plus de ceux qui lui restent, et la
// date de fin ne bouge pas. Rien à offrir si la fin de l'abonnement dépasse le mois en cours (la base refuserait la demande).
import { billingMonthAt, upgradeQuote, type PlanPrice } from '@pubeka/billing';

export interface UpgradeOffer {
  /** Différence de prix, ce que le client paie. */
  amountXaf: number;
  /** Prix plein de la formule visée moins la différence : « Tu économises … ». */
  savingsXaf: number;
  extraCredits: number;
  creditsNow: number;
  creditsAfter: number;
  /** Crédits du mois suivant si le client renouvelle la formule visée. */
  nextMonthCredits: number;
  periodEnd: string;
}

export function upgradeOffer(args: {
  current: PlanPrice;
  target: PlanPrice;
  sub: { period_start: string; period_end: string };
  now: Date;
  creditsNow: number;
}): UpgradeOffer | null {
  const { current, target, sub, now, creditsNow } = args;
  if (target.price_xaf <= current.price_xaf) return null;
  const monthEnd = billingMonthAt(new Date(sub.period_start), now).end;
  if (new Date(sub.period_end).getTime() > monthEnd.getTime()) return null;
  const quote = upgradeQuote(current, target, sub);
  return {
    amountXaf: quote.amount_xaf,
    savingsXaf: target.price_xaf - quote.amount_xaf,
    extraCredits: quote.extra_credits,
    creditsNow,
    creditsAfter: creditsNow + quote.extra_credits,
    nextMonthCredits: target.monthly_credits,
    periodEnd: sub.period_end,
  };
}
