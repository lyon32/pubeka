// PUT /api/v1/workspaces/{workspaceId}/pages/active : remplace d'un coup les Pages actives (propriétaire, espace modifiable).
// Le client change de Page quand il veut, jamais plus de Pages actives que la formule ; les publicités des Pages quittées sont mises en
// pause chez Meta (Meta d'abord et confirmé). Rejouable : la même liste ne change rien, donc pas d'`Idempotency-Key` (aucune dépense).
import { replaceActivePages } from '@pubeka/core';
import { api } from '../../../../../../../server/http/routes';
import { controlDeps } from '../../../../campaigns/services';
import { PagesActiveReplaceSchema } from '../../../../meta/schemas';

/** Un lot de 10 campagnes au plus est mis en pause pendant la requête (chacune coûte quelques appels à Meta) ; la tâche planifiée reprend le reste. */
export const maxDuration = 120;

export const PUT = api(
  {
    auth: 'member',
    roles: ['owner'],
    writable: true,
    rateLimit: 'write',
    body: PagesActiveReplaceSchema,
  },
  async (ctx, { body }) => ({
    status: 200,
    body: await replaceActivePages(ctx, body.page_ids, controlDeps()),
  }),
);
