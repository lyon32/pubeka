// Bascule PROPOSÉE (jamais imposée) : attente > max_wait_seconds, panne, solde bas ou budget atteint (TR-MED-08).
import {
  providerUnavailableReason,
  shouldOfferFallback,
  type ProviderCode,
  type ProviderState,
} from '@pubeka/media';
import type { GenerationJob, ModelForGeneration, RoutingInfo } from './ports';

export type OfferReason = 'waiting' | 'down' | 'balance_low' | 'budget_reached';

/** Pourquoi proposer le secours maintenant, ou `null`. Un fournisseur déjà commencé (started_at) n'en propose pas. */
export function offerReason(
  job: GenerationJob,
  origin: ModelForGeneration | null,
  rule: RoutingInfo | null,
  states: Record<ProviderCode, ProviderState>,
  now: Date,
): OfferReason | null {
  if (job.fallbackAccepted || job.startedAt !== null) return null;
  if (job.status !== 'queued') return null;
  if (rule?.active !== true || rule.fallbackModelId === null) return null;
  if (
    shouldOfferFallback(
      { queued_at: job.queuedAt, started_at: job.startedAt, fallback_offered: false },
      rule.maxWaitSeconds,
      now,
    )
  ) {
    return 'waiting';
  }
  if (origin === null) return 'down';
  return providerUnavailableReason(states[origin.providerCode]);
}
