import {
  attemptRefSchema,
  MEDIA_SUBMIT_TASK,
  submitAttempt,
  type AttemptRef,
  type SubmitAttemptOutcome,
} from '@pubeka/core';
import type { JobHandlerDefinition } from '../dispatcher';
import { mediaTaskContext } from './media-runtime';

// Tâche `media.submit` (S21) : envoie UNE tentative au fournisseur. Identifiants seulement. `claim_attempt` garantit un seul envoi ;
// un résultat incertain n'est JAMAIS renvoyé (TR-MED-10, EC-META-05) : un seul essai (`maxAttempts` 1), file propre au fournisseur.
export { MEDIA_SUBMIT_TASK };

export const mediaSubmitPayloadSchema = attemptRefSchema;
export type MediaSubmitPayload = AttemptRef;

export const mediaSubmitHandler: JobHandlerDefinition<MediaSubmitPayload, SubmitAttemptOutcome> = {
  id: MEDIA_SUBMIT_TASK,
  payloadSchema: mediaSubmitPayloadSchema,
  run: (payload, ctx) => {
    const { ctx: service, runtime } = mediaTaskContext(ctx.now);
    return submitAttempt(service, runtime.deps, payload);
  },
};
