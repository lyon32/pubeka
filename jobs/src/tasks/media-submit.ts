import { task } from '@trigger.dev/sdk';
import { runHandler } from '../dispatcher';
import { mediaSubmitHandler } from '../handlers/media-submit';
import { queues } from '../queues';

// Enveloppe Trigger.dev de `media.submit`. File par défaut : `media-fal` ; la route la remplace au lancement par la file du fournisseur
// (`media-fal` ou `media-higgsfield`, limites de simultanéité de chaque compte). UN seul essai : un envoi payant ne repart jamais seul.
export const mediaSubmitTask = task({
  id: mediaSubmitHandler.id,
  queue: queues.mediaFal,
  retry: { maxAttempts: 1 },
  run: (payload: unknown) =>
    runHandler(mediaSubmitHandler, payload, { now: () => new Date(), runtime: 'trigger' }),
});
