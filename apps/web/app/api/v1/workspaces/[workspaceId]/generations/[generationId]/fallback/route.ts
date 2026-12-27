// POST .../generations/{generationId}/fallback : accepte le modèle équivalent proposé (202). Une libération et une réservation dans
// une seule transaction : `Idempotency-Key` obligatoire. Les envois du secours sont mis en file sans jamais faire échouer la réponse.
import { acceptFallback, enqueueSubmits, getGeneration } from '@pubeka/core';
import { createLogger } from '@pubeka/shared';
import { api } from '../../../../../../../../server/http/routes';
import { generationIdParam } from '../../../../../generations/params';
import { mediaJobs, mediaRuntime } from '../../../../../generations/services';

const logger = createLogger({ base: { module: 'generations' } });

export const POST = api(
  {
    auth: 'member',
    roles: ['owner', 'editor'],
    writable: true,
    rateLimit: 'write',
    idempotent: true,
  },
  async (ctx, { params }) => {
    const { deps } = mediaRuntime();
    const accepted = await acceptFallback(ctx, deps, generationIdParam(params));
    await enqueueSubmits(mediaJobs(), accepted.provider, accepted.attempts, (error) => {
      logger.warn('Bascule : lancement non abouti (voir la cause), la reprise s’en charge', {
        requestId: ctx.requestId,
        err: error,
      });
    });
    return { status: 202, body: await getGeneration(ctx, deps, accepted.generationId) };
  },
);
