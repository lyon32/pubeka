// S24 : la tâche quotidienne `credits.settle` sur la VRAIE base locale. Elle expire les crédits du mois échus puis attribue le mois en
// cours de chaque espace concerné, sans que personne n'ouvre l'application ; rejouée, elle n'ajoute rien (TR-PAY-03).
import { creditsSettleHandler } from '@pubeka/jobs';
import { seedWorkspace, testServiceClient, type SeededWorkspace } from '@pubeka/testing';
import { describe, expect, it } from 'vitest';

const DAY = 86_400_000;
const svc = () => testServiceClient();

async function space(): Promise<SeededWorkspace> {
  const s = await seedWorkspace();
  const sub = await svc()
    .from('subscriptions')
    .insert({
      workspace_id: s.workspace.id,
      plan_code: 'pro',
      status: 'active',
      period_start: new Date(Date.now() - 40 * DAY).toISOString(),
      period_end: new Date(Date.now() + 20 * DAY).toISOString(),
    });
  expect(sub.error).toBeNull();
  return s;
}

async function ledger(s: SeededWorkspace): Promise<[string, number][]> {
  const r = await svc()
    .from('credit_ledger')
    .select('kind, amount')
    .eq('workspace_id', s.workspace.id)
    .order('id');
  expect(r.error).toBeNull();
  return (r.data ?? []).map((l) => [l.kind, l.amount]);
}

const ctx = () => ({ now: () => new Date(), runtime: 'inline' as const });

describe('credits.settle : règlement quotidien sur la vraie base', () => {
  it('attribue le mois en cours (Pro : 15) et expire le mois échu, pour plusieurs espaces, puis rejouée n’ajoute rien', async () => {
    const fresh = await space();
    const stale = await space();
    const old = await svc()
      .from('credit_ledger')
      .insert({
        workspace_id: stale.workspace.id,
        bucket: 'monthly',
        kind: 'grant_monthly',
        amount: 6,
        period_end: new Date(Date.now() - DAY).toISOString(),
      });
    expect(old.error).toBeNull();

    const report = await creditsSettleHandler.run({}, ctx());
    expect(report.failed).toEqual({});
    expect(report.granted).toBeGreaterThanOrEqual(30);
    expect(await ledger(fresh)).toEqual([['grant_monthly', 15]]);
    expect(await ledger(stale)).toEqual([
      ['grant_monthly', 6],
      ['expire', -6],
      ['grant_monthly', 15],
    ]);

    const again = await creditsSettleHandler.run({}, ctx());
    expect(again.failed).toEqual({});
    expect(await ledger(fresh)).toHaveLength(1);
    expect(await ledger(stale)).toHaveLength(3);
  });

  it('un espace sans abonnement ni crédit n’est jamais touché', async () => {
    const s = await seedWorkspace();
    await creditsSettleHandler.run({}, ctx());
    expect(await ledger(s)).toEqual([]);
  });
});
