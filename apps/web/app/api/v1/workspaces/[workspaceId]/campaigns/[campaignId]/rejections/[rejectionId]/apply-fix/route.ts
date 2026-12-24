// POST /api/v1/workspaces/{workspaceId}/campaigns/{campaignId}/rejections/{rejectionId}/apply-fix : « Appliquer la correction » (202).
// Propriétaire ou éditeur, espace modifiable, `Idempotency-Key` obligatoire (UUID). Sans quota (EC-CAMP-07) : la publicité refusée est
// MODIFIÉE chez Meta (S18b) ; si elle n'y existe plus, la campagne repart par la tâche `campaign.publish`. Bloquée tant que la
// publication réelle n'est pas activée (PUBEKA_META_PUBLISH).
import { applyRejectionFix } from '@pubeka/core';
import { api } from '../../../../../../../../../../server/http/routes';
import {
  campaignIdParam,
  idempotencyKeyOf,
  rejectionIdParam,
} from '../../../../../../../campaigns/params';
import { rejectionFixDeps } from '../../../../../../../campaigns/services';

export const POST = api(
  {
    auth: 'member',
    roles: ['owner', 'editor'],
    writable: true,
    rateLimit: 'write',
    idempotent: true,
  },
  async (ctx, { params, headers }) => ({
    status: 202,
    body: await applyRejectionFix(
      ctx,
      campaignIdParam(params),
      rejectionIdParam(params),
      { idempotencyKey: idempotencyKeyOf(headers) },
      rejectionFixDeps(),
    ),
  }),
);
