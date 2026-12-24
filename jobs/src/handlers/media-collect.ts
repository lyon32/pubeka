import {
  attemptRefSchema,
  collectResult,
  MEDIA_COLLECT_TASK,
  type AttemptRef,
  type CollectOutcome,
} from '@pubeka/core';
import type { JobHandlerDefinition } from '../dispatcher';
import { mediaTaskContext } from './media-runtime';

// Tâche `media.collect` (S21) : copie les fichiers d'un résultat reçu dans notre stockage (TR-DON-04). Rejouable sans double effet
// (même chemin, un visuel par emplacement). Trois essais espacés (EC-CRED-07) : sous Trigger.dev, une copie qui échoue lève une erreur
// et le moteur relance (30 s, 2 min) ; au troisième essai le cas d'usage conclut lui-même (crédit rendu), sans nouvelle erreur.
export { MEDIA_COLLECT_TASK };

export class CollectRetry extends Error {
  constructor() {
    super('copie du résultat à reprendre');
    this.name = 'CollectRetry';
  }
}

export const mediaCollectPayloadSchema = attemptRefSchema;
export type MediaCollectPayload = AttemptRef;

export const mediaCollectHandler: JobHandlerDefinition<MediaCollectPayload, CollectOutcome> = {
  id: MEDIA_COLLECT_TASK,
  payloadSchema: mediaCollectPayloadSchema,
  run: async (payload, ctx) => {
    const { ctx: service, runtime } = mediaTaskContext(ctx.now);
    const outcome = await collectResult(service, runtime.deps, payload);
    // En mode inline, la reprise est celle de `media.sweep` : on ne lève pas d'erreur dans la route ou le webhook qui l'a lancée.
    if (outcome.kind === 'retry' && ctx.runtime === 'trigger') throw new CollectRetry();
    return outcome;
  },
};
