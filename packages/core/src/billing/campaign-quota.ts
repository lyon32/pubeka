// Quota de campagnes branché sur les points d'accroche de la publication (S24, EC-CAMP-02, TR-PLA-09). La base tient une ligne par
// campagne et par période (`hold_campaign_quota`) : un clic rejoué, deux clics simultanés ou une tâche rejouée ne comptent jamais deux
// fois. Retenu au clic sur Publier (`beforeSpend`), rendu si la publication échoue (`release`, après que la campagne est passée en
// `released`), jamais retenu pour une republication après refus (la décision est dans `publishCampaign`, EC-CAMP-07).
import { AppError } from '@pubeka/contracts';
import { holdCampaignQuota, releaseCampaignQuota, type ServiceClient } from '@pubeka/db';
import type { PlanCode } from '../context';
import type { PublishHooks } from '../campaigns/publish/publish-types';

/** Formule à proposer quand la limite est atteinte : l'essai ou rien → Starter, Business → aucune. */
export function quotaUpgradeTarget(
  planCode: string | null,
  status: string | null,
): PlanCode | null {
  if (planCode === null || status === 'trialing') return 'starter';
  if (planCode === 'starter') return 'pro';
  if (planCode === 'pro') return 'business';
  return null;
}

export function createCampaignQuotaHooks(
  svc: ServiceClient,
  now: () => Date,
): Required<PublishHooks> {
  return {
    async beforeSpend(campaignId, workspaceId) {
      const hold = await holdCampaignQuota(svc, {
        workspaceId,
        campaignId,
        at: now().toISOString(),
      });
      if (hold.allowed) return;
      throw new AppError('campaign_quota_reached', {
        meta: {
          upgrade_to: quotaUpgradeTarget(hold.planCode, hold.status),
          campaigns_used: hold.used,
          campaigns_limit: hold.limit,
          ...(hold.planCode === null ? { reason: 'trial_not_started' } : {}),
        },
      });
    },
    // La place est déjà retenue en base : rien à décompter de plus quand Meta a reçu la campagne. Le point d'accroche existe pour que
    // la ligne de la campagne passe à `counted` (run-publication.ts), après quoi une libération ne peut plus la rendre.
    afterAccepted: () => Promise.resolve(),
    async release(campaignId, workspaceId) {
      await releaseCampaignQuota(svc, workspaceId, campaignId);
    },
  };
}
