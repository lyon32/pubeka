import {
  createVisualDeps,
  designGeneration,
  designRefSchema,
  MEDIA_DESIGN_TASK,
  type DesignOutcome,
  type DesignRef,
  type JobEnqueuer,
} from '@pubeka/core';
import { parseCampaignExplainEnv } from '@pubeka/shared';
import { tasks } from '@trigger.dev/sdk';
import type { JobContext, JobHandlerDefinition, JobDispatcher } from '../dispatcher';
import { mediaTaskContext } from './media-runtime';

// Tâche `media.design` (S22) : le Designer et le détourage d'une génération, AVANT tout envoi payant. Identifiants seulement.
// Rejouable : le design s'écrit une seule fois ; rejouée, elle n'appelle ni l'IA ni fal et ré-enfile seulement les envois
// (`media.submit:<attemptId>`, idempotents). Un seul essai (`maxAttempts` 1) : l'IA et le détourage ne sont jamais relancés seuls ;
// une génération restée sans design est abandonnée par `media.sweep` (30 minutes), crédits rendus.
export { MEDIA_DESIGN_TASK };

export const mediaDesignPayloadSchema = designRefSchema;
export type MediaDesignPayload = DesignRef;

let inline: JobDispatcher | undefined;

/** Lance les `media.submit` : Trigger.dev depuis une tâche ; en mode `inline` (développement, tests) le lanceur local. */
export function enqueuerFor(ctx: JobContext): JobEnqueuer {
  return {
    async enqueue(taskId, payload, idempotencyKey, options) {
      if (ctx.runtime === 'trigger') {
        await tasks.trigger(taskId, payload, {
          idempotencyKey,
          ...(options?.queue === undefined ? {} : { queue: options.queue }),
        });
        return;
      }
      // Import différé : `create-dispatcher` importe ce gestionnaire (cycle sinon).
      const { createJobDispatcher } = await import('../create-dispatcher');
      const { getEnv } = await import('@pubeka/shared');
      inline ??= createJobDispatcher(getEnv());
      await inline.dispatch(taskId, payload, {
        idempotencyKey,
        ...(options?.queue === undefined ? {} : { queue: options.queue }),
      });
    },
  };
}

export const mediaDesignHandler: JobHandlerDefinition<MediaDesignPayload, DesignOutcome> = {
  id: MEDIA_DESIGN_TASK,
  payloadSchema: mediaDesignPayloadSchema,
  run: (payload, ctx) => {
    const { ctx: service, runtime } = mediaTaskContext(ctx.now);
    const deps = createVisualDeps(runtime.deps, parseCampaignExplainEnv(), enqueuerFor(ctx));
    return designGeneration(service, deps, payload);
  },
};
