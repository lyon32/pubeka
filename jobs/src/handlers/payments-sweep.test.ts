// Tâche `payments.sweep` (S25) : le cas d'usage et la base sont simulés ; la logique est prouvée dans `@pubeka/core`
// (billing/payment-sweep.test.ts) et sur la vraie base (apps/web, payments-sweep.int.test.ts).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inlineHandlers } from '../create-dispatcher';
import { runHandler } from '../dispatcher';
import {
  PAYMENTS_SWEEP_CRON,
  PAYMENTS_SWEEP_TASK,
  paymentsSweepHandler,
  paymentsSweepPayloadSchema,
} from './payments-sweep';

const sweep = vi.hoisted(() => vi.fn());
vi.mock('@pubeka/core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sweepPayments: sweep,
}));
vi.mock('@pubeka/db', () => ({ createServiceClient: () => ({ marque: 'service' }) }));
vi.mock('@pubeka/shared', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  parsePaymentJobEnv: () => ({
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_SECRET_KEY: 'sb_secret_test',
    PUBEKA_FAKE_PROVIDERS: 'saspay,email',
  }),
}));

const NOW = new Date('2026-12-28T00:05:00.000Z');
const clean = { reviewed: 2, settled: 1, more: false, failed: {} };

beforeEach(() => {
  sweep.mockReset();
  sweep.mockResolvedValue(clean);
});

describe('payments.sweep', () => {
  it('identifiant, planification toutes les 5 minutes, charge vide stricte, disponible en mode inline', () => {
    expect(PAYMENTS_SWEEP_TASK).toBe('payments.sweep');
    expect(PAYMENTS_SWEEP_CRON).toBe('*/5 * * * *');
    expect(paymentsSweepPayloadSchema.safeParse({}).success).toBe(true);
    expect(paymentsSweepPayloadSchema.safeParse({ paymentId: 'x' }).success).toBe(false);
    expect(inlineHandlers.map((h) => h.id)).toContain(PAYMENTS_SWEEP_TASK);
  });

  it('passe le client service, l’heure du contexte, le faux SasPay et les envois ; rend le bilan', async () => {
    const result = await runHandler(
      paymentsSweepHandler,
      {},
      { now: () => NOW, runtime: 'trigger' },
    );
    expect(result).toEqual(clean);
    const [ctx, deps] = sweep.mock.calls[0] as [
      { svc: unknown; now: () => Date },
      { saspay: unknown; sendReceipt: unknown; sendAlert: unknown },
    ];
    expect(ctx.svc).toEqual({ marque: 'service' });
    expect(ctx.now()).toEqual(NOW);
    expect(typeof deps.sendReceipt).toBe('function');
    expect(typeof deps.sendAlert).toBe('function');
    expect(deps.saspay).toBeDefined();
  });

  it('échec bruyant À LA FIN s’il y a eu des erreurs : codes et nombres seulement', async () => {
    sweep.mockResolvedValue({
      ...clean,
      failed: { 'payment_provider_error:unavailable': 2, internal_error: 1 },
    });
    const error: unknown = await runHandler(
      paymentsSweepHandler,
      {},
      { now: () => NOW, runtime: 'trigger' },
    ).catch((e: unknown) => e);
    expect((error as Error).message).toBe(
      'payments.sweep : 3 opération(s) en échec (payment_provider_error:unavailable×2, internal_error×1).',
    );
  });
});
