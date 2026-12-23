// Aiguilleur (LLD §6.6, ARCHITECTURE §8.3, TR-MED-08).
// Règle d'or : le modèle appelé est toujours celui que l'utilisateur a demandé. Le secours est
// seulement renvoyé : l'écran le propose, et rien ne change sans l'accord de l'utilisateur
// (route `fallback`, S21). Un modèle non testé (statut autre que `active`) n'est jamais un secours.
import { AppError } from '@pubeka/contracts';
import { isProviderAvailable, providerUnavailableReason, type ProviderState } from './providers';
import type {
  Capability,
  Catalog,
  CatalogModel,
  ProviderCode,
  RouteDecision,
  RoutingRule,
} from './types';

export type { RouteDecision } from './types';

/** Secours de la règle s'il est testé, actif pour la capacité et chez un fournisseur disponible. */
function usableFallback(
  rule: RoutingRule,
  capability: Capability,
  requestedModelId: string,
  catalog: Catalog,
  providerState: Record<ProviderCode, ProviderState>,
): CatalogModel | null {
  if (!rule.active || rule.fallbackModelId === null) return null;
  if (rule.fallbackModelId === requestedModelId) return null;
  const candidate = catalog.get(rule.fallbackModelId);
  if (candidate?.status !== 'active') return null;
  if (!candidate.capabilities.includes(capability)) return null;
  return isProviderAvailable(providerState[candidate.providerCode]) ? candidate : null;
}

export function chooseModel(args: {
  capability: Capability;
  requestedModelId: string;
  catalog: Catalog;
  rule: RoutingRule;
  providerState: Record<ProviderCode, ProviderState>;
}): RouteDecision {
  const { capability, requestedModelId, catalog, rule, providerState } = args;
  const requested = catalog.get(requestedModelId);
  // Le secours n'est jamais appliqué ici : il accompagne la décision ou l'erreur.
  const fallback = usableFallback(rule, capability, requestedModelId, catalog, providerState);
  const refuse = (reason: string): AppError =>
    new AppError('provider_unavailable', {
      meta: {
        requested_model_id: requestedModelId,
        capability,
        reason,
        fallback_model_id: fallback?.id ?? null,
      },
    });

  if (requested?.status !== 'active') throw refuse('not_active');
  if (!requested.capabilities.includes(capability)) throw refuse('capability_unsupported');
  const unavailable = providerUnavailableReason(providerState[requested.providerCode]);
  if (unavailable !== null) throw refuse(unavailable);
  return { model: requested, fallback, maxWaitS: rule.maxWaitSeconds };
}

/** Vrai quand l'attente dépasse strictement `maxWaitS` sans départ chez le fournisseur ni offre déjà faite. */
export function shouldOfferFallback(
  job: { queued_at: Date; started_at: Date | null; fallback_offered: boolean },
  maxWaitS: number,
  now: Date,
): boolean {
  if (job.fallback_offered || job.started_at !== null) return false;
  return now.getTime() - job.queued_at.getTime() > maxWaitS * 1000;
}
