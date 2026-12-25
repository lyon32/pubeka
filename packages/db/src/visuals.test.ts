// Tests unitaires des enrobages de visuels (migration 0029). Faux client : le SQL est prouvé sur PGlite
// (supabase/tests/visual-campaign.test.mjs) et sur la vraie base (visual-campaign-concurrency.int.test.ts).
import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import type { DbClient, ServiceClient } from './client';
import { listVisuals, setVisualChosen, useVisualInCampaign } from './visuals';

interface Res {
  data: unknown;
  error: { code?: string; message: string } | null;
}
const ok = (data: unknown): Res => ({ data, error: null });

function fakeRpc(res: Res) {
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

/** Faux constructeur de requête : chaque méthode se note et rend le même objet ; `await` rend la réponse. */
function fakeQuery(res: Res) {
  const calls: { method: string; args: unknown[] }[] = [];
  const q: Record<string, unknown> = {};
  for (const m of [
    'select',
    'update',
    'eq',
    'is',
    'not',
    'lte',
    'order',
    'limit',
    'or',
    'maybeSingle',
  ]) {
    q[m] = (...args: unknown[]) => {
      calls.push({ method: m, args });
      return q;
    };
  }
  q.then = (resolve: (r: Res) => unknown) => resolve(res);
  // Faux objet de test : seule la surface de la requête est simulée.
  return { calls, db: { from: () => q } as unknown as DbClient };
}

const A = { workspaceId: 'w', campaignId: 'c', now: '2026-12-25T12:00:00Z' };

describe('useVisualInCampaign', () => {
  it('traduit une réponse « done » avec l’ancien visuel libéré', async () => {
    const { svc, calls } = fakeRpc(
      ok([{ outcome: 'done', reason: null, released_visual_id: 'v0', version: 4 }]),
    );
    const r = await useVisualInCampaign(svc, { ...A, visualId: 'v1' });
    expect(r).toEqual({ outcome: 'done', reason: null, releasedVisualId: 'v0', version: 4 });
    expect(calls[0]?.fn).toBe('use_visual_in_campaign');
    expect(calls[0]?.args).toEqual({
      p_workspace: 'w',
      p_campaign: 'c',
      p_visual: 'v1',
      p_now: A.now,
    });
  });

  it('envoie null pour revenir à la photo', async () => {
    const { svc, calls } = fakeRpc(
      ok([{ outcome: 'noop', reason: null, released_visual_id: null, version: null }]),
    );
    await useVisualInCampaign(svc, { ...A, visualId: null });
    expect(calls[0]?.args.p_visual).toBeNull();
  });

  it('garde la raison d’un visuel disparu', async () => {
    const { svc } = fakeRpc(
      ok([{ outcome: 'gone', reason: 'reserved', released_visual_id: null, version: null }]),
    );
    expect((await useVisualInCampaign(svc, { ...A, visualId: 'v' })).reason).toBe('reserved');
  });

  it('refuse un code de résultat inconnu au lieu de le laisser passer', async () => {
    const { svc } = fakeRpc(ok([{ outcome: 'surprise' }]));
    await expect(useVisualInCampaign(svc, { ...A, visualId: 'v' })).rejects.toBeInstanceOf(
      AppError,
    );
  });

  it('traduit une erreur SQL (22023) en validation_failed', async () => {
    const { svc } = fakeRpc({ data: null, error: { code: '22023', message: 'x' } });
    await expect(useVisualInCampaign(svc, { ...A, visualId: 'v' })).rejects.toMatchObject({
      code: 'validation_failed',
    });
  });
});

describe('setVisualChosen', () => {
  it('rend « done » avec le visuel mis à jour', async () => {
    const { db } = fakeQuery(ok({ id: 'v', chosen: true }));
    const r = await setVisualChosen(db, 'w', 'v', true);
    expect(r.outcome).toBe('done');
  });
  it('rend « not_found » quand la RLS ne laisse passer aucune ligne', async () => {
    const { db } = fakeQuery(ok(null));
    expect(await setVisualChosen(db, 'w', 'v', true)).toEqual({ outcome: 'not_found' });
  });
  it('rend « gone » quand la base refuse (55000), sans exception', async () => {
    const { db } = fakeQuery({ data: null, error: { code: '55000', message: 'x' } });
    expect(await setVisualChosen(db, 'w', 'v', true)).toEqual({ outcome: 'gone' });
  });
  it('lève toute autre erreur', async () => {
    const { db } = fakeQuery({ data: null, error: { code: '42501', message: 'x' } });
    await expect(setVisualChosen(db, 'w', 'v', true)).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('listVisuals', () => {
  const row = (id: string, createdAt: string) => ({ id, created_at: createdAt });

  it('lit une ligne de plus que la limite pour savoir s’il y a une suite, et donne le curseur', async () => {
    const rows = [
      row('a', '2026-12-25T10:00:00.000003+00:00'),
      row('b', '2026-12-25T10:00:00.000002+00:00'),
      row('c', '2026-12-25T10:00:00.000001+00:00'),
    ];
    const { db, calls } = fakeQuery(ok(rows));
    const page = await listVisuals(db, { workspaceId: 'w', limit: 2 });
    expect(page.items.map((r) => r.id)).toEqual(['a', 'b']);
    expect(page.nextCursor).toEqual({ createdAt: '2026-12-25T10:00:00.000002+00:00', id: 'b' });
    expect(calls.find((c) => c.method === 'limit')?.args).toEqual([3]);
  });

  it('pas de curseur quand la page est la dernière', async () => {
    const { db } = fakeQuery(ok([row('a', '2026-12-25T10:00:00+00:00')]));
    expect((await listVisuals(db, { workspaceId: 'w' })).nextCursor).toBeNull();
  });

  it('masque par défaut les visuels supprimés ou réservés, et applique les filtres', async () => {
    const { db, calls } = fakeQuery(ok([]));
    await listVisuals(db, {
      workspaceId: 'w',
      filter: { chosen: true, kind: 'video', expiringBefore: '2026-12-26T00:00:00Z' },
    });
    const used = (m: string) => calls.filter((c) => c.method === m).map((c) => c.args);
    expect(used('is')).toEqual([
      ['files_deleted_at', null],
      ['files_purge_claimed_at', null],
    ]);
    expect(used('eq')).toContainEqual(['chosen', true]);
    expect(used('eq')).toContainEqual(['kind', 'video']);
    expect(used('eq')).toContainEqual(['used_in_campaign', false]);
    expect(used('lte')).toEqual([['files_expire_at', '2026-12-26T00:00:00Z']]);
  });

  it('inclut les visuels disparus sur demande', async () => {
    const { db, calls } = fakeQuery(ok([]));
    await listVisuals(db, { workspaceId: 'w', filter: { includeGone: true } });
    expect(calls.some((c) => c.method === 'is')).toBe(false);
  });

  it('borne la limite entre 1 et 100', async () => {
    const big = fakeQuery(ok([]));
    await listVisuals(big.db, { workspaceId: 'w', limit: 5000 });
    expect(big.calls.find((c) => c.method === 'limit')?.args).toEqual([101]);
    const small = fakeQuery(ok([]));
    await listVisuals(small.db, { workspaceId: 'w', limit: 0 });
    expect(small.calls.find((c) => c.method === 'limit')?.args).toEqual([2]);
  });

  it('refuse un curseur mal formé avant toute requête (aucune injection dans le filtre)', async () => {
    const { db } = fakeQuery(ok([]));
    await expect(
      listVisuals(db, {
        workspaceId: 'w',
        cursor: { createdAt: '2026-01-01T00:00:00Z),id.neq.x', id: 'x' },
      }),
    ).rejects.toMatchObject({ code: 'validation_failed' });
  });

  it('écrit le filtre de curseur « avant (date, id) »', async () => {
    const { db, calls } = fakeQuery(ok([]));
    const id = '123e4567-e89b-42d3-a456-426614174000';
    await listVisuals(db, {
      workspaceId: 'w',
      cursor: { createdAt: '2026-12-25T10:00:00.000002+00:00', id },
    });
    expect(calls.find((c) => c.method === 'or')?.args).toEqual([
      `created_at.lt.2026-12-25T10:00:00.000002+00:00,and(created_at.eq.2026-12-25T10:00:00.000002+00:00,id.lt.${id})`,
    ]);
  });
});
