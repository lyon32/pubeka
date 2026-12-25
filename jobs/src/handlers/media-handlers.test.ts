// Tâches `media.*` (S21) : identifiants seulement, enregistrées en mode inline, files et cadences, reprise de la copie.
import type * as CoreModule from '@pubeka/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inlineHandlers } from '../create-dispatcher';
import { runHandler } from '../dispatcher';
import { QUEUE_CONCURRENCY } from '../queue-limits';
import { CollectRetry, mediaCollectHandler } from './media-collect';
import { MEDIA_CLEANUP_CRON } from './media-cleanup';
import { mediaDesignPayloadSchema } from './media-design';
import { mediaSubmitPayloadSchema } from './media-submit';
import { MEDIA_SWEEP_CRON } from './media-sweep';

const state = vi.hoisted(() => ({ outcome: { kind: 'retry', tries: 1 } as { kind: string } }));
vi.mock('@pubeka/db', () => ({ createServiceClient: () => ({ marque: 'service' }) }));
vi.mock('@pubeka/core', async (importOriginal) => {
  const original = await importOriginal<typeof CoreModule>();
  return { ...original, collectResult: () => Promise.resolve(state.outcome) };
});

const REF = {
  attemptId: '3d1f0c7e-0000-4000-8000-000000000001',
  jobId: '3d1f0c7e-0000-4000-8000-000000000002',
  workspaceId: '3d1f0c7e-0000-4000-8000-000000000003',
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('tâches media.* (S21)', () => {
  it('S22 media.design est enregistrée ; sa charge ne porte que deux UUID', () => {
    expect(inlineHandlers.map((h) => h.id)).toContain('media.design');
    const ok = { jobId: REF.jobId, workspaceId: REF.workspaceId };
    expect(mediaDesignPayloadSchema.safeParse(ok).success).toBe(true);
    for (const bad of [{}, { ...ok, photoUrl: 'https://x' }, { ...ok, jobId: 'x' }]) {
      expect(mediaDesignPayloadSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('les quatre tâches sont enregistrées pour le mode inline', () => {
    const ids = inlineHandlers.map((h) => h.id);
    for (const id of ['media.submit', 'media.collect', 'media.sweep', 'media.cleanup'])
      expect(ids).toContain(id);
  });

  it('une charge ne porte que trois UUID : aucun champ en plus, aucune clé, aucun fichier', () => {
    expect(mediaSubmitPayloadSchema.safeParse(REF).success).toBe(true);
    for (const bad of [{}, { ...REF, fileUrl: 'https://x' }, { ...REF, attemptId: 'x' }]) {
      expect(mediaSubmitPayloadSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('cadences : balayage toutes les 2 minutes, ménage toutes les heures', () => {
    expect(MEDIA_SWEEP_CRON).toBe('*/2 * * * *');
    expect(MEDIA_CLEANUP_CRON).toBe('0 * * * *');
  });

  it('le balayage et le ménage partagent une file à 1 : jamais deux passes en même temps', () => {
    expect(QUEUE_CONCURRENCY['media-sweep']).toBe(1);
  });

  it('EC-CRED-07 media.collect : une copie à reprendre lève l’erreur sous Trigger.dev (essai suivant), pas en inline', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_ENV', 'development');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://app.localhost:5173');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:54321');
    vi.stubEnv('SUPABASE_SECRET_KEY', 'sb_secret_factice');
    vi.stubEnv('PUBEKA_FAKE_PROVIDERS', 'media');
    const now = () => new Date('2026-12-25T10:00:00Z');
    await expect(
      runHandler(mediaCollectHandler, REF, { now, runtime: 'trigger' }),
    ).rejects.toBeInstanceOf(CollectRetry);
    await expect(runHandler(mediaCollectHandler, REF, { now, runtime: 'inline' })).resolves.toEqual(
      state.outcome,
    );
    state.outcome = { kind: 'delivered' };
    await expect(
      runHandler(mediaCollectHandler, REF, { now, runtime: 'trigger' }),
    ).resolves.toEqual({ kind: 'delivered' });
  });
});
