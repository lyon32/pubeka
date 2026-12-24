// État des fournisseurs de médias (TR-MED-08), partagé par le catalogue (GET /media-models) et les générations.
// Appuyé sur `provider_budget_state` : le budget tient dépensé + engagé (estimations des tentatives non terminées).
import type { ProviderBudgetState } from '@pubeka/db';
import { DEFAULT_MONTHLY_BUDGET_USD, type ProviderCode, type ProviderState } from '@pubeka/media';
import { BALANCE_MAX_AGE_MS, LOW_BALANCE_USD } from '../generations/generation-config';

/**
 * - fournisseur absent de la base ou en pause : indisponible ;
 * - solde absent, jamais lu ou périmé : pas « bas » (valeur renseignée en S31) ;
 * - budget : dépensé + engagé.
 */
export function toProviderStates(
  rows: readonly ProviderBudgetState[],
  now: Date,
): Record<ProviderCode, ProviderState> {
  const state = (code: ProviderCode): ProviderState => {
    const row = rows.find((r) => r.providerCode === code);
    if (row === undefined) {
      return {
        healthy: false,
        balanceLow: false,
        monthSpentUsd: 0,
        monthBudgetUsd: DEFAULT_MONTHLY_BUDGET_USD,
      };
    }
    const fresh =
      row.balanceCheckedAt !== null &&
      now.getTime() - new Date(row.balanceCheckedAt).getTime() <= BALANCE_MAX_AGE_MS;
    return {
      healthy: row.status === 'active',
      balanceLow: row.balanceUsd !== null && fresh && row.balanceUsd < LOW_BALANCE_USD,
      monthSpentUsd: row.spentUsd + row.committedUsd,
      monthBudgetUsd: row.monthlyBudgetUsd,
    };
  };
  const out = { fal: state('fal'), higgsfield: state('higgsfield'), byteplus: state('byteplus') };
  return out;
}
