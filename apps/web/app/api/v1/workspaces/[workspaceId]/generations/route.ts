// POST /api/v1/workspaces/{workspaceId}/generations : lance une génération (202). Action qui dépense des crédits : `Idempotency-Key`
// obligatoire. La route réserve les crédits et écrit les tentatives (une transaction, `core`), puis met les envois en file. Une tâche
// non mise en file ne fait JAMAIS échouer la réponse : `media.sweep` reprend les tentatives restées `prepared`.
import {
  createGeneration,
  enqueueSubmits,
  generationRequestSchema,
  getGeneration,
} from '@pubeka/core';
import { createLogger } from '@pubeka/shared';
import { api } from '../../../../../../server/http/routes';
import { idempotencyKeyOf } from '../../../campaigns/params';
import { mediaJobs, mediaRuntime } from '../../../generations/services';

const logger = createLogger({ base: { module: 'generations' } });

export const POST = api(
  {
    auth: 'member',
    roles: ['owner', 'editor'],
    writable: true,
    rateLimit: 'write',
    idempotent: true,
    body: generationRequestSchema,
  },
  async (ctx, { body, headers }) => {
    const { deps } = mediaRuntime();
    const created = await createGeneration(ctx, deps, body, idempotencyKeyOf(headers));
    const report = await enqueueSubmits(
      mediaJobs(),
      created.provider,
      created.attempts,
      (error) => {
        logger.warn('Génération : envoi non mis en file, la reprise s’en charge', {
          requestId: ctx.requestId,
          err: error,
        });
      },
    );
    if (report.failed > 0) {
      logger.warn('Génération : envois à reprendre', {
        requestId: ctx.requestId,
        failed: report.failed,
      });
    }
    return { status: 202, body: await getGeneration(ctx, deps, created.generationId) };
  },
);
