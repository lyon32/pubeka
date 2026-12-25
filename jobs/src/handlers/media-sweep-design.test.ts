// S22 : `media.sweep` relance `media.design` d'une génération restée sans design, avec la même clé que le lancement d'origine.
import type * as CoreModule from '@pubeka/core';
import { enqueueDesign } from '@pubeka/core';
import { describe, expect, it, vi } from 'vitest';
import { InlineJobDispatcher, registerHandler, type JobHandlerDefinition } from '../dispatcher';
import { mediaDesignPayloadSchema } from './media-design';
import { mediaSweepHandler } from './media-sweep';

const REF = {
  jobId: '3d1f0c7e-0000-4000-8000-000000000002',
  workspaceId: '3d1f0c7e-0000-4000-8000-000000000003',
};
const state = vi.hoisted(() => ({ enqueued: [] as unknown[] }));

vi.mock('@pubeka/db', () => ({ createServiceClient: () => ({ marque: 'service' }) }));
vi.mock('@pubeka/core', async (importOriginal) => {
  const original = await importOriginal<typeof CoreModule>();
  return {
    ...original,
    sweepStuck: () =>
      Promise.resolve({
        submit: [],
        collect: [],
        design: [REF],
        madeAmbiguous: 0,
        abandoned: 0,
        collecting: 0,
        fallbacksOffered: 0,
      }),
    enqueueDesign: (_jobs: unknown, ref: unknown) => {
      state.enqueued.push(ref);
      return Promise.resolve();
    },
  };
});

describe('S22 media.sweep reprend media.design', () => {
  it('une génération désignée jamais lancée : le balayage met media.design en file', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:54321');
    vi.stubEnv('SUPABASE_SECRET_KEY', 'sb_secret_test');
    vi.stubEnv('NEXT_PUBLIC_APP_ENV', 'development');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:5173');
    const out = await mediaSweepHandler.run({}, { now: () => new Date(), runtime: 'inline' });
    expect(out.designed).toBe(1);
    expect(state.enqueued).toEqual([REF]);
  });

  it('une tâche déjà lancée n’est jamais relancée : même clé, une seule exécution', async () => {
    const real = await vi.importActual<typeof CoreModule>('@pubeka/core');
    let runs = 0;
    const handler: JobHandlerDefinition<typeof REF, null> = {
      id: 'media.design',
      payloadSchema: mediaDesignPayloadSchema,
      run: () => {
        runs += 1;
        return Promise.resolve(null);
      },
    };
    const dispatcher = new InlineJobDispatcher({ handlers: [registerHandler(handler)] });
    const jobs = {
      enqueue: async (task: string, payload: unknown, key: string) => {
        await dispatcher.dispatch(task, payload, { idempotencyKey: key });
      },
    };
    await real.enqueueDesign(jobs, REF);
    await real.enqueueDesign(jobs, REF);
    expect(runs).toBe(1);
    expect(typeof enqueueDesign).toBe('function');
  });
});
