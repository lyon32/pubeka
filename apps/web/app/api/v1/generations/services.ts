import 'server-only';
// Services des routes « générations » et du webhook des fournisseurs : fournisseurs (réels ou faux selon PUBEKA_FAKE_PROVIDERS),
// interrupteur PUBEKA_MEDIA_GENERATE et lancement des tâches (Trigger.dev, ou `inline` en développement et en test).
import { createMediaRuntime, type JobEnqueuer, type MediaRuntime } from '@pubeka/core';
import { createServiceClient } from '@pubeka/db';
import { createJobDispatcher, type JobDispatcher } from '@pubeka/jobs';
import { getEnv } from '@pubeka/shared';

let runtimeDefault: MediaRuntime | undefined;
let runtimeOverride: MediaRuntime | undefined;

export function mediaRuntime(): MediaRuntime {
  if (runtimeOverride !== undefined) return runtimeOverride;
  const env = getEnv();
  runtimeDefault ??= createMediaRuntime(
    env,
    createServiceClient({
      url: env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL,
      secretKey: env.SUPABASE_SECRET_KEY,
    }),
    () => new Date(),
  );
  return runtimeDefault;
}

let dispatcher: JobDispatcher | undefined;
let jobsOverride: JobEnqueuer | undefined;

export function mediaJobs(): JobEnqueuer {
  if (jobsOverride !== undefined) return jobsOverride;
  return {
    async enqueue(taskId, payload, idempotencyKey, options) {
      dispatcher ??= createJobDispatcher(getEnv());
      await dispatcher.dispatch(taskId, payload, {
        idempotencyKey,
        ...(options?.queue === undefined ? {} : { queue: options.queue }),
      });
    },
  };
}

/** Tests d'intégration seulement : remplace le lanceur de tâches et/ou les fournisseurs. Refusé en production. */
export function overrideMedia(
  options: { jobs?: JobEnqueuer; runtime?: MediaRuntime } | undefined,
): void {
  if (getEnv().NEXT_PUBLIC_APP_ENV === 'production') {
    throw new Error('overrideMedia est réservé aux tests');
  }
  jobsOverride = options?.jobs;
  runtimeOverride = options?.runtime;
}
