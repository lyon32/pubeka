import { task } from '@trigger.dev/sdk';
import { runHandler } from '../dispatcher';
import { mediaDesignHandler } from '../handlers/media-design';
import { queues } from '../queues';

// Enveloppe Trigger.dev de `media.design` : file `agents`, UN seul essai (ni l'IA ni le détourage ne repartent seuls ; la reprise est
// `media.sweep`). Le rendu des calques (sharp, satori) est externalisé dans trigger.config.ts.
export const mediaDesignTask = task({
  id: mediaDesignHandler.id,
  queue: queues.agents,
  retry: { maxAttempts: 1 },
  run: (payload: unknown) =>
    runHandler(mediaDesignHandler, payload, { now: () => new Date(), runtime: 'trigger' }),
});
