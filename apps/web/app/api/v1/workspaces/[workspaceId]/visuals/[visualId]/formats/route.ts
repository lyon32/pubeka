// POST /api/v1/workspaces/{workspaceId}/visuals/{visualId}/formats : un autre format, gratuit (recadrage par le code, sans IA).
// Idempotent par nature : un format déjà créé est rendu tel quel.
import { createVisualFormat, presentStored } from '@pubeka/core';
import { api } from '../../../../../../../../server/http/routes';
import { mediaRuntime } from '../../../../../generations/services';
import { formatBody, visualIdParam } from '../../../../../visuals/params';

export const POST = api(
  { auth: 'member', roles: ['owner', 'editor'], writable: true, rateLimit: 'write', body: formatBody },
  async (ctx, { params, body }) => {
    const { deps } = mediaRuntime();
    const visualId = visualIdParam(params);
    await createVisualFormat(ctx, deps, visualId, body.format);
    return { status: 200, body: await presentStored(ctx, deps, visualId) };
  },
);
