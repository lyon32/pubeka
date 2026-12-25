// S21 — concurrence RÉELLE des fonctions de la migration 0025, sur la vraie base locale (Supabase) : chaque appel part sur sa
// propre connexion, au même instant. PGlite n'a qu'une connexion et ne peut pas le prouver (supabase/tests/generations.test.mjs
// prouve l'arithmétique). Aucun appel à un fournisseur : seules les fonctions SQL sont appelées.
// Argent : EC-CRED-01 (deux réservations), TR-MED-10 (jamais facturé deux fois), EC-CRED-09 (bascule et résultat d'origine).
import { randomUUID } from 'node:crypto';
import {
  abandonGeneration,
  acceptFallback,
  cancelGeneration,
  claimAttempt,
  createGeneration,
  creditBalances,
  attemptsOfJob,
  finalizeGeneration,
  finishAttempt,
  markAttemptSent,
  offerFallback,
  providerBudgetState,
  storeAttemptResult,
  type AttemptDraft,
} from '@pubeka/db';
import { createTestUser, testServiceClient } from '@pubeka/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const svc = testServiceClient();
const SUFFIX = randomUUID().slice(0, 8);
const MODEL_A = `fal:s21-int-a-${SUFFIX}`;
const MODEL_B = `higgsfield:s21-int-b-${SUFFIX}`;
const CAPABILITY = `s21-int-${SUFFIX}`;

interface Space {
  workspaceId: string;
  ownerId: string;
}
const createdJobs: { jobId: string; workspaceId: string }[] = [];

async function freshSpace(credits: number): Promise<Space> {
  const owner = await createTestUser({ label: 'gen' });
  const ws = await svc.from('workspaces').select('id').eq('owner_id', owner.id).single();
  expect(ws.error).toBeNull();
  const workspaceId = ws.data?.id ?? '';
  const fund = await svc
    .from('credit_ledger')
    .insert({ workspace_id: workspaceId, bucket: 'purchased', kind: 'purchase', amount: credits });
  expect(fund.error).toBeNull();
  return { workspaceId, ownerId: owner.id };
}

const drafts = (count: number): AttemptDraft[] =>
  Array.from({ length: count }, (_, slot) => ({ slot, expectedCount: 1 }));

async function create(
  sp: Space,
  o: { count?: number; credits?: number; est?: number; key?: string } = {},
) {
  const count = o.count ?? 1;
  // L'estimation vient de model_quality_levels : on règle le coût de l'image, la base fait le calcul.
  if (o.est !== undefined) await setImageCost(MODEL_A, o.est);
  const r = await createGeneration(svc, {
    workspaceId: sp.workspaceId,
    createdBy: sp.ownerId,
    idempotencyKey: o.key ?? randomUUID(),
    capability: CAPABILITY,
    modelId: MODEL_A,
    level: 'standard',
    count,
    credits: o.credits ?? count,
    attempts: drafts(count),
    request: { answers: [] },
  });
  if (r.jobId !== null) createdJobs.push({ jobId: r.jobId, workspaceId: sp.workspaceId });
  return r;
}

async function ledger(jobId: string) {
  const r = await svc.from('credit_ledger').select('kind, amount').eq('generation_job_id', jobId);
  expect(r.error).toBeNull();
  return r.data ?? [];
}
const total = async (sp: Space) => (await creditBalances(svc, sp.workspaceId)).total;
const sent = async (jobId: string, workspaceId: string) => {
  const attempts = await attemptsOfJob(svc, jobId, workspaceId);
  for (const a of attempts) {
    expect(await claimAttempt(svc, a.id)).toBe(true);
    await markAttemptSent(svc, a.id, `req-${randomUUID()}`);
  }
  return attemptsOfJob(svc, jobId, workspaceId);
};
const visual = (workspaceId: string, jobId: string, slot: number) => ({
  slot,
  kind: 'image' as const,
  spec: { version: 0 },
  scenePath: `${workspaceId}/${jobId}/${String(slot)}.png`,
  filesExpireAt: new Date(Date.now() + 7 * 86400000).toISOString(),
});
async function setImageCost(modelId: string, usd: number) {
  const r = await svc
    .from('model_quality_levels')
    .update({ cost_usd: usd })
    .eq('model_id', modelId)
    .eq('level', 'standard');
  expect(r.error).toBeNull();
}
async function spentUsd(provider: string): Promise<number> {
  const r = await svc.from('provider_usage').select('spent_usd').eq('provider_code', provider);
  expect(r.error).toBeNull();
  return (r.data ?? []).reduce((sum, row) => sum + row.spent_usd, 0);
}

beforeAll(async () => {
  const models = await svc.from('media_models').upsert([
    {
      id: MODEL_A,
      provider_code: 'fal',
      endpoint: 'fal-ai/s21-int',
      capabilities: [CAPABILITY],
      display_name: 'S21 int A',
      status: 'active',
    },
    {
      id: MODEL_B,
      provider_code: 'higgsfield',
      endpoint: 's21-int',
      capabilities: [CAPABILITY],
      display_name: 'S21 int B',
      status: 'active',
    },
  ]);
  expect(models.error).toBeNull();
  const levels = await svc.from('model_quality_levels').upsert(
    [MODEL_A, MODEL_B].map((model_id) => ({
      model_id,
      level: 'standard' as const,
      provider_params: {},
      unit: 'image',
      cost_usd: 0.01,
      min_margin: 0.3,
      min_credits: 1,
      credits: 1,
    })),
  );
  expect(levels.error).toBeNull();
});

// Libère les engagements du budget et nettoie les modèles de test : la base locale est partagée.
afterEach(async () => {
  for (const j of createdJobs.splice(0))
    await abandonGeneration(svc, j.jobId, j.workspaceId, 'test_cleanup');
});
afterAll(async () => {
  await svc.from('media_models').delete().in('id', [MODEL_A, MODEL_B]);
});

describe('EC-CRED-01 deux créations au même instant (vraie base)', () => {
  it('crédits pour une seule : une créée, une refusée, solde exact, une seule génération', async () => {
    const sp = await freshSpace(3);
    const results = await Promise.all([create(sp, { count: 3 }), create(sp, { count: 3 })]);
    const outcomes = results.map((r) => r.outcome).sort();
    expect(outcomes).toEqual(['created', 'insufficient']);
    expect(await total(sp)).toBe(0);
    const jobs = await svc.from('generation_jobs').select('id').eq('workspace_id', sp.workspaceId);
    expect(jobs.data?.length).toBe(1);
  });

  it('cinq créations pour deux : exactement deux créées, jamais de solde négatif', async () => {
    const sp = await freshSpace(2);
    const results = await Promise.all(Array.from({ length: 5 }, () => create(sp, { count: 1 })));
    expect(results.filter((r) => r.outcome === 'created').length).toBe(2);
    expect(results.filter((r) => r.outcome === 'insufficient').length).toBe(3);
    expect(await total(sp)).toBe(0);
  });

  it('même clé d’idempotence au même instant : une créée, les autres rendent la même génération, une réservation', async () => {
    const sp = await freshSpace(10);
    const key = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 4 }, () => create(sp, { count: 2, key })),
    );
    expect(results.filter((r) => r.outcome === 'created').length).toBe(1);
    expect(results.filter((r) => r.outcome === 'existing').length).toBe(3);
    expect(new Set(results.map((r) => r.jobId)).size).toBe(1);
    expect(await total(sp)).toBe(8);
  });
});

describe('EC-CRED-11 budget fournisseur au même instant (vraie base)', () => {
  it('deux estimations qui ne tiennent pas ensemble : une seule passe, l’autre ne réserve rien', async () => {
    const spA = await freshSpace(5);
    const spB = await freshSpace(5);
    const before = (await providerBudgetState(svc)).find((p) => p.providerCode === 'fal');
    expect(before).toBeDefined();
    const original = before?.monthlyBudgetUsd ?? 15;
    const headroom = 1.0;
    const set = await svc
      .from('media_providers')
      .update({
        monthly_budget_usd: (before?.spentUsd ?? 0) + (before?.committedUsd ?? 0) + headroom,
      })
      .eq('code', 'fal');
    expect(set.error).toBeNull();
    try {
      const results = await Promise.all([create(spA, { est: 0.6 }), create(spB, { est: 0.6 })]);
      expect(results.map((r) => r.outcome).sort()).toEqual(['budget', 'created']);
      const refusedSpace = results[0].outcome === 'budget' ? spA : spB;
      expect(await total(refusedSpace)).toBe(5);
    } finally {
      await svc.from('media_providers').update({ monthly_budget_usd: original }).eq('code', 'fal');
      await setImageCost(MODEL_A, 0.01);
    }
  });
});

describe('EC-CRED-08 annulation pendant un envoi (vraie base)', () => {
  it('annulation et départ de l’envoi au même instant : un seul gagne, jamais les deux', async () => {
    const sp = await freshSpace(40);
    for (let i = 0; i < 12; i += 1) {
      const g = await create(sp, { count: 1 });
      const [attempt] = await attemptsOfJob(svc, g.jobId ?? '', sp.workspaceId);
      const [cancel, claimed] = await Promise.all([
        cancelGeneration(svc, g.jobId ?? '', sp.workspaceId),
        claimAttempt(svc, attempt?.id ?? ''),
      ]);
      if (claimed) {
        expect(cancel.outcome).toBe('conflict');
      } else {
        expect(cancel.outcome).toBe('canceled');
        expect(cancel.creditsReleased).toBe(1);
      }
    }
  });
});

describe('EC-CRED-09 bascule et arrivée du résultat d’origine au même instant (vraie base)', () => {
  it('soit bascule acceptée et résultat ignoré, soit résultat reçu et bascule refusée : le registre reste exact', async () => {
    const sp = await freshSpace(100);
    let accepted = 0;
    let tooLate = 0;
    for (let i = 0; i < 12; i += 1) {
      const g = await create(sp, { count: 1, credits: 1 });
      const jobId = g.jobId ?? '';
      const [origin] = await sent(jobId, sp.workspaceId);
      await offerFallback(svc, jobId);
      const before = await total(sp);
      const [fb, stored] = await Promise.all([
        acceptFallback(svc, {
          jobId,
          workspaceId: sp.workspaceId,
          modelId: MODEL_B,
          credits: 2,
          attempts: drafts(1),
        }),
        storeAttemptResult(svc, origin?.id ?? '', { status: 'completed' }),
      ]);
      if (fb.outcome === 'accepted') {
        accepted += 1;
        expect(stored).toBe('ignored');
        expect(await total(sp)).toBe(before + 1 - 2);
        expect((await ledger(jobId)).map((r) => r.kind).sort()).toEqual(['release', 'reserve']);
        expect((await ledger(fb.ledgerKey ?? '')).map((r) => r.kind)).toEqual(['reserve']);
      } else {
        tooLate += 1;
        expect(fb.outcome).toBe('too_late');
        expect(stored).toBe('stored');
        expect(await total(sp)).toBe(before);
        expect((await ledger(jobId)).map((r) => r.kind)).toEqual(['reserve']);
      }
    }
    expect(accepted + tooLate).toBe(12);
  });
});

describe('TR-MED-10 résultat reçu deux fois au même instant (vraie base)', () => {
  it('un seul visuel, un seul coût, un seul « done »', async () => {
    const sp = await freshSpace(5);
    const g = await create(sp, { count: 1 });
    const jobId = g.jobId ?? '';
    const [attempt] = await sent(jobId, sp.workspaceId);
    const spent0 = await spentUsd('fal');
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        finishAttempt(svc, attempt?.id ?? '', 'delivered', 0.0123, [
          visual(sp.workspaceId, jobId, 0),
        ]),
      ),
    );
    expect(results.filter((r) => r.outcome === 'done').length).toBe(1);
    expect(results.filter((r) => r.outcome === 'noop').length).toBe(3);
    const visuals = await svc.from('visuals').select('id').eq('generation_job_id', jobId);
    expect(visuals.data?.length).toBe(1);
    expect(Math.abs((await spentUsd('fal')) - spent0 - 0.0123)).toBeLessThan(0.00006);
  });

  it('même request_id sur deux générations au même instant : une seule tentative le reçoit (23505 pour l’autre)', async () => {
    const sp = await freshSpace(5);
    const g1 = await create(sp, { count: 1 });
    const g2 = await create(sp, { count: 1 });
    const [a1] = await attemptsOfJob(svc, g1.jobId ?? '', sp.workspaceId);
    const [a2] = await attemptsOfJob(svc, g2.jobId ?? '', sp.workspaceId);
    expect(await claimAttempt(svc, a1?.id ?? '')).toBe(true);
    expect(await claimAttempt(svc, a2?.id ?? '')).toBe(true);
    const shared = `shared-${randomUUID()}`;
    const settled = await Promise.allSettled([
      markAttemptSent(svc, a1?.id ?? '', shared),
      markAttemptSent(svc, a2?.id ?? '', shared),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled').length).toBe(1);
    const rejected = settled.find((s) => s.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toMatchObject({ code: 'conflict' });
  });
});

describe('dernier visuel de deux tentatives finies au même instant (vraie base)', () => {
  it('une seule finalisation, une seule consommation, solde exact', async () => {
    const sp = await freshSpace(40);
    for (let i = 0; i < 8; i += 1) {
      const g = await create(sp, { count: 2, credits: 2 });
      const jobId = g.jobId ?? '';
      const [a0, a1] = await sent(jobId, sp.workspaceId);
      const before = await total(sp);
      const done = async (attemptId: string, slot: number) => {
        await finishAttempt(svc, attemptId, 'delivered', 0.01, [
          visual(sp.workspaceId, jobId, slot),
        ]);
        return finalizeGeneration(svc, jobId);
      };
      const [r0, r1] = await Promise.all([done(a0?.id ?? '', 0), done(a1?.id ?? '', 1)]);
      expect([r0.outcome, r1.outcome].filter((o) => o === 'finalized').length).toBe(1);
      expect((await finalizeGeneration(svc, jobId)).jobStatus).toBe('completed');
      expect((await ledger(jobId)).filter((r) => r.kind === 'consume').length).toBe(1);
      expect(await total(sp)).toBe(before);
    }
  });
});

describe('release_credits : une libération par clé (vraie base)', () => {
  it('trois libérations au même instant : un seul crédit rendu', async () => {
    const sp = await freshSpace(10);
    const g = await create(sp, { count: 3, credits: 3 });
    const jobId = g.jobId ?? '';
    const rels = await Promise.all(
      Array.from({ length: 3 }, () => svc.rpc('release_credits', { job: jobId, amount: 1 })),
    );
    expect(rels.every((r) => r.error === null)).toBe(true);
    expect((await ledger(jobId)).filter((r) => r.kind === 'release').length).toBe(1);
    expect(await total(sp)).toBe(8);
  });

  it('abandon répété au même instant : crédits rendus une seule fois', async () => {
    const sp = await freshSpace(10);
    const g = await create(sp, { count: 3, credits: 3 });
    const jobId = g.jobId ?? '';
    await sent(jobId, sp.workspaceId);
    const results = await Promise.all(
      Array.from({ length: 3 }, () => abandonGeneration(svc, jobId, sp.workspaceId)),
    );
    expect(results.filter((r) => r.outcome === 'abandoned').length).toBe(1);
    expect(await total(sp)).toBe(10);
  });
});
