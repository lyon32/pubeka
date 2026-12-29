// Chaque tâche PLANIFIÉE démarre avec ses seules variables (S16b). Les vraies planifications (`tasks/`, `schedules/`) sont chargées et
// lancées ; la configuration, le connecteur Meta et la passerelle IA sont construits pour de vrai. Seuls le SDK Trigger.dev, la base et
// les cas d'usage sont simulés : aucun appel réseau. Une nouvelle planification sans ligne dans `MINIMAL` fait échouer ce test.
import { readdirSync } from 'node:fs';
import type * as CoreModule from '@pubeka/core';
import { ENV_FIELDS } from '@pubeka/shared';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface Scheduled {
  id: string;
  run: () => Promise<unknown>;
}

const state = vi.hoisted(() => ({
  scheduled: [] as { id: string; run: () => Promise<unknown> }[],
  used: [] as string[],
  rejections: 0,
}));

vi.mock('@trigger.dev/sdk', () => ({
  queue: (options: unknown) => options,
  task: (options: unknown) => options,
  schedules: {
    task: (options: { id: string; run: () => Promise<unknown> }) => {
      state.scheduled.push(options);
      return options;
    },
  },
}));
vi.mock('@pubeka/db', () => ({ createServiceClient: () => ({ marque: 'service' }) }));
vi.mock('@pubeka/core', async (importOriginal) => {
  const original = await importOriginal<typeof CoreModule>();
  const done = (name: string, report: unknown) => () => {
    state.used.push(name);
    return Promise.resolve(report);
  };
  return {
    ...original,
    refreshExchangeRates: done('fx', {}),
    settleCreditsSweep: done('settle', {
      scanned: 0,
      settled: 0,
      expired: 0,
      granted: 0,
      more: false,
      failed: {},
    }),
    sweepPayments: done('payments', {
      webhooks: 0,
      webhooksAbandoned: 0,
      reviewed: 0,
      settled: 0,
      closed: 0,
      cancelled: 0,
      expiredWithoutSession: 0,
      closedReread: 0,
      receipts: 0,
      alerts: 0,
      more: false,
      failed: {},
    }),
    reconcilePublications: done('reconcile', {}),
    pauseLockedWorkspaces: done('pause', { workspaces: 0, paused: 0, failed: [] }),
    // Seconde passe de la même tâche (Pages non gardées) : mêmes variables, aucun cas d'usage supplémentaire à compter.
    pauseInactivePageWorkspaces: () => Promise.resolve({ workspaces: 0, paused: 0, failed: [] }),
    syncCampaignStats: done('stats', {}),
    syncCampaignStatuses: () => {
      state.used.push('status');
      return Promise.resolve({ scanned: 1, rejections: state.rejections });
    },
    explainPendingRejections: done('explain', { explained: 1, failed: 0, skipped: 0 }),
    sweepStuck: () => {
      state.used.push('sweep');
      return Promise.resolve({
        submit: [],
        collect: [],
        design: [],
        madeAmbiguous: 0,
        abandoned: 0,
        collecting: 0,
        fallbacksOffered: 0,
      });
    },
    purgeExpiredVisuals: done('cleanup', { purged: 0, failed: 0 }),
  };
});

const SUPABASE = {
  NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
  SUPABASE_SECRET_KEY: 'sb_secret_factice',
};
const META = {
  ...SUPABASE,
  NEXT_PUBLIC_APP_ENV: 'production',
  TOKEN_ENCRYPTION_KEYS: JSON.stringify({ k1: Buffer.alloc(32, 7).toString('base64') }),
  TOKEN_ENCRYPTION_ACTIVE_KEY_ID: 'k1',
  META_APP_ID: '123456789012345',
  META_APP_SECRET: 'ab'.repeat(16),
};
const MEDIA = {
  ...SUPABASE,
  NEXT_PUBLIC_APP_ENV: 'production',
  NEXT_PUBLIC_APP_URL: 'https://app.pubeka.com',
};
// Tâche des paiements : Supabase et SasPay (adresse de TEST hors production) et l'adresse de l'alerte (obligatoire avec une clé SasPay).
// L'envoi d'e-mails est facultatif ici : sans clé Resend, un reçu reste à reprendre.
const PAYMENTS = {
  ...SUPABASE,
  NEXT_PUBLIC_APP_ENV: 'development',
  SASPAY_API_URL: 'https://sandbox-api.saspay.me/api/v1',
  SASPAY_SECRET_KEY: 'sk_test_factice',
  PAYMENT_ALERT_EMAIL: 'gestion@example.com',
};
const EXPLAIN = {
  ...SUPABASE,
  NEXT_PUBLIC_APP_ENV: 'production',
  OPENROUTER_API_KEY: 'cle-ia-factice',
};

/** Variables suffisantes ET nécessaires de chaque planification, et le cas d'usage qu'elle doit atteindre. */
const MINIMAL: Record<string, { env: Record<string, string>; reaches: string }> = {
  'campaign.explain-rejections': { env: EXPLAIN, reaches: 'explain' },
  'campaign.lock-pause': { env: META, reaches: 'pause' },
  'campaign.reconcile': { env: META, reaches: 'reconcile' },
  'campaign.sync-stats.hourly': { env: META, reaches: 'stats' },
  'campaign.sync-status.poll': { env: META, reaches: 'status' },
  'credits.settle': { env: SUPABASE, reaches: 'settle' },
  'fx.refresh': { env: SUPABASE, reaches: 'fx' },
  'media.cleanup': { env: MEDIA, reaches: 'cleanup' },
  'media.sweep': { env: MEDIA, reaches: 'sweep' },
  'payments.sweep': { env: PAYMENTS, reaches: 'payments' },
};
const REQUIRED = Object.entries(MINIMAL).flatMap(([id, { env }]) =>
  Object.keys(env).map((name) => ({ id, name })),
);

function stubOnly(env: Record<string, string>): void {
  for (const name of Object.keys(ENV_FIELDS)) vi.stubEnv(name, env[name] ?? '');
}

function scheduledTask(id: string): Scheduled {
  const found = state.scheduled.find((task) => task.id === id);
  if (found === undefined) throw new Error(`planification introuvable : ${id}`);
  return found;
}

/** Message de l'erreur et de sa cause : c'est là que la variable manquante est nommée. */
function messagesOf(error: unknown): string {
  if (!(error instanceof Error)) return '';
  return `${error.message} ${messagesOf(error.cause)}`;
}

beforeAll(async () => {
  for (const folder of ['tasks', 'schedules']) {
    for (const file of readdirSync(new URL(`../${folder}/`, import.meta.url))) {
      await import(new URL(`../${folder}/${file}`, import.meta.url).href);
    }
  }
}, 60_000);
beforeEach(() => {
  state.used.length = 0;
  state.rejections = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('S16b — variables minimales des tâches planifiées', () => {
  it('toutes les planifications déclarées sont couvertes par ce test', () => {
    expect(state.scheduled.map((task) => task.id).sort()).toEqual(Object.keys(MINIMAL).sort());
  });

  it.each(Object.keys(MINIMAL))('%s démarre avec ses seules variables', async (id) => {
    const entry = MINIMAL[id];
    stubOnly(entry?.env ?? {});
    await scheduledTask(id).run();
    expect(state.used).toEqual([entry?.reaches]);
  });

  it.each(REQUIRED)(
    '$id sans $name : échec qui nomme la variable, sans aucune valeur',
    async ({ id, name }) => {
      const env = MINIMAL[id]?.env ?? {};
      stubOnly({ ...env, [name]: '' });
      const error: unknown = await scheduledTask(id)
        .run()
        .then(
          () => null,
          (e: unknown) => e,
        );
      const message = messagesOf(error);
      expect(message).toContain(name);
      for (const secret of [
        'sb_secret_factice',
        'ab'.repeat(16),
        'cle-ia-factice',
        'sk_test_factice',
      ]) {
        expect(message).not.toContain(secret);
      }
      expect(state.used).toEqual([]);
    },
  );
});

describe('campaign.sync-status : l’explication d’un refus ne fait jamais échouer la synchronisation', () => {
  it('nouveau refus sans clé OpenRouter : la synchronisation réussit, le refus reste à expliquer', async () => {
    state.rejections = 1;
    stubOnly(META);
    await expect(scheduledTask('campaign.sync-status.poll').run()).resolves.toMatchObject({
      rejections: 1,
    });
    expect(state.used).toEqual(['status']);
  });

  it('nouveau refus avec la clé OpenRouter : il est expliqué tout de suite', async () => {
    state.rejections = 1;
    stubOnly({ ...META, OPENROUTER_API_KEY: 'cle-ia-factice' });
    await scheduledTask('campaign.sync-status.poll').run();
    expect(state.used).toEqual(['status', 'explain']);
  });
});
