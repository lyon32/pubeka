// S22 — concurrence RÉELLE de `update_visual_render` (migration 0027) sur la vraie base locale : chaque appel part sur sa propre
// connexion, au même instant. PGlite n'a qu'une connexion et ne peut pas le prouver (supabase/tests/design.test.mjs prouve la garde).
// 0028 : une seule réservation de détourage gagne, pour de vrai (N connexions en même temps).
// Aucun appel à un fournisseur : seules les fonctions SQL sont appelées. TR-MED-03 : deux modifications de la MÊME version.
import { randomUUID } from 'node:crypto';
import {
  abandonGeneration,
  attemptsOfJob,
  claimAttempt,
  claimCutout,
  completeCutout,
  createGeneration,
  finishAttempt,
  markAttemptSent,
  updateVisualRender,
  workspacesWithJobsBetween,
} from '@pubeka/db';
import { createTestUser, testServiceClient } from '@pubeka/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const svc = testServiceClient();
const SUFFIX = randomUUID().slice(0, 8);
const MODEL = `fal:s22-int-${SUFFIX}`;
const CAPABILITY = `s22-int-${SUFFIX}`;
const created: { jobId: string; workspaceId: string }[] = [];

/** Un espace, une génération terminée, un visuel v1 à la version 0. */
async function deliveredVisual() {
  const owner = await createTestUser({ label: 'vis' });
  const ws = await svc.from('workspaces').select('id').eq('owner_id', owner.id).single();
  expect(ws.error).toBeNull();
  const workspaceId = ws.data?.id ?? '';
  const fund = await svc
    .from('credit_ledger')
    .insert({ workspace_id: workspaceId, bucket: 'purchased', kind: 'purchase', amount: 5 });
  expect(fund.error).toBeNull();
  const made = await createGeneration(svc, {
    workspaceId,
    createdBy: owner.id,
    idempotencyKey: randomUUID(),
    capability: CAPABILITY,
    modelId: MODEL,
    level: 'standard',
    count: 1,
    credits: 1,
    attempts: [{ slot: 0, expectedCount: 1 }],
    request: { answers: [] },
  });
  const jobId = made.jobId ?? '';
  created.push({ jobId, workspaceId });
  const [attempt] = await attemptsOfJob(svc, jobId, workspaceId);
  expect(await claimAttempt(svc, attempt?.id ?? '')).toBe(true);
  await markAttemptSent(svc, attempt?.id ?? '', `req-${randomUUID()}`);
  const base = `${workspaceId}/${jobId}/0`;
  await finishAttempt(svc, attempt?.id ?? '', 'delivered', 0.01, [
    {
      slot: 0,
      kind: 'image',
      spec: { version: 1, rev: 0, layout_id: 'hero_bottom_band' },
      scenePath: `${base}.png`,
      filesExpireAt: new Date(Date.now() + 7 * 86400000).toISOString(),
      layers: [{ role: 'contact', text: '+237 6 12 34 56 78' }],
      renderPaths: { '4:5': `${base}.4x5.png` },
    },
  ]);
  const row = await svc.from('visuals').select('id').eq('generation_job_id', jobId).single();
  expect(row.error).toBeNull();
  return { workspaceId, visualId: row.data?.id ?? '', base };
}

// Chemin propre à CHAQUE écriture (jeton), comme en production : deux écritures ne partagent jamais un fichier.
const update = (base: string, text: string, rev: number) => ({
  spec: { version: 1, rev: 0, layout_id: 'hero_bottom_band' },
  layers: [{ role: 'contact', text }],
  renderPaths: { '4:5': `${base}.4x5.r${String(rev)}-${randomUUID().replaceAll('-', '')}.png` },
});

beforeAll(async () => {
  const model = await svc.from('media_models').upsert({
    id: MODEL,
    provider_code: 'fal',
    endpoint: 'fal-ai/s22-int',
    capabilities: [CAPABILITY],
    display_name: 'S22 int',
    status: 'active',
  });
  expect(model.error).toBeNull();
  const level = await svc.from('model_quality_levels').upsert({
    model_id: MODEL,
    level: 'standard' as const,
    provider_params: {},
    unit: 'image',
    cost_usd: 0.01,
    min_margin: 0.3,
    min_credits: 1,
    credits: 1,
  });
  expect(level.error).toBeNull();
});

afterEach(async () => {
  for (const j of created.splice(0))
    await abandonGeneration(svc, j.jobId, j.workspaceId, 'test_cleanup');
});
afterAll(async () => {
  await svc.from('media_models').delete().eq('id', MODEL);
});

describe('TR-MED-03 deux modifications de la même version au même instant (vraie base)', () => {
  it('une seule est enregistrée, l’autre est refusée, la version monte d’un cran', async () => {
    const { workspaceId, visualId, base } = await deliveredVisual();
    const results = await Promise.all([
      updateVisualRender(svc, visualId, workspaceId, 0, update(base, 'A', 1)),
      updateVisualRender(svc, visualId, workspaceId, 0, update(base, 'B', 1)),
      updateVisualRender(svc, visualId, workspaceId, 0, update(base, 'C', 1)),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const row = await svc
      .from('visuals')
      .select('spec, layers, render_paths')
      .eq('id', visualId)
      .single();
    expect(row.error).toBeNull();
    expect(row.data?.spec).toMatchObject({ rev: 1 });
    // Le texte enregistré est celui d'UN seul gagnant, jamais un mélange.
    const text = (row.data?.layers as { text: string }[] | undefined)?.[0]?.text ?? '';
    expect(['A', 'B', 'C']).toContain(text);
    // Le chemin enregistré est celui du gagnant (jamais celui d'un perdant).
    expect(JSON.stringify(row.data?.render_paths)).toContain('.r1-');
  });

  it('la version suivante passe, un chemin d’un autre espace est refusé', async () => {
    const { workspaceId, visualId, base } = await deliveredVisual();
    expect(await updateVisualRender(svc, visualId, workspaceId, 0, update(base, 'A', 1))).toBe(
      true,
    );
    expect(await updateVisualRender(svc, visualId, workspaceId, 0, update(base, 'B', 2))).toBe(
      false,
    );
    expect(await updateVisualRender(svc, visualId, workspaceId, 1, update(base, 'B', 2))).toBe(
      true,
    );
    const foreign = { ...update(base, 'X', 3), renderPaths: { '4:5': `${randomUUID()}/x.png` } };
    await expect(updateVisualRender(svc, visualId, workspaceId, 2, foreign)).rejects.toThrow();
  });
});

describe('TR-DON-02 espaces dont le cache de détourage est à nettoyer (vraie base)', () => {
  it('une génération créée dans la fenêtre rend son espace, une autre fenêtre non, la borne tient', async () => {
    const { workspaceId } = await deliveredVisual();
    const hour = 3_600_000;
    const from = new Date(Date.now() - hour).toISOString();
    const to = new Date(Date.now() + hour).toISOString();
    expect(await workspacesWithJobsBetween(svc, from, to, 1000)).toContain(workspaceId);
    const past = new Date(Date.now() - 48 * hour).toISOString();
    const before = new Date(Date.now() - 24 * hour).toISOString();
    expect(await workspacesWithJobsBetween(svc, past, before, 1000)).not.toContain(workspaceId);
    expect((await workspacesWithJobsBetween(svc, from, to, 1)).length).toBeLessThanOrEqual(1);
  });

  it('un espace à plus d’une page de générations ne cache pas le suivant', async () => {
    const a = await deliveredVisual();
    const b = await deliveredVisual();
    const [first, second] = [a, b].sort((x, y) => x.workspaceId.localeCompare(y.workspaceId));
    if (first === undefined || second === undefined) throw new Error('espaces absents');
    // Le premier espace (dans l'ordre de lecture) reçoit deux générations de plus : plus d'une page de 2 lignes.
    const owner = await svc
      .from('workspaces')
      .select('owner_id')
      .eq('id', first.workspaceId)
      .single();
    for (let n = 0; n < 2; n += 1) {
      const more = await createGeneration(svc, {
        workspaceId: first.workspaceId,
        createdBy: owner.data?.owner_id ?? '',
        idempotencyKey: randomUUID(),
        capability: CAPABILITY,
        modelId: MODEL,
        level: 'standard',
        count: 1,
        credits: 1,
        attempts: [{ slot: 0, expectedCount: 1 }],
        request: { answers: [] },
      });
      created.push({ jobId: more.jobId ?? '', workspaceId: first.workspaceId });
    }
    const from = new Date(Date.now() - 3_600_000).toISOString();
    const to = new Date(Date.now() + 3_600_000).toISOString();
    const found = await workspacesWithJobsBetween(svc, from, to, 1000, 2);
    expect(found).toContain(first.workspaceId);
    expect(found).toContain(second.workspaceId);
    expect(await workspacesWithJobsBetween(svc, from, to, 1, 2)).toHaveLength(1);
  });
});

/** Une génération de plus dans l'espace (même propriétaire), pour réserver le détourage d'une même photo. */
async function extraJob(workspaceId: string, ownerId: string): Promise<string> {
  const made = await createGeneration(svc, {
    workspaceId,
    createdBy: ownerId,
    idempotencyKey: randomUUID(),
    capability: CAPABILITY,
    modelId: MODEL,
    level: 'standard',
    count: 1,
    credits: 1,
    attempts: [{ slot: 0, expectedCount: 1 }],
    request: { answers: [] },
  });
  created.push({ jobId: made.jobId ?? '', workspaceId });
  return made.jobId ?? '';
}

async function spaceWithCredits(label: string) {
  const owner = await createTestUser({ label });
  const ws = await svc.from('workspaces').select('id').eq('owner_id', owner.id).single();
  expect(ws.error).toBeNull();
  const workspaceId = ws.data?.id ?? '';
  const fund = await svc
    .from('credit_ledger')
    .insert({ workspace_id: workspaceId, bucket: 'purchased', kind: 'purchase', amount: 20 });
  expect(fund.error).toBeNull();
  return { workspaceId, ownerId: owner.id };
}

const randomSha = () => (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 64);

describe('TR-MED-10 EC-META-05 réservation du détourage : un seul gagnant au même instant (vraie base)', () => {
  it('8 générations, même photo, même espace : exactement un won, les 7 autres lost sur la réservation du gagnant', async () => {
    const { workspaceId, ownerId } = await spaceWithCredits('cut-a');
    const jobs = await Promise.all(Array.from({ length: 8 }, () => extraJob(workspaceId, ownerId)));
    const sha = randomSha();
    const now = new Date().toISOString();
    const outcomes = await Promise.all(jobs.map((j) => claimCutout(svc, workspaceId, sha, j, now)));
    expect(outcomes.filter((o) => o.outcome === 'won')).toHaveLength(1);
    const lost = outcomes.filter((o) => o.outcome === 'lost');
    expect(lost).toHaveLength(7);
    for (const o of lost) expect(o).toMatchObject({ state: 'reserved', own: false });
    // Une fois le détourage copié, la photo se redemande sans blocage.
    expect(await completeCutout(svc, workspaceId, sha)).toBe(true);
    expect((await claimCutout(svc, workspaceId, sha, jobs[0] ?? '', now)).outcome).toBe('won');
  });

  it('deux espaces avec la même photo : les deux gagnent', async () => {
    const [a, b] = await Promise.all([spaceWithCredits('cut-b1'), spaceWithCredits('cut-b2')]);
    const [ja, jb] = await Promise.all([
      extraJob(a.workspaceId, a.ownerId),
      extraJob(b.workspaceId, b.ownerId),
    ]);
    const sha = randomSha();
    const now = new Date().toISOString();
    const [ra, rb] = await Promise.all([
      claimCutout(svc, a.workspaceId, sha, ja, now),
      claimCutout(svc, b.workspaceId, sha, jb, now),
    ]);
    expect(ra.outcome).toBe('won');
    expect(rb.outcome).toBe('won');
  });

  it('une génération d’un autre espace est refusée (introuvable), rien n’est réservé', async () => {
    const a = await spaceWithCredits('cut-c1');
    const b = await spaceWithCredits('cut-c2');
    const foreign = await extraJob(b.workspaceId, b.ownerId);
    await expect(
      claimCutout(svc, a.workspaceId, randomSha(), foreign, new Date().toISOString()),
    ).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});
