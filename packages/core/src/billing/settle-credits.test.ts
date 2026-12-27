import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import { FakeClient } from '../fake-client.test-helper';
import { NOW, ok } from '../meta/meta.test-helper';
import { settleCreditsSweep } from './settle-credits';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const settled = (expired: number, granted: number) => ok([{ expired, granted }]);
const ctx = (svc: FakeClient) => ({ requestId: 'req_TEST', svc: svc.asService(), now: () => NOW });

describe('settleCreditsSweep (credits.settle)', () => {
  it('rien à régler : un seul appel de liste, bilan vide', async () => {
    const svc = new FakeClient().reply(ok([]));
    expect(await settleCreditsSweep(ctx(svc))).toEqual({
      scanned: 0,
      settled: 0,
      expired: 0,
      granted: 0,
      more: false,
      failed: {},
    });
    expect(svc.calls).toHaveLength(1);
  });
  it('règle chaque espace à l’heure de ctx.now() et additionne', async () => {
    const svc = new FakeClient().reply(ok([id(1), id(2)]), settled(4, 10), settled(0, 15));
    const r = await settleCreditsSweep(ctx(svc));
    expect(r).toMatchObject({ scanned: 2, settled: 2, expired: 4, granted: 25 });
    expect(svc.calls[1]?.ops).toContainEqual([
      'args',
      { p_workspace: id(1), p_at: NOW.toISOString() },
    ]);
  });
  it('un espace en échec n’arrête pas les autres ; le bilan ne garde que des codes', async () => {
    const svc = new FakeClient().reply(
      ok([id(1), id(2), id(3)]),
      { data: null, error: { code: '55000', message: 'secret interne' } },
      settled(0, 10),
      { data: null, error: { code: '55000', message: 'secret interne' } },
    );
    const r = await settleCreditsSweep(ctx(svc));
    expect(r).toMatchObject({ scanned: 3, settled: 1, granted: 10 });
    expect(Object.values(r.failed).reduce((a, b) => a + b, 0)).toBe(2);
    expect(JSON.stringify(r)).not.toContain('secret');
    expect(JSON.stringify(r)).not.toContain(id(1));
    expect(Object.keys(r.failed).every((c) => /^[a-z_]+$/.test(c))).toBe(true);
  });
  it('lots : reprend après le dernier identifiant lu', async () => {
    const svc = new FakeClient().reply(
      ok([id(1), id(2)]),
      settled(0, 1),
      settled(0, 1),
      ok([id(3)]),
      settled(0, 1),
    );
    const r = await settleCreditsSweep(ctx(svc), { batch: 2 });
    expect(r.scanned).toBe(3);
    expect(svc.calls[3]?.ops).toContainEqual([
      'args',
      { p_at: NOW.toISOString(), p_limit: 2, p_after: id(2) },
    ]);
  });
  it('budget borné : more vrai, le reste attend', async () => {
    const svc = new FakeClient().reply(ok([id(1), id(2), id(3)]), settled(0, 1), settled(0, 1));
    const r = await settleCreditsSweep(ctx(svc), { budget: 2 });
    expect(r).toMatchObject({ scanned: 2, more: true });
  });
  it('une erreur de la liste elle-même remonte (rien n’est avalé)', async () => {
    const svc = new FakeClient().reply({ data: null, error: { code: '55000', message: 'x' } });
    await expect(settleCreditsSweep(ctx(svc))).rejects.toBeInstanceOf(AppError);
  });
});
