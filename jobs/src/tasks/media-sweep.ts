import { schedules } from '@trigger.dev/sdk';
import { runHandler } from '../dispatcher';
import { MEDIA_SWEEP_CRON, mediaSweepHandler } from '../handlers/media-sweep';
import { queues } from '../queues';

// Enveloppe Trigger.dev de `media.sweep` (https://trigger.dev/docs/tasks/scheduled) : toutes les 2 minutes (UTC), file `media-sweep`
// limitée à 1 : une passe ne chevauche jamais la précédente. UN seul essai : la passe suivante réessaie.
export const mediaSweepTask = schedules.task({
  id: mediaSweepHandler.id,
  cron: MEDIA_SWEEP_CRON,
  queue: queues.mediaSweep,
  retry: { maxAttempts: 1 },
  run: () => runHandler(mediaSweepHandler, {}, { now: () => new Date(), runtime: 'trigger' }),
});
