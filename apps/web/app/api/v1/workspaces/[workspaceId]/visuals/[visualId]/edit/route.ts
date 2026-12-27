// POST /api/v1/workspaces/{workspaceId}/visuals/{visualId}/edit : trois formes (voir `editVisual`). Seule `{instruction, scene}` dépense
// des crédits : elle rend 202 avec la génération ; une classification ou une modification de calque ne coûte rien. `Idempotency-Key`
// est exigée sur toute la route (même corps = même résultat, sans second appel IA ni seconde réservation).
import { editVisual, getGeneration, launchGeneration, visualEditRequestSchema } from '@pubeka/core';
import { createLogger } from '@pubeka/shared';
import { api } from '../../../../../../../../server/http/routes';
import { idempotencyKeyOf } from '../../../../../campaigns/params';
import { mediaJobs } from '../../../../../generations/services';
import { visualIdParam } from '../../../../../visuals/params';
import { visualDeps } from '../../../../../visuals/services';

const logger = createLogger({ base: { module: 'visual-edit' } });

export const POST = api(
  {
    auth: 'member',
    roles: ['owner', 'editor'],
    writable: true,
    rateLimit: 'write',
    idempotent: true,
    body: visualEditRequestSchema,
  },
  async (ctx, { params, body, headers }) => {
    const deps = visualDeps();
    const out = await editVisual(ctx, deps, visualIdParam(params), body, idempotencyKeyOf(headers));
    if (out.status === 200) return { status: 200, body: out.body };
    // Une tâche non mise en file ne fait JAMAIS échouer la réponse : `media.sweep` reprend les tentatives restées `prepared`.
    const report = await launchGeneration(mediaJobs(), out.created, ctx.workspace.id, (error) => {
      logger.warn('Modification de scène : lancement non abouti (voir la cause), la reprise s’en charge', {
        requestId: ctx.requestId,
        err: error,
      });
    });
    if (report.failed > 0) {
      logger.warn('Modification de scène : envois à reprendre', {
        requestId: ctx.requestId,
        failed: report.failed,
      });
    }
    return { status: 202, body: await getGeneration(ctx, deps, out.created.generationId) };
  },
);
