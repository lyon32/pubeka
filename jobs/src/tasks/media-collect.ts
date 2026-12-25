import { task } from '@trigger.dev/sdk';
import { runHandler } from '../dispatcher';
import { mediaCollectHandler } from '../handlers/media-collect';
import { queues } from '../queues';

// Enveloppe Trigger.dev de `media.collect` : trois essais espacés (30 s puis 2 min), EC-CRED-07. La copie ne coûte rien et est rejouable.
export const mediaCollectTask = task({
  id: mediaCollectHandler.id,
  queue: queues.mediaCollect,
  retry: {
    maxAttempts: 3,
    factor: 4,
    minTimeoutInMs: 30_000,
    maxTimeoutInMs: 120_000,
    randomize: false,
  },
  run: (payload: unknown) =>
    runHandler(mediaCollectHandler, payload, { now: () => new Date(), runtime: 'trigger' }),
});
