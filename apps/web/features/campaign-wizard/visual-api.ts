'use client';
// Choix du visuel de la campagne (APPFLOW §8.4) : `PATCH /campaigns/{id}` avec `{ version, visual_id }` SEUL. Le serveur décide
// sous verrou ; l'écran traduit chaque refus en une phrase et une issue (jamais « Erreur 410 »).
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, apiFetch } from '../../lib/api';
import { campaignKey, CampaignSchema } from './proposal-api';
import { readinessKey } from './publish-api';

export type VisualChoiceProblem =
  'not_found' | 'not_editable' | 'stale' | 'deleted' | 'reserved' | 'expired' | 'other';

/** Un échec du choix en un cas d'écran : codes de la liste fermée (404, 409 `conflict`, 410 `gone`) et leur `meta.reason`. */
export function choiceProblem(error: unknown): VisualChoiceProblem {
  if (!(error instanceof ApiError)) return 'other';
  const reason = error.problem?.meta?.reason;
  if (error.status === 404) return 'not_found';
  if (error.status === 409) {
    if (reason === 'campaign_not_editable') return 'not_editable';
    if (reason === 'stale_version') return 'stale';
    return 'other';
  }
  if (error.status === 410) {
    if (reason === 'visual_reserved') return 'reserved';
    if (reason === 'visual_expired') return 'expired';
    return 'deleted';
  }
  return 'other';
}

export interface ChooseVisualVars {
  /** Version de la campagne lue à l'instant du clic (verrou optimiste, EC-TEAM-08). */
  version: number;
  /** `null` : retour à la photo envoyée à l'étape Sources. */
  visualId: string | null;
}

export function useChooseCampaignVisual(workspaceId: string, campaignId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (vars: ChooseVisualVars) =>
      apiFetch(`/workspaces/${workspaceId}/campaigns/${campaignId}`, CampaignSchema, {
        method: 'PATCH',
        body: { version: vars.version, visual_id: vars.visualId },
      }),
    onSuccess: (campaign) => {
      client.setQueryData(campaignKey(workspaceId, campaignId), campaign);
      // Retirée, pas seulement marquée périmée : l'Aperçu servirait l'ancienne image (la photo) sous la légende du nouveau visuel.
      client.removeQueries({ queryKey: readinessKey(workspaceId, campaignId) });
      // « Utilisé en campagne » change sur l'ancien et le nouveau visuel.
      void client.invalidateQueries({ queryKey: ['visuals', workspaceId] });
      void client.invalidateQueries({ queryKey: ['visual', workspaceId] });
    },
    onError: (error) => {
      // Version périmée ou campagne changée : on relit la dernière version pour que « Réessayer » parte avec la bonne.
      if (choiceProblem(error) === 'stale' || choiceProblem(error) === 'not_editable')
        void client.invalidateQueries({ queryKey: campaignKey(workspaceId, campaignId) });
    },
  });
}
