// POST /api/v1/workspaces/{workspaceId}/campaigns/{campaignId}/update : modifie une publicité DÉJÀ LANCÉE, sans la recréer (S18b).
// Propriétaire ou éditeur, espace modifiable, `Idempotency-Key` obligatoire (la dépense peut augmenter), bloquée tant que la publication
// réelle n'est pas activée (PUBEKA_META_PUBLISH). Un brouillon se modifie par PATCH sur la campagne.
import { modifyPublishedCampaign } from '@pubeka/core';
import { api } from '../../../../../../../../server/http/routes';
import { campaignIdParam, idempotencyKeyOf } from '../../../../../campaigns/params';
import { modifyCampaignSchema } from '../../../../../campaigns/schemas';
import { controlDeps } from '../../../../../campaigns/services';

export const POST = api(
  {
    auth: 'member',
    roles: ['owner', 'editor'],
    writable: true,
    rateLimit: 'write',
    idempotent: true,
    body: modifyCampaignSchema,
  },
  async (ctx, { params, headers, body }) => {
    idempotencyKeyOf(headers);
    return {
      status: 200,
      body: await modifyPublishedCampaign(ctx, campaignIdParam(params), body, controlDeps()),
    };
  },
);
