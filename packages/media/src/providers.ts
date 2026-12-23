// État d'un fournisseur de médias et budget mensuel (ARCHITECTURE §8.3, TR-MED-08).
// Un fournisseur indisponible rend ses modèles « indisponibles » : l'aiguilleur propose
// alors un secours, il n'en impose jamais.

/** Budget mensuel de chaque fournisseur, en dollars (Q78). Valeur par défaut de `media_providers`. */
export const DEFAULT_MONTHLY_BUDGET_USD = 15;

export interface ProviderState {
  /** Pas de panne en cours et fournisseur non mis en pause. */
  healthy: boolean;
  /** Solde chez le fournisseur sous le seuil d'alerte. */
  balanceLow: boolean;
  /** Dépensé ce mois-ci (UTC), en dollars. */
  monthSpentUsd: number;
  monthBudgetUsd: number;
}

export type ProviderUnavailableReason = 'down' | 'balance_low' | 'budget_reached';

/** Budget atteint dès que la dépense égale le budget : il ne reste plus rien à dépenser. */
export function isBudgetReached(
  state: Pick<ProviderState, 'monthSpentUsd' | 'monthBudgetUsd'>,
): boolean {
  return state.monthSpentUsd >= state.monthBudgetUsd;
}

/** Pourquoi le fournisseur ne peut pas servir une génération, ou `null` s'il le peut. */
export function providerUnavailableReason(state: ProviderState): ProviderUnavailableReason | null {
  if (!state.healthy) return 'down';
  if (state.balanceLow) return 'balance_low';
  if (isBudgetReached(state)) return 'budget_reached';
  return null;
}

export function isProviderAvailable(state: ProviderState): boolean {
  return providerUnavailableReason(state) === null;
}
