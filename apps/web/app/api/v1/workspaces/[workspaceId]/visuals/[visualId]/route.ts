// GET (détail, tout membre) et PATCH (choisir, propriétaire ou éditeur) /api/v1/workspaces/{workspaceId}/visuals/{visualId}.
// Un visuel d'un autre espace est introuvable (404) ; des fichiers supprimés, réservés par le ménage ou échus répondent 410.
import { chooseVisual, getVisualView } from '@pubeka/core';
import { api } from '../../../../../../../server/http/routes';
import { mediaRuntime } from '../../../../generations/services';
import { chooseBody, visualIdParam } from '../../../../visuals/params';

export const GET = api({ auth: 'member', rateLimit: 'read' }, async (ctx, { params }) => ({
  status: 200,
  body: await getVisualView(ctx, mediaRuntime().deps, visualIdParam(params)),
}));

export const PATCH = api(
  { auth: 'member', roles: ['owner', 'editor'], writable: true, rateLimit: 'write', body: chooseBody },
  async (ctx, { params, body }) => ({
    status: 200,
    body: await chooseVisual(ctx, mediaRuntime().deps, visualIdParam(params), body.chosen),
  }),
);
