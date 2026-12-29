// Tâche `campaign.lock-pause` (S19b, TR-PAY-07, EC-PAY-11) : enregistrement, planification, charge vide et exécution (cas d'usage,
// base et environnement simulés : aucun appel réseau, aucun vrai service).
import type * as CoreModule from '@pubeka/core';
import type * as DbModule from '@pubeka/db';
import type * as SharedModule from '@pubeka/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  env: Object.create(null) as Record<string, string | undefined>,
  clientArgs: [] as unknown[],
  sweepArgs: [] as unknown[],
  depsArgs: [] as unknown[],
  report: { workspaces: 0, paused: 0, failed: [] as Record<string, string>[] },
  pagesReport: { workspaces: 0, paused: 0, failed: [] as Record<string, string>[] },
  lockedThrows: null as Error | null,
  pagesThrows: null as Error | null,
  pagesCalls: 0,
  logged: [] as { msg: string; fields: unknown }[],
}));

vi.mock('@pubeka/shared', async (importOriginal) => {
  const original = await importOriginal<typeof SharedModule>();
  return {
    ...original,
    parseCampaignMetaEnv: () => calls.env,
    createRequestId: () => 'req_TEST',
    // Le journal partagé : on lit ce qu'il reçoit, sans rien écrire sur la sortie.
    createLogger: () => ({
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (msg: string, fields: unknown) => calls.logged.push({ msg, fields }),
      child: () => undefined,
    }),
  };
});
vi.mock('@pubeka/db', async (importOriginal) => {
  const original = await importOriginal<typeof DbModule>();
  return {
    ...original,
    createServiceClient: (args: unknown) => {
      calls.clientArgs.push(args);
      return { marker: 'service-client' };
    },
  };
});
vi.mock('@pubeka/core', async (importOriginal) => {
  const original = await importOriginal<typeof CoreModule>();
  return {
    ...original,
    createCampaignControlDeps: (...args: unknown[]) => {
      calls.depsArgs.push(args);
      return { marker: 'deps' };
    },
    pauseLockedWorkspaces: (...args: unknown[]) => {
      calls.sweepArgs.push(args);
      return calls.lockedThrows === null
        ? Promise.resolve(calls.report)
        : Promise.reject(calls.lockedThrows);
    },
    pauseInactivePageWorkspaces: () => {
      calls.pagesCalls += 1;
      return calls.pagesThrows === null
        ? Promise.resolve(calls.pagesReport)
        : Promise.reject(calls.pagesThrows);
    },
  };
});

const { inlineHandlers } = await import('../create-dispatcher');
const { runHandler } = await import('../dispatcher');
const { CAMPAIGN_LOCK_PAUSE_CRON, campaignLockPauseHandler, campaignLockPausePayloadSchema } =
  await import('./campaign-lock-pause');

const NOW = new Date('2026-11-04T00:00:00Z');
const ctx = { now: () => NOW, runtime: 'inline' as const };

beforeEach(() => {
  calls.clientArgs.length = 0;
  calls.sweepArgs.length = 0;
  calls.depsArgs.length = 0;
  calls.report = { workspaces: 0, paused: 0, failed: [] };
  calls.pagesReport = { workspaces: 0, paused: 0, failed: [] };
  calls.lockedThrows = null;
  calls.pagesThrows = null;
  calls.pagesCalls = 0;
  calls.logged.length = 0;
  for (const key of Object.keys(calls.env)) Reflect.deleteProperty(calls.env, key);
  calls.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321';
  calls.env.SUPABASE_SECRET_KEY = 'sb_secret_factice';
});

describe('tâche campaign.lock-pause (S19b)', () => {
  it('porte l’identifiant campaign.lock-pause et est enregistrée pour le mode inline', () => {
    expect(campaignLockPauseHandler.id).toBe('campaign.lock-pause');
    expect(inlineHandlers.map((h) => h.id)).toContain('campaign.lock-pause');
  });

  it('est planifiée toutes les 10 minutes', () => {
    expect(CAMPAIGN_LOCK_PAUSE_CRON).toBe('*/10 * * * *');
  });

  it('ne reçoit aucune donnée : un objet vide, rien en plus (jamais un jeton ni un identifiant d’espace)', () => {
    expect(campaignLockPausePayloadSchema.safeParse({}).success).toBe(true);
    for (const bad of [{ workspaceId: 'x' }, { token: 'secret' }, null, 'x']) {
      expect(campaignLockPausePayloadSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('refuse une charge invalide avant toute exécution (validation_failed)', async () => {
    await expect(
      runHandler(campaignLockPauseHandler, { workspaceId: 'x' }, ctx),
    ).rejects.toMatchObject({
      code: 'validation_failed',
    });
    expect(calls.sweepArgs).toHaveLength(0);
  });

  it('lance une passe avec le client de service, l’heure du contexte et les dépendances de l’environnement', async () => {
    const result = await campaignLockPauseHandler.run({}, ctx);
    expect(result).toEqual({ workspaces: 0, paused: 0, failed: [] });
    expect(calls.clientArgs).toEqual([
      { url: 'http://127.0.0.1:54321', secretKey: 'sb_secret_factice' },
    ]);
    const [serviceCtx, deps] = calls.sweepArgs[0] as [
      { requestId: string; now: () => Date },
      unknown,
    ];
    expect(serviceCtx.requestId).toBe('req_TEST');
    expect(serviceCtx.now()).toEqual(NOW);
    expect(deps).toEqual({ marker: 'deps' });
  });

  it('préfère SUPABASE_URL à l’adresse publique quand elle est réglée', async () => {
    calls.env.SUPABASE_URL = 'http://supabase.interne:54321';
    await campaignLockPauseHandler.run({}, ctx);
    expect(calls.clientArgs).toEqual([
      { url: 'http://supabase.interne:54321', secretKey: 'sb_secret_factice' },
    ]);
  });

  it('ÉCHEC BRUYANT : toutes les pauses échouent (jeton expiré…) : la tâche échoue avec un message clair, visible dans Trigger.dev', async () => {
    calls.report = {
      workspaces: 1,
      paused: 0,
      failed: [
        {
          campaign_id: 'c1',
          name: 'Promo secrète',
          code: 'meta_token_expired',
          workspace_id: 'w1',
        },
        { campaign_id: 'c2', name: 'Autre', code: 'meta_token_expired', workspace_id: 'w1' },
        { campaign_id: 'c3', name: 'Encore', code: 'meta_error', workspace_id: 'w2' },
      ],
    };
    const error: unknown = await campaignLockPauseHandler.run({}, ctx).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('campaign.lock-pause');
    expect(message).toContain('3 pause(s) en échec');
    expect(message).toContain('meta_token_expired×2');
    expect(message).toContain('meta_error×1');
    expect(message).toContain('2 espace(s)');
    // Aucun nom de campagne (donnée du client) dans le message.
    expect(message).not.toContain('Promo secrète');
  });

  it('une pause réussie dans la passe : pas d’échec de la tâche, même si d’autres pauses ont échoué (le reste sera retenté)', async () => {
    calls.report = {
      workspaces: 2,
      paused: 1,
      failed: [{ campaign_id: 'c1', name: 'x', code: 'meta_error', workspace_id: 'w1' }],
    };
    await expect(campaignLockPauseHandler.run({}, ctx)).resolves.toBeDefined();
  });

  it('une campagne en cours de publication (conflict) n’est pas une panne : pas d’échec de la tâche', async () => {
    calls.report = {
      workspaces: 1,
      paused: 0,
      failed: [{ campaign_id: 'c1', name: 'x', code: 'conflict', workspace_id: 'w1' }],
    };
    await expect(campaignLockPauseHandler.run({}, ctx)).resolves.toBeDefined();
  });

  it('EC-CAMP-09 : une panne de la passe des Pages non gardées n’empêche jamais la pause des espaces verrouillés, et n’est pas cachée', async () => {
    calls.report = { workspaces: 1, paused: 2, failed: [] };
    calls.pagesThrows = new TypeError('ctx.svc.from is not a function');
    const error: unknown = await campaignLockPauseHandler.run({}, ctx).then(
      () => null,
      (e: unknown) => e,
    );
    // La passe des verrouillés a bien tourné (ses pauses sont faites) ; la tâche échoue ensuite, nommée et avec les comptes des deux passes.
    expect(calls.sweepArgs).toHaveLength(1);
    const message = (error as Error).message;
    expect(message).toContain('campaign.lock-pause');
    expect(message).toContain('Pages non gardées : TypeError');
    expect(message).toContain('Verrouillés : 2 en pause, 0 en échec');
    expect(message).toContain('Pages non gardées : 0 en pause, 0 en échec');
    expect(message).not.toContain('ctx.svc.from');
    // L'erreur d'origine (pas seulement son nom) va au journal partagé : c'est elle qui permet de diagnostiquer la panne.
    expect(calls.logged).toHaveLength(1);
    expect(calls.logged[0]?.fields).toMatchObject({
      pass: 'Pages non gardées',
      error: calls.pagesThrows,
    });
  });

  it('EC-CAMP-09 : une panne de la passe des espaces verrouillés n’empêche jamais la pause des Pages non gardées, et n’est pas cachée', async () => {
    calls.lockedThrows = new Error('base indisponible');
    calls.pagesReport = { workspaces: 1, paused: 3, failed: [] };
    const error: unknown = await campaignLockPauseHandler.run({}, ctx).then(
      () => null,
      (e: unknown) => e,
    );
    expect(calls.pagesCalls).toBe(1);
    const message = (error as Error).message;
    expect(message).toContain('espaces verrouillés : Error');
    expect(message).toContain('Pages non gardées : 3 en pause, 0 en échec');
  });

  it('les deux passes sont comptées ensemble : une pause réussie dans l’une couvre les échecs retentés de l’autre', async () => {
    calls.report = { workspaces: 1, paused: 0, failed: [] };
    calls.pagesReport = {
      workspaces: 1,
      paused: 1,
      failed: [{ campaign_id: 'c1', name: 'x', code: 'meta_error', workspace_id: 'w1' }],
    };
    const result = await campaignLockPauseHandler.run({}, ctx);
    expect(result.paused).toBe(1);
    expect(result.failed).toHaveLength(1);
  });
});
