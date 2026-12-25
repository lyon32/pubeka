import { queue } from '@trigger.dev/sdk';
import { QUEUE_CONCURRENCY } from './queue-limits';

/* eslint-disable @typescript-eslint/no-deprecated -- `concurrencyLimit` garde le même effet (https://trigger.dev/docs/concurrency).
   Ces files sont partagées par plusieurs tâches : passer aux limites nommées change le modèle et demande un essai réel. */

// Déclaration des files auprès de Trigger.dev (ARCHITECTURE §8.4). Une tâche choisit sa file avec `queue: queues.agents`.
export const queues = {
  mediaFal: queue({ name: 'media-fal', concurrencyLimit: QUEUE_CONCURRENCY['media-fal'] }),
  mediaHiggsfield: queue({
    name: 'media-higgsfield',
    concurrencyLimit: QUEUE_CONCURRENCY['media-higgsfield'],
  }),
  mediaByteplusVideo: queue({
    name: 'media-byteplus-video',
    concurrencyLimit: QUEUE_CONCURRENCY['media-byteplus-video'],
  }),
  agents: queue({ name: 'agents', concurrencyLimit: QUEUE_CONCURRENCY.agents }),
  metaPublish: queue({
    name: 'meta-publish',
    concurrencyLimit: QUEUE_CONCURRENCY['meta-publish'],
  }),
  metaSync: queue({ name: 'meta-sync', concurrencyLimit: QUEUE_CONCURRENCY['meta-sync'] }),
  mediaCollect: queue({
    name: 'media-collect',
    concurrencyLimit: QUEUE_CONCURRENCY['media-collect'],
  }),
  mediaSweep: queue({ name: 'media-sweep', concurrencyLimit: QUEUE_CONCURRENCY['media-sweep'] }),
} as const;
