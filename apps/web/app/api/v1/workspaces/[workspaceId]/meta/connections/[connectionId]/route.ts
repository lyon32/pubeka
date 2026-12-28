// DELETE /api/v1/workspaces/{workspaceId}/meta/connections/{connectionId} : déconnecter Meta
// (propriétaire, espace modifiable). Refusée (409 `live_campaigns`) tant qu'une publicité de la connexion peut diffuser : le client les met d'abord en pause.
import { disconnectMeta } from '@pubeka/core';
import { api } from '../../../../../../../../server/http/routes';
import { connectionIdParam } from '../../../../../meta/params';

export const DELETE = api(
  { auth: 'member', roles: ['owner'], writable: true, rateLimit: 'write' },
  async (ctx, { params }) => {
    const result = await disconnectMeta(ctx, connectionIdParam(params));
    // 200 seulement quand des publicités restent chez Meta hors de portée (connexion expirée ou retirée) : l'écran renvoie vers Meta.
    return result.live_campaigns_left > 0 ? { status: 200, body: result } : { status: 204 };
  },
);
