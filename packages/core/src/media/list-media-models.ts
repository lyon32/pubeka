// GET /media-models : catalogue visible de l'utilisateur, avec les crédits de chaque niveau
// (ARCHITECTURE §8.1, TR-MED-05, TR-MED-06). La logique du catalogue est dans @pubeka/media ;
// ce cas d'usage lit la base et compose l'état des fournisseurs (TR-MED-08).
import { unwrap } from '@pubeka/db';
import {
  buildCatalog,
  DEFAULT_MONTHLY_BUDGET_USD,
  listModelViews,
  type Capability,
  type MediaModelView,
  type ProviderCode,
  type ProviderState,
  type UseCase,
} from '@pubeka/media';
import type { Ctx } from '../context';

export { CAPABILITIES as MEDIA_CAPABILITIES, USE_CASES as MEDIA_USE_CASES } from '@pubeka/media';
export type { MediaModelView } from '@pubeka/media';

const MODEL_COLUMNS =
  'id, provider_code, capabilities, display_name, card, max_references, status, recommended_for, sort_order';
// Seules colonnes de `model_quality_levels` lisibles par un utilisateur : jamais le coût ni la marge.
const LEVEL_COLUMNS =
  'model_id, level, unit, credits, durations_allowed, credits_by_duration, est_seconds';

/** Premier jour du mois courant en UTC (`provider_usage.month`, type date). */
function monthStart(now: Date): string {
  return `${String(now.getUTCFullYear())}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

/**
 * État de chaque fournisseur : en pause ou absent de `media_providers` = indisponible ; budget lu
 * dans `media_providers`, dépense du mois dans `provider_usage`. Les deux tables sont réservées à
 * l'administration par la RLS : lues avec le client service, et jamais renvoyées telles quelles.
 * Le solde bas viendra de la tâche horaire (S21).
 */
async function providerStates(ctx: Ctx): Promise<Record<ProviderCode, ProviderState>> {
  const providers = unwrap(
    await ctx.svc.from('media_providers').select('code, status, monthly_budget_usd'),
  );
  const usage = unwrap(
    await ctx.svc
      .from('provider_usage')
      .select('provider_code, spent_usd')
      .eq('month', monthStart(ctx.now())),
  );
  const spent = new Map(usage.map((u) => [u.provider_code, u.spent_usd]));
  const state = (code: ProviderCode): ProviderState => {
    const row = providers.find((p) => p.code === code);
    return {
      healthy: row?.status === 'active',
      balanceLow: false,
      monthSpentUsd: spent.get(code) ?? 0,
      monthBudgetUsd: row === undefined ? DEFAULT_MONTHLY_BUDGET_USD : row.monthly_budget_usd,
    };
  };
  return { fal: state('fal'), higgsfield: state('higgsfield'), byteplus: state('byteplus') };
}

export async function listMediaModels(
  ctx: Ctx,
  query: { capability?: Capability | undefined; use_case?: UseCase | undefined },
): Promise<{ data: MediaModelView[] }> {
  // La RLS ne laisse déjà lire que les modèles `active` ; le filtre est répété (SECURITY_NOTES §2).
  const models = unwrap(
    await ctx.db.from('media_models').select(MODEL_COLUMNS).eq('status', 'active'),
  );
  if (models.length === 0) return { data: [] };
  const levels = unwrap(
    await ctx.db
      .from('model_quality_levels')
      .select(LEVEL_COLUMNS)
      .in(
        'model_id',
        models.map((m) => m.id),
      ),
  );
  return {
    data: listModelViews({
      catalog: buildCatalog(models, levels),
      providerState: await providerStates(ctx),
      query,
      locale: ctx.user.locale,
    }),
  };
}
