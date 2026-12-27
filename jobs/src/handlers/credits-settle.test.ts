// Tâche `credits.settle` (S24) : le cas d'usage et la base sont simulés ; la logique est prouvée dans `@pubeka/core`
// (billing/settle-credits.test.ts) et sur la vraie base (apps/web, credits-settle.int.test.ts).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inlineHandlers } from '../create-dispatcher';
import { runHandler } from '../dispatcher';
import {
  CREDITS_SETTLE_CRON,
  CREDITS_SETTLE_TASK,
  creditsSettleHandler,
  creditsSettlePayloadSchema,
} from './credits-settle';

const sweep = vi.hoisted(() => vi.fn());
vi.mock('@pubeka/core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  settleCreditsSweep: sweep,
}));
vi.mock('@pubeka/db', () => ({ createServiceClient: () => ({ marque: 'service' }) }));
vi.mock('@pubeka/shared', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  parseFxRefreshEnv: () => ({
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_SECRET_KEY: 'sb_secret_test',
  }),
}));

const NOW = new Date('2026-12-28T00:05:00.000Z');
const clean = { scanned: 2, settled: 2, expired: 4, granted: 20, more: false, failed: {} };

beforeEach(() => {
  sweep.mockReset();
  sweep.mockResolvedValue(clean);
});

describe('credits.settle', () => {
  it('identifiant, planification quotidienne 00:05 UTC, charge vide stricte, disponible en mode inline', () => {
    expect(CREDITS_SETTLE_TASK).toBe('credits.settle');
    expect(CREDITS_SETTLE_CRON).toBe('5 0 * * *');
    expect(creditsSettlePayloadSchema.safeParse({}).success).toBe(true);
    expect(creditsSettlePayloadSchema.safeParse({ workspaceId: 'x' }).success).toBe(false);
    expect(inlineHandlers.map((h) => h.id)).toContain(CREDITS_SETTLE_TASK);
  });

  it('règle avec le client service et l’heure du contexte, rend le bilan', async () => {
    const result = await runHandler(
      creditsSettleHandler,
      {},
      { now: () => NOW, runtime: 'trigger' },
    );
    expect(result).toEqual(clean);
    const [ctx] = sweep.mock.calls[0] as [{ svc: unknown; now: () => Date }];
    expect(ctx.svc).toEqual({ marque: 'service' });
    expect(ctx.now()).toEqual(NOW);
  });

  it('échec bruyant À LA FIN s’il y a eu des erreurs : codes et nombres seulement', async () => {
    sweep.mockResolvedValue({ ...clean, scanned: 3, settled: 1, failed: { internal_error: 2 } });
    const error: unknown = await runHandler(
      creditsSettleHandler,
      {},
      { now: () => NOW, runtime: 'trigger' },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'credits.settle : 2 espace(s) non réglé(s) sur 3 (internal_error×2), 1 réglé(s).',
    );
  });
});
