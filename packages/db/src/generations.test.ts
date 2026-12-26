// Tests unitaires des enrobages de générations (migration 0025). Faux client : le SQL est prouvé sur PGlite
// (supabase/tests/generations.test.mjs) et sur la vraie base (generations-concurrency.int.test.ts).
import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import type { ServiceClient } from './client';
import {
  abandonGeneration,
  acceptFallback,
  attemptsOfJob,
  cancelGeneration,
  claimAttempt,
  claimCutout,
  completeCutout,
  failCutout,
  markCutoutSent,
  markCutoutUncertain,
  releaseCutout,
  claimExpiredVisuals,
  confirmVisualsDeleted,
  findAttemptById,
  findAttemptByRequest,
  setQueuePosition,
  createGeneration,
  finalizeGeneration,
  finishAttempt,
  markAttemptSent,
  overdueGenerations,
  providerBudgetState,
  recordProviderUsage,
  storeAttemptResult,
  storeJobDesign,
  stuckAttempts,
  updateVisualRender,
  waitingGenerations,
} from './generations';

interface Res {
  data: unknown;
  error: { code?: string; message: string } | null;
}

function fake(res: Res) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const client = {
    rpc: (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      return Promise.resolve(res);
    },
  };
  // Faux objet de test : seule la surface `rpc` est simulée.
  return { calls, svc: client as unknown as ServiceClient };
}
const ok = (data: unknown): Res => ({ data, error: null });
const ko = (code: string): Res => ({ data: null, error: { code, message: 'x' } });

const input = {
  workspaceId: 'w',
  createdBy: 'u',
  idempotencyKey: 'k',
  capability: 'product_image',
  modelId: 'fal:a',
  level: 'standard' as const,
  count: 2,
  credits: 2,
  attempts: [{ slot: 0, expectedCount: 2 }],
  request: { answers: [] },
};

describe('createGeneration', () => {
  it('envoie les tentatives en snake_case et n’ajoute ni page ni durée quand ils manquent', async () => {
    const { svc, calls } = fake(ok([{ outcome: 'created', job_id: 'j1' }]));
    const r = await createGeneration(svc, input);
    expect(r).toEqual({ outcome: 'created', jobId: 'j1' });
    expect(calls[0]?.fn).toBe('create_generation');
    expect(calls[0]?.args).toMatchObject({
      p_attempts: [{ slot: 0, expected_count: 2 }],
      p_credits: 2,
    });
    expect(calls[0]?.args).not.toHaveProperty('p_page');
    expect(calls[0]?.args).not.toHaveProperty('p_duration_s');
  });
  it('transmet la page et la durée quand elles existent ; un refus de solde n’a pas d’identifiant', async () => {
    const { svc, calls } = fake(ok([{ outcome: 'insufficient', job_id: null }]));
    const r = await createGeneration(svc, { ...input, pageId: 'p', durationS: 5 });
    expect(r).toEqual({ outcome: 'insufficient', jobId: null });
    expect(calls[0]?.args).toMatchObject({ p_page: 'p', p_duration_s: 5 });
  });
  it('une issue inconnue de la base est une erreur interne, jamais acceptée', async () => {
    const { svc } = fake(ok([{ outcome: 'bizarre', job_id: null }]));
    await expect(createGeneration(svc, input)).rejects.toMatchObject({ code: 'internal_error' });
  });
  it('traduit les erreurs SQL : 42501 → forbidden, P0002 → not_found, 22023 → validation_failed', async () => {
    for (const [code, expected] of [
      ['42501', 'forbidden'],
      ['P0002', 'not_found'],
      ['22023', 'validation_failed'],
    ] as const) {
      const { svc } = fake(ko(code));
      const err = await createGeneration(svc, input).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AppError);
      expect(err).toMatchObject({ code: expected });
    }
  });
});

describe('cycle d’une tentative', () => {
  it('claimAttempt rend le booléen de la base', async () => {
    expect(await claimAttempt(fake(ok(true)).svc, 'a')).toBe(true);
    expect(await claimAttempt(fake(ok(false)).svc, 'a')).toBe(false);
  });
  it('markAttemptSent : un request_id déjà pris (23505) devient conflict', async () => {
    await expect(markAttemptSent(fake(ko('23505')).svc, 'a', 'r')).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(await markAttemptSent(fake(ok('attached')).svc, 'a', 'r')).toBe('attached');
  });
  it('storeAttemptResult refuse une valeur inattendue', async () => {
    expect(await storeAttemptResult(fake(ok('ignored')).svc, 'a', { x: 1 })).toBe('ignored');
    await expect(storeAttemptResult(fake(ok('?')).svc, 'a', {})).rejects.toMatchObject({
      code: 'internal_error',
    });
  });
  it('finishAttempt convertit les visuels en snake_case et rend les compteurs de la base', async () => {
    const { svc, calls } = fake(ok([{ outcome: 'done', remaining: 1, delivered: 2 }]));
    const r = await finishAttempt(svc, 'a', 'delivered', 0.04, [
      { slot: 0, kind: 'image', spec: { version: 0 }, scenePath: 'w/j/0.png', filesExpireAt: null },
    ]);
    expect(r).toEqual({ outcome: 'done', remaining: 1, delivered: 2 });
    expect(calls[0]?.args).toMatchObject({
      p_cost_usd: 0.04,
      p_visuals: [
        {
          slot: 0,
          kind: 'image',
          spec: { version: 0 },
          scene_path: 'w/j/0.png',
          files_expire_at: null,
        },
      ],
    });
  });
  it('finishAttempt : réponse vide = erreur interne', async () => {
    await expect(finishAttempt(fake(ok([])).svc, 'a', 'failed', 0)).rejects.toMatchObject({
      code: 'internal_error',
    });
  });
});

describe('fin, annulation, bascule', () => {
  it('finalizeGeneration ne transmet que l’identifiant (la base compte elle-même)', async () => {
    const { svc, calls } = fake(
      ok([{ outcome: 'finalized', job_status: 'partial', credits_released: 1 }]),
    );
    const r = await finalizeGeneration(svc, 'j');
    expect(r).toEqual({ outcome: 'finalized', jobStatus: 'partial', creditsReleased: 1 });
    expect(calls[0]?.args).toEqual({ p_job: 'j' });
  });
  it('cancelGeneration : conflict quand le fournisseur a commencé', async () => {
    const r = await cancelGeneration(
      fake(ok([{ outcome: 'conflict', credits_released: 0 }])).svc,
      'j',
      'w',
    );
    expect(r).toEqual({ outcome: 'conflict', creditsReleased: 0 });
  });
  it('abandonGeneration : code neutre transmis seulement s’il est donné', async () => {
    const { svc, calls } = fake(
      ok([{ outcome: 'abandoned', job_status: 'failed', credits_released: 3 }]),
    );
    expect(await abandonGeneration(svc, 'j', 'w')).toEqual({
      outcome: 'abandoned',
      jobStatus: 'failed',
      creditsReleased: 3,
    });
    expect(calls[0]?.args).toEqual({ p_job: 'j', p_workspace: 'w' });
  });
  it('acceptFallback : issues refusées sans nouvelle clé', async () => {
    const { svc, calls } = fake(ok([{ outcome: 'insufficient', ledger_key: null }]));
    const r = await acceptFallback(svc, {
      jobId: 'j',
      workspaceId: 'w',
      modelId: 'm',
      credits: 5,
      attempts: input.attempts,
    });
    expect(r).toEqual({ outcome: 'insufficient', ledgerKey: null });
    expect(calls[0]?.args).toMatchObject({ p_job: 'j', p_model_id: 'm', p_credits: 5 });
  });
});

describe('lectures', () => {
  const raw = {
    id: 'a',
    generation_job_id: 'j',
    workspace_id: 'w',
    provider_code: 'fal',
    request_id: null,
    model_id: 'fal:a',
    slot: 0,
    expected_count: 1,
    role: 'origin',
    state: 'prepared',
    outcome: null,
    est_cost_usd: 0.01,
    cost_usd: null,
    result: null,
    collect_attempts: 0,
    created_at: '2026-12-24T10:00:00Z',
    sending_at: null,
    sent_at: null,
    result_at: null,
    finished_at: null,
  };
  it('attemptsOfJob et stuckAttempts rendent des lignes typées (états connus seulement)', async () => {
    const rows = await attemptsOfJob(fake(ok([raw])).svc, 'j', 'w');
    expect(rows[0]).toMatchObject({
      state: 'prepared',
      role: 'origin',
      requestId: null,
      outcome: null,
      finishedAt: null,
    });
    const { svc, calls } = fake(ok([raw]));
    expect((await stuckAttempts(svc, '2026-12-24T10:05:00Z', { sentS: 600 })).length).toBe(1);
    expect(calls[0]?.args).toEqual({ p_now: '2026-12-24T10:05:00Z', p_sent_s: 600 });
    await expect(
      attemptsOfJob(fake(ok([{ ...raw, state: 'zzz' }])).svc, 'j', 'w'),
    ).rejects.toMatchObject({ code: 'internal_error' });
  });
  it('overdueGenerations, waitingGenerations, claimExpiredVisuals', async () => {
    const job = {
      job_id: 'j',
      workspace_id: 'w',
      model_id: 'm',
      capability: 'c',
      queued_at: 't',
      job_status: 'queued',
    };
    expect((await overdueGenerations(fake(ok([job])).svc, 't', 30, 60))[0]).toEqual({
      jobId: 'j',
      workspaceId: 'w',
      modelId: 'm',
      capability: 'c',
      queuedAt: 't',
    });
    expect((await waitingGenerations(fake(ok([job])).svc, 't')).length).toBe(1);
    const visual = { visual_id: 'v', workspace_id: 'w', scene_path: null, render_paths: {} };
    expect((await claimExpiredVisuals(fake(ok([visual])).svc, 't', 10))[0]).toEqual({
      visualId: 'v',
      workspaceId: 'w',
      scenePath: null,
      renderPaths: {},
    });
  });
  it('providerBudgetState : solde absent = null (jamais « bas »)', async () => {
    const row = {
      provider_code: 'fal',
      status: 'active',
      monthly_budget_usd: 15,
      spent_usd: 2,
      committed_usd: 1,
      balance_usd: null,
      balance_checked_at: null,
      unconfirmed_usd: 0.1,
    };
    const [state] = await providerBudgetState(fake(ok([row])).svc);
    expect(state).toEqual({
      providerCode: 'fal',
      status: 'active',
      monthlyBudgetUsd: 15,
      spentUsd: 2,
      committedUsd: 1,
      balanceUsd: null,
      balanceCheckedAt: null,
      unconfirmedUsd: 0.1,
    });
  });
});

describe('réserves du contrôleur', () => {
  it('abandonGeneration : « collecting » quand un résultat est reçu', async () => {
    const r = await abandonGeneration(
      fake(ok([{ outcome: 'collecting', job_status: 'running', credits_released: 0 }])).svc,
      'j',
      'w',
    );
    expect(r).toEqual({ outcome: 'collecting', jobStatus: 'running', creditsReleased: 0 });
  });
  it('acceptFallback : « not_offered » sans clé', async () => {
    const r = await acceptFallback(fake(ok([{ outcome: 'not_offered', ledger_key: null }])).svc, {
      jobId: 'j',
      workspaceId: 'w',
      modelId: 'm',
      credits: 3,
      attempts: input.attempts,
    });
    expect(r).toEqual({ outcome: 'not_offered', ledgerKey: null });
  });
  it('ménage : durée de réservation transmise seulement si donnée, puis confirmation', async () => {
    const a = fake(ok([]));
    await claimExpiredVisuals(a.svc, 't', 10, 600);
    expect(a.calls[0]?.args).toEqual({ p_now: 't', p_limit: 10, p_lease_s: 600 });
    const b = fake(ok(2));
    expect(await confirmVisualsDeleted(b.svc, ['v1', 'v2'])).toBe(2);
    expect(b.calls[0]).toEqual({ fn: 'confirm_visuals_deleted', args: { p_ids: ['v1', 'v2'] } });
  });
});

describe('migration 0026', () => {
  it('createGeneration transmet la demande (p_request)', async () => {
    const { svc, calls } = fake(ok([{ outcome: 'created', job_id: 'j1' }]));
    await createGeneration(svc, { ...input, request: { format: '1:1' } });
    expect(calls[0]?.args).toMatchObject({ p_request: { format: '1:1' } });
  });
  it('findAttemptById et findAttemptByRequest : ligne typée, ou null si inconnue', async () => {
    const row = {
      attempt_id: 'a',
      job_id: 'j',
      workspace_id: 'w',
      provider_code: 'fal',
      request_id: null,
      state: 'sent',
      model_id: 'fal:a',
    };
    expect(await findAttemptById(fake(ok([row])).svc, 'a')).toEqual({
      attemptId: 'a',
      jobId: 'j',
      workspaceId: 'w',
      providerCode: 'fal',
      requestId: null,
      state: 'sent',
      modelId: 'fal:a',
    });
    const { svc, calls } = fake(ok([]));
    expect(await findAttemptByRequest(svc, 'fal', 'r')).toBeNull();
    expect(calls[0]).toEqual({
      fn: 'find_attempt_by_request',
      args: { p_provider: 'fal', p_request_id: 'r' },
    });
    await expect(
      findAttemptById(fake(ok([{ ...row, state: 'zzz' }])).svc, 'a'),
    ).rejects.toMatchObject({ code: 'internal_error' });
  });
  it('setQueuePosition rend le booléen de la base', async () => {
    const { svc, calls } = fake(ok(true));
    expect(await setQueuePosition(svc, 'j', 3)).toBe(true);
    expect(calls[0]).toEqual({ fn: 'set_queue_position', args: { p_job: 'j', p_position: 3 } });
  });
});

describe('S22 : design, coût du détourage, rendu (migration 0027)', () => {
  it('finishAttempt envoie layers et render_paths seulement quand ils sont donnés', async () => {
    const draft = {
      slot: 0,
      kind: 'image' as const,
      spec: {},
      scenePath: 'w/0.png',
      filesExpireAt: null,
    };
    const without = fake(ok([{ outcome: 'done', remaining: 0, delivered: 1 }]));
    await finishAttempt(without.svc, 'a', 'delivered', 0, [draft]);
    expect(Object.keys((without.calls[0]?.args.p_visuals as object[])[0] ?? {})).toEqual([
      'slot',
      'kind',
      'spec',
      'scene_path',
      'files_expire_at',
    ]);
    const withLayers = fake(ok([{ outcome: 'done', remaining: 0, delivered: 1 }]));
    await finishAttempt(withLayers.svc, 'a', 'delivered', 0, [
      { ...draft, layers: [{ role: 'headline' }], renderPaths: { '4:5': 'w/0.4x5.png' } },
    ]);
    expect((withLayers.calls[0]?.args.p_visuals as object[])[0]).toMatchObject({
      layers: [{ role: 'headline' }],
      render_paths: { '4:5': 'w/0.4x5.png' },
    });
  });
  it('storeJobDesign rend le design gagnant et traduit les erreurs', async () => {
    const win = fake(ok({ version: 1 }));
    expect(await storeJobDesign(win.svc, 'j', 'w', { version: 2 })).toEqual({ version: 1 });
    expect(win.calls[0]).toEqual({
      fn: 'store_job_design',
      args: { p_job: 'j', p_workspace: 'w', p_design: { version: 2 } },
    });
    await expect(storeJobDesign(fake(ko('P0002')).svc, 'j', 'w', {})).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(storeJobDesign(fake(ko('23505')).svc, 'j', 'w', {})).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(storeJobDesign(fake(ko('22023')).svc, 'j', 'w', {})).rejects.toBeInstanceOf(
      AppError,
    );
  });
  it('recordProviderUsage envoie le coût tel quel et refuse sans le cacher', async () => {
    const { svc, calls } = fake(ok(null));
    await recordProviderUsage(svc, 'fal', 0.0375, true);
    expect(calls[0]).toEqual({
      fn: 'record_provider_usage',
      args: { p_provider: 'fal', p_cost_usd: 0.0375, p_failed: true },
    });
    await expect(
      recordProviderUsage(fake(ko('22023')).svc, 'fal', -1, false),
    ).rejects.toMatchObject({
      code: 'validation_failed',
    });
  });
  it('updateVisualRender : 1 ligne = vrai, 0 ligne = faux (version périmée), erreur traduite', async () => {
    const update = { spec: { rev: 0 }, layers: [], renderPaths: { '4:5': 'w/a.png' } };
    const done = fake(ok(1));
    expect(await updateVisualRender(done.svc, 'v', 'w', 0, update)).toBe(true);
    expect(done.calls[0]?.args).toEqual({
      p_visual: 'v',
      p_workspace: 'w',
      p_expected_rev: 0,
      p_spec: { rev: 0 },
      p_layers: [],
      p_render_paths: { '4:5': 'w/a.png' },
    });
    expect(await updateVisualRender(fake(ok(0)).svc, 'v', 'w', 0, update)).toBe(false);
    await expect(
      updateVisualRender(fake(ko('22023')).svc, 'v', 'w', 0, update),
    ).rejects.toMatchObject({
      code: 'validation_failed',
    });
  });
  it('S23 updateVisualRender : le refus 55006 de la base devient conflict, raison visual_published', async () => {
    const update = { spec: { rev: 0 }, layers: [], renderPaths: { '4:5': 'w/a.png' } };
    await expect(
      updateVisualRender(fake(ko('55006')).svc, 'v', 'w', 0, update),
    ).rejects.toMatchObject({
      code: 'conflict',
      opts: { meta: { reason: 'visual_published' } },
    });
  });
});

describe('réservation du détourage (migration 0028)', () => {
  const sha = 'a'.repeat(64);
  it('claimCutout envoie les paramètres tels quels et lit gagné / perdu (avec la requête déjà envoyée)', async () => {
    const won = fake(ok({ outcome: 'won' }));
    expect(await claimCutout(won.svc, 'w', sha, 'j', '2026-10-10T09:00:00Z')).toEqual({
      outcome: 'won',
    });
    expect(won.calls[0]).toEqual({
      fn: 'claim_cutout',
      args: { p_workspace: 'w', p_sha: sha, p_job: 'j', p_now: '2026-10-10T09:00:00Z' },
    });
    const sent = fake(
      ok({
        outcome: 'lost',
        state: 'sent',
        own: false,
        provider: 'fal',
        request_id: 'r',
        endpoint: 'e',
      }),
    );
    expect(await claimCutout(sent.svc, 'w', sha, 'j', 'n')).toEqual({
      outcome: 'lost',
      state: 'sent',
      own: false,
      request: { provider: 'fal', requestId: 'r', endpoint: 'e' },
    });
    const reserved = fake(ok({ outcome: 'lost', state: 'reserved', own: true }));
    expect(await claimCutout(reserved.svc, 'w', sha, 'j', 'n')).toEqual({
      outcome: 'lost',
      state: 'reserved',
      own: true,
      request: null,
    });
  });
  it('claimCutout refuse une réponse illisible ou un état inconnu, et traduit les erreurs', async () => {
    for (const bad of [
      null,
      'x',
      [],
      { outcome: 'lost', state: 'autre', own: false },
      { outcome: 'lost', state: null, own: false },
      { outcome: 'lost', own: false },
      { outcome: 'lost', state: 'sent', own: false },
    ]) {
      await expect(claimCutout(fake(ok(bad)).svc, 'w', sha, 'j', 'n')).rejects.toMatchObject({
        code: 'internal_error',
      });
    }
    await expect(claimCutout(fake(ko('P0002')).svc, 'w', sha, 'j', 'n')).rejects.toMatchObject({
      code: 'not_found',
    });
  });
  it('les autres fonctions envoient les bons paramètres', async () => {
    const f = fake(ok(true));
    await markCutoutSent(
      f.svc,
      'w',
      sha,
      'j',
      { provider: 'fal', requestId: 'r', endpoint: 'e' },
      'n',
    );
    await markCutoutUncertain(f.svc, 'w', sha, 'j', 'n');
    await releaseCutout(f.svc, 'w', sha, 'j');
    await failCutout(f.svc, 'w', sha, 'n');
    expect(await completeCutout(f.svc, 'w', sha)).toBe(true);
    expect(f.calls.map((c) => c.fn)).toEqual([
      'mark_cutout_sent',
      'mark_cutout_uncertain',
      'release_cutout',
      'fail_cutout',
      'complete_cutout',
    ]);
    expect(f.calls[0]?.args).toEqual({
      p_workspace: 'w',
      p_sha: sha,
      p_job: 'j',
      p_provider: 'fal',
      p_request_id: 'r',
      p_endpoint: 'e',
      p_now: 'n',
    });
  });
});
