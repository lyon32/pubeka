// Règles de `startWorkspaceTrial` et `listCreditLedger` sans base (la vraie base est prouvée par les tests d'intégration des routes).
import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import type { ListCursorCodec } from '../campaigns/sync/campaign-lists';
import { FakeClient } from '../fake-client.test-helper';
import { memberCtx, NOW, ok } from '../meta/meta.test-helper';
import { listCreditLedger } from './ledger';
import { startWorkspaceTrial } from './trial';

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    if (error instanceof AppError) return error.code;
    throw error;
  }
  return 'aucune erreur';
}

describe('startWorkspaceTrial', () => {
  it('refuse un éditeur et un lecteur sans rien écrire (rôle revérifié dans le cas d’usage)', async () => {
    for (const role of ['editor', 'viewer'] as const) {
      const svc = new FakeClient();
      expect(await codeOf(startWorkspaceTrial(memberCtx(new FakeClient(), svc, role)))).toBe(
        'role_insufficient',
      );
      expect(svc.calls).toHaveLength(0);
    }
  });
  it('EC-PAY-13 : essai déjà utilisé → trial_already_used, l’heure passée est ctx.now()', async () => {
    const svc = new FakeClient().reply(ok('trial_already_used'));
    expect(await codeOf(startWorkspaceTrial(memberCtx(new FakeClient(), svc)))).toBe(
      'trial_already_used',
    );
    expect(svc.calls[0]?.target).toBe('rpc:start_trial');
    expect(svc.calls[0]?.ops).toContainEqual([
      'args',
      expect.objectContaining({ p_at: NOW.toISOString() }),
    ]);
  });
  it('propriété perdue entre-temps → role_insufficient', async () => {
    const svc = new FakeClient().reply(ok('not_owner'));
    expect(await codeOf(startWorkspaceTrial(memberCtx(new FakeClient(), svc)))).toBe(
      'role_insufficient',
    );
  });
});

const codec: ListCursorCodec = {
  seal: (key) => JSON.stringify(key),
  open: (token) => {
    try {
      const parsed: unknown = JSON.parse(token);
      return typeof parsed === 'object' &&
        parsed !== null &&
        'id' in parsed &&
        'created_at' in parsed
        ? { id: String(parsed.id), created_at: String(parsed.created_at) }
        : null;
    } catch {
      return null;
    }
  },
};
const row = (id: number) => ({
  id,
  bucket: 'monthly',
  kind: 'trial',
  amount: 3,
  reason: null,
  created_at: '2026-10-14T09:00:00Z',
});
const SETTLED = ok([{ expired: 0, granted: 0 }]);

describe('listCreditLedger', () => {
  it('propriétaire seulement', async () => {
    expect(
      await codeOf(
        listCreditLedger(memberCtx(new FakeClient(), new FakeClient(), 'editor'), {}, codec),
      ),
    ).toBe('role_insufficient');
  });
  it('limite hors de 1 à 100 → validation_failed', async () => {
    for (const limit of [0, 101, 1.5]) {
      expect(
        await codeOf(
          listCreditLedger(memberCtx(new FakeClient(), new FakeClient()), { limit }, codec),
        ),
      ).toBe('validation_failed');
    }
  });
  it('curseur falsifié, date illisible ou identifiant non numérique → validation_failed', async () => {
    for (const cursor of [
      'pas-un-curseur',
      '{"id":"abc","created_at":"2026-01-01T00:00:00Z"}',
      '{"id":"5","created_at":"x"}',
      '{"id":"0","created_at":"2026-01-01T00:00:00Z"}',
    ]) {
      expect(
        await codeOf(
          listCreditLedger(memberCtx(new FakeClient(), new FakeClient()), { cursor }, codec),
        ),
      ).toBe('validation_failed');
    }
  });
  it('rend une page et un curseur quand il en reste, filtré par espace et sous le curseur', async () => {
    const db = new FakeClient().reply(ok([row(9), row(8), row(7)]));
    const svc = new FakeClient().reply(SETTLED);
    const out = await listCreditLedger(
      memberCtx(db, svc),
      { limit: 2, cursor: '{"id":"10","created_at":"2026-10-14T09:00:00Z"}' },
      codec,
    );
    expect(out.data.map((e) => e.id)).toEqual([9, 8]);
    expect(out.next_cursor).toBe('{"created_at":"2026-10-14T09:00:00Z","id":"8"}');
    const ops = db.calls[0]?.ops ?? [];
    expect(ops).toContainEqual(['lt', 'id', 10]);
    expect(ops).toContainEqual(['limit', 3]);
    expect(ops.some((o) => o[0] === 'eq' && o[1] === 'workspace_id')).toBe(true);
  });
  it('dernière page : pas de curseur', async () => {
    const db = new FakeClient().reply(ok([row(1)]));
    const svc = new FakeClient().reply(SETTLED);
    const out = await listCreditLedger(memberCtx(db, svc), {}, codec);
    expect(out).toEqual({ data: [expect.objectContaining({ id: 1 })], next_cursor: null });
  });
});
