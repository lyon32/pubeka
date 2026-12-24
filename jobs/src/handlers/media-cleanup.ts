import { MEDIA_CLEANUP_TASK, purgeExpiredVisuals } from '@pubeka/core';
import { z } from 'zod';
import type { JobHandlerDefinition } from '../dispatcher';
import { mediaTaskContext } from './media-runtime';

// Tâche `media.cleanup` (toutes les heures, S21) : supprime les fichiers des visuels de plus de 7 jours qu'aucune campagne n'utilise
// (TR-DON-02). Reprise sans perte : une suppression en échec reste à refaire à la passe suivante.
export { MEDIA_CLEANUP_TASK };
export const MEDIA_CLEANUP_CRON = '0 * * * *';

export const mediaCleanupPayloadSchema = z.strictObject({});
export type MediaCleanupPayload = z.infer<typeof mediaCleanupPayloadSchema>;

export const mediaCleanupHandler: JobHandlerDefinition<
  MediaCleanupPayload,
  { purged: number; failed: number }
> = {
  id: MEDIA_CLEANUP_TASK,
  payloadSchema: mediaCleanupPayloadSchema,
  run: (_payload, ctx) => {
    const { ctx: service, runtime } = mediaTaskContext(ctx.now);
    return purgeExpiredVisuals(service, runtime.deps);
  },
};
