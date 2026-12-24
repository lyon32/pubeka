// POST .../generations/{generationId}/cancel : annule tant que le fournisseur n'a pas commencé (EC-CRED-08), crédits rendus.
// Rendre l'argent n'est jamais refusé à un espace en lecture seule ou verrouillé (seule la suspension refuse) : `writable: 'not_suspended'`, `allowLocked`. Déjà annulée : 200, rien n'est rendu deux fois.
import { cancelGeneration, getGeneration } from '@pubeka/core';
import { api } from '../../../../../../../../server/http/routes';
import { generationIdParam } from '../../../../../generations/params';
import { mediaRuntime } from '../../../../../generations/services';

export const POST = api(
  {
    auth: 'member',
    roles: ['owner', 'editor'],
    writable: 'not_suspended',
    allowLocked: true,
    rateLimit: 'write',
  },
  async (ctx, { params }) => {
    const { deps } = mediaRuntime();
    const id = generationIdParam(params);
    await cancelGeneration(ctx, deps, id);
    return { status: 200, body: await getGeneration(ctx, deps, id) };
  },
);
