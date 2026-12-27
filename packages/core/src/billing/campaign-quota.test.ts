import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import { FakeClient } from '../fake-client.test-helper';
import { NOW, ok } from '../meta/meta.test-helper';
import { createCampaignQuotaHooks, quotaUpgradeTarget } from './campaign-quota';

const C = '77777777-7777-4777-8777-777777777777';
const W = '44444444-4444-4444-8444-444444444444';
const hold = (over: Record<string, unknown>) =>
  ok([
    { allowed: false, used: 2, quota_limit: 2, plan_code: 'starter', status: 'active', ...over },
  ]);

async function refusal(svc: FakeClient): Promise<AppError> {
  try {
    await createCampaignQuotaHooks(svc.asService(), () => NOW).beforeSpend(C, W);
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
  throw new Error('aucun refus');
}

describe('quotaUpgradeTarget', () => {
  it('essai ou rien → starter ; starter → pro ; pro → business ; business → rien', () => {
    expect(quotaUpgradeTarget(null, null)).toBe('starter');
    expect(quotaUpgradeTarget('starter', 'trialing')).toBe('starter');
    expect(quotaUpgradeTarget('starter', 'active')).toBe('pro');
    expect(quotaUpgradeTarget('pro', 'active')).toBe('business');
    expect(quotaUpgradeTarget('business', 'active')).toBeNull();
  });
});

describe('quota de campagnes (EC-CAMP-02)', () => {
  it('place accordée : rien ne se passe, l’heure vient de now()', async () => {
    const svc = new FakeClient().reply(hold({ allowed: true, used: 1 }));
    await createCampaignQuotaHooks(svc.asService(), () => NOW).beforeSpend(C, W);
    expect(svc.calls[0]?.ops).toContainEqual([
      'args',
      { p_workspace: W, p_campaign: C, p_at: NOW.toISOString() },
    ]);
  });
  it('limite atteinte : campaign_quota_reached avec la formule suivante et les nombres', async () => {
    const e = await refusal(new FakeClient().reply(hold({})));
    expect(e.code).toBe('campaign_quota_reached');
    expect(e.opts.meta).toEqual({ upgrade_to: 'pro', campaigns_used: 2, campaigns_limit: 2 });
  });
  it('sans essai ni formule : reason trial_not_started, upgrade_to starter', async () => {
    const e = await refusal(
      new FakeClient().reply(hold({ used: 0, quota_limit: 0, plan_code: null, status: null })),
    );
    expect(e.opts.meta).toEqual({
      upgrade_to: 'starter',
      campaigns_used: 0,
      campaigns_limit: 0,
      reason: 'trial_not_started',
    });
  });
  it('Business plein : upgrade_to null', async () => {
    const e = await refusal(new FakeClient().reply(hold({ plan_code: 'business' })));
    expect(e.opts.meta?.upgrade_to).toBeNull();
  });
  it('afterAccepted existe ; release appelle la base', async () => {
    const svc = new FakeClient().reply(ok(null));
    const hooks = createCampaignQuotaHooks(svc.asService(), () => NOW);
    await hooks.afterAccepted(C, W);
    await hooks.release(C, W);
    expect(svc.calls[0]?.target).toBe('rpc:release_campaign_quota');
  });
});
