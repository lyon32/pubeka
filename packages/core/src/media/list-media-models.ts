// GET /media-models : catalogue visible de l'utilisateur, avec les crédits de chaque niveau
// (ARCHITECTURE §8.1, TR-MED-05, TR-MED-06). La logique du catalogue est dans @pubeka/media ;
// ce cas d'usage lit la base et compose l'état des fournisseurs (TR-MED-08).
import { providerBudgetState, unwrap } from '@pubeka/db';
import {
  buildCatalog,
  listModelViews,
  type Capability,
  type MediaModelView,
  type UseCase,
} from '@pubeka/media';
import type { Ctx } from '../context';
import { toProviderStates } from './provider-states';

export { CAPABILITIES as MEDIA_CAPABILITIES, USE_CASES as MEDIA_USE_CASES } from '@pubeka/media';
export type { MediaModelView } from '@pubeka/media';

const MODEL_COLUMNS =
  'id, provider_code, capabilities, display_name, card, max_references, status, recommended_for, sort_order';
// Seules colonnes de `model_quality_levels` lisibles par un utilisateur : jamais le coût ni la marge.
const LEVEL_COLUMNS =
  'model_id, level, unit, credits, durations_allowed, credits_by_duration, est_seconds';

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
      providerState: toProviderStates(
        await providerBudgetState(ctx.svc, ctx.now().toISOString()),
        ctx.now(),
      ),
      query,
      locale: ctx.user.locale,
    }),
  };
}
