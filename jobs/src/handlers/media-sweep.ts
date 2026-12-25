import {
  collectResult,
  enqueueDesign,
  MEDIA_SWEEP_TASK,
  submitAttempt,
  sweepStuck,
  type SweepReport,
} from '@pubeka/core';
import { z } from 'zod';
import type { JobHandlerDefinition } from '../dispatcher';
import { enqueuerFor } from './media-design';
import { mediaTaskContext } from './media-runtime';

// Tâche `media.sweep` (toutes les 2 minutes, S21) : reprend ce qui est resté en route. Elle ne renvoie JAMAIS une requête au
// fournisseur ; les envois restés `prepared` passent par `claim_attempt` (un seul envoi), les résultats reçus sont copiés,
// les générations trop longues sont abandonnées (crédits rendus), la bascule est proposée. Ne chevauche pas une passe précédente
// (file `media-sweep` limitée à 1, voir queues.ts).
export { MEDIA_SWEEP_TASK };
export const MEDIA_SWEEP_CRON = '*/2 * * * *';

export const mediaSweepPayloadSchema = z.strictObject({});
export type MediaSweepPayload = z.infer<typeof mediaSweepPayloadSchema>;

export interface MediaSweepResult extends Omit<SweepReport, 'submit' | 'collect' | 'design'> {
  designed: number;
  submitted: number;
  collected: number;
}

export const mediaSweepHandler: JobHandlerDefinition<MediaSweepPayload, MediaSweepResult> = {
  id: MEDIA_SWEEP_TASK,
  payloadSchema: mediaSweepPayloadSchema,
  run: async (_payload, ctx) => {
    const { ctx: service, runtime } = mediaTaskContext(ctx.now);
    const { submit, collect, design, ...rest } = await sweepStuck(service, runtime.deps);
    // Génération désignée jamais lancée : MÊME clé `media.design:<jobId>` (une tâche déjà lancée n'est pas relancée).
    const jobs = enqueuerFor(ctx);
    for (const ref of design) await enqueueDesign(jobs, ref);
    for (const ref of submit) await submitAttempt(service, runtime.deps, ref);
    for (const ref of collect) await collectResult(service, runtime.deps, ref);
    return {
      ...rest,
      designed: design.length,
      submitted: submit.length,
      collected: collect.length,
    };
  },
};
