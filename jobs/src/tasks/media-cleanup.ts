import { schedules } from '@trigger.dev/sdk';
import { runHandler } from '../dispatcher';
import { MEDIA_CLEANUP_CRON, mediaCleanupHandler } from '../handlers/media-cleanup';
import { queues } from '../queues';

// Enveloppe Trigger.dev de `media.cleanup` : toutes les heures (UTC), même file que le balayage (jamais deux en même temps).
export const mediaCleanupTask = schedules.task({
  id: mediaCleanupHandler.id,
  cron: MEDIA_CLEANUP_CRON,
  queue: queues.mediaSweep,
  retry: { maxAttempts: 1 },
  run: () => runHandler(mediaCleanupHandler, {}, { now: () => new Date(), runtime: 'trigger' }),
});
