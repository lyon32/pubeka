// S24 — concurrence RÉELLE de la migration 0033 sur la vraie base locale : chaque appel part sur sa propre connexion, au même
// instant. PGlite n'a qu'une connexion et ne peut pas le prouver (supabase/tests/billing-credits.test.mjs prouve les règles).
// EC-PAY-13 : un seul essai par compte ; TR-PAY-03 : une seule attribution du mois ; EC-CAMP-02 : le quota n'est jamais dépassé.
// Aucun appel à un fournisseur : seules les fonctions SQL sont appelées.
import { randomUUID } from 'node:crypto';
import {
  campaignQuotaUsed,
  holdCampaignQuota,
  releaseCampaignQuota,
  settleWorkspaceCredits,
  startTrial,
  workspaceBillingPeriod,
} from '@pubeka/db';
import { createTestUser, testServiceClient } from '@pubeka/testing';
import { describe, expect, it } from 'vitest';

const svc = testServiceClient();
const DAY = 86_400_000;

async function space(label: string) {
  const owner = await createTestUser({ label });
  const ws = await svc.from('workspaces').select('id').eq('owner_id', owner.id).single();
  expect(ws.error).toBeNull();
  return { ownerId: owner.id, workspaceId: ws.data?.id ?? '' };
}

async function subscribe(workspaceId: string, plan: 'starter' | 'pro') {
  const now = Date.now();
  const res = await svc.from('subscriptions').insert({
    workspace_id: workspaceId,
    plan_code: plan,
    status: 'active',
    period_start: new Date(now - 3 * DAY).toISOString(),
    period_end: new Date(now + 60 * DAY).toISOString(),
  });
  expect(res.error).toBeNull();
}

async function campaign(workspaceId: string, ownerId: string) {
  const res = await svc
    .from('campaigns')
    .insert({
      workspace_id: workspaceId,
      name: `S24 ${randomUUID().slice(0, 8)}`,
      created_by: ownerId,
    })
    .select('id')
    .single();
  expect(res.error).toBeNull();
  return res.data?.id ?? '';
}

describe('TR-PAY-03 deux attributions du mois au même instant (vraie base)', () => {
  it('le mois est attribué une seule fois, le registre ne compte qu’une ligne', async () => {
    const { workspaceId } = await space('s24-settle');
    await subscribe(workspaceId, 'starter');
    const at = new Date().toISOString();
    const results = await Promise.all(
      Array.from({ length: 6 }, () => settleWorkspaceCredits(svc, workspaceId, at)),
    );
    expect(results.reduce((n, r) => n + r.granted, 0)).toBe(10);
    expect(results.filter((r) => r.granted > 0)).toHaveLength(1);
    const rows = await svc
      .from('credit_ledger')
      .select('amount')
      .eq('workspace_id', workspaceId)
      .eq('kind', 'grant_monthly');
    expect(rows.data).toHaveLength(1);
    // Rejeu après coup : aucun effet.
    expect(await settleWorkspaceCredits(svc, workspaceId, at)).toEqual({ expired: 0, granted: 0 });
  });

  it('deux réservations simultanées ne reçoivent le mois qu’une fois (reserve_credits règle sous le même verrou)', async () => {
    const { workspaceId } = await space('s24-reserve');
    await subscribe(workspaceId, 'starter');
    const res = await Promise.all(
      Array.from({ length: 4 }, () =>
        svc.rpc('reserve_credits', { ws: workspaceId, needed: 3, job: randomUUID() }),
      ),
    );
    expect(res.every((r) => r.error === null)).toBe(true);
    // 10 crédits : trois réservations de 3 passent, la quatrième échoue ; le mois n'a été attribué qu'une fois.
    expect(res.filter((r) => r.data === true)).toHaveLength(3);
    const grants = await svc
      .from('credit_ledger')
      .select('id')
      .eq('workspace_id', workspaceId)
      .eq('kind', 'grant_monthly');
    expect(grants.data).toHaveLength(1);
  });
});

describe('EC-PAY-13 deux essais au même instant (vraie base)', () => {
  it('deux démarrages pour le même espace : un seul démarre, l’autre voit l’essai en cours', async () => {
    const { workspaceId, ownerId } = await space('s24-trial');
    const at = new Date().toISOString();
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => startTrial(svc, { workspaceId, userId: ownerId, at })),
    );
    expect(outcomes.filter((o) => o === 'started')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'already_running')).toHaveLength(4);
    const subs = await svc.from('subscriptions').select('id').eq('workspace_id', workspaceId);
    expect(subs.data).toHaveLength(1);
    const trial = await svc
      .from('credit_ledger')
      .select('id')
      .eq('workspace_id', workspaceId)
      .eq('kind', 'trial');
    expect(trial.data).toHaveLength(1);
  });

  it('deux espaces du même propriétaire au même instant : un seul essai pour le compte', async () => {
    const { workspaceId, ownerId } = await space('s24-trial2');
    const second = await svc
      .from('workspaces')
      .insert({ name: 'S24 second', owner_id: ownerId })
      .select('id')
      .single();
    expect(second.error).toBeNull();
    const secondId = second.data?.id ?? '';
    const at = new Date().toISOString();
    const outcomes = await Promise.all([
      startTrial(svc, { workspaceId, userId: ownerId, at }),
      startTrial(svc, { workspaceId: secondId, userId: ownerId, at }),
    ]);
    expect([...outcomes].sort()).toEqual(['started', 'trial_already_used']);
    const subs = await svc
      .from('subscriptions')
      .select('id')
      .in('workspace_id', [workspaceId, secondId]);
    expect(subs.data).toHaveLength(1);
    const profile = await svc.from('profiles').select('trial_used').eq('id', ownerId).single();
    expect(profile.data?.trial_used).toBe(true);
  });
});

describe('EC-CAMP-02 deux quotas de campagne au même instant (vraie base)', () => {
  it('l’essai (1 campagne) : une seule des campagnes simultanées est retenue', async () => {
    const { workspaceId, ownerId } = await space('s24-quota');
    expect(
      await startTrial(svc, { workspaceId, userId: ownerId, at: new Date().toISOString() }),
    ).toBe('started');
    const campaigns = await Promise.all(
      Array.from({ length: 5 }, () => campaign(workspaceId, ownerId)),
    );
    const at = new Date().toISOString();
    const holds = await Promise.all(
      campaigns.map((campaignId) => holdCampaignQuota(svc, { workspaceId, campaignId, at })),
    );
    expect(holds.filter((h) => h.allowed)).toHaveLength(1);
    expect(holds.every((h) => h.limit === 1 && h.status === 'trialing')).toBe(true);
    expect(await campaignQuotaUsed(svc, workspaceId, at)).toBe(1);
  });

  it('la même campagne retenue deux fois au même instant ne compte qu’une fois', async () => {
    const { workspaceId, ownerId } = await space('s24-quota2');
    await subscribe(workspaceId, 'starter');
    const campaignId = await campaign(workspaceId, ownerId);
    const at = new Date().toISOString();
    const holds = await Promise.all(
      Array.from({ length: 4 }, () => holdCampaignQuota(svc, { workspaceId, campaignId, at })),
    );
    expect(holds.every((h) => h.allowed)).toBe(true);
    expect(await campaignQuotaUsed(svc, workspaceId, at)).toBe(1);
  });

  it('Starter (2 campagnes) : trois simultanées, deux passent ; rendre une place en libère une, deux fois sans effet', async () => {
    const { workspaceId, ownerId } = await space('s24-quota3');
    await subscribe(workspaceId, 'starter');
    const ids = await Promise.all(Array.from({ length: 3 }, () => campaign(workspaceId, ownerId)));
    const at = new Date().toISOString();
    const holds = await Promise.all(
      ids.map((campaignId) => holdCampaignQuota(svc, { workspaceId, campaignId, at })),
    );
    expect(holds.filter((h) => h.allowed)).toHaveLength(2);
    const winner = ids[holds.findIndex((h) => h.allowed)] ?? '';
    await Promise.all([
      releaseCampaignQuota(svc, workspaceId, winner),
      releaseCampaignQuota(svc, workspaceId, winner),
    ]);
    expect(await campaignQuotaUsed(svc, workspaceId, at)).toBe(1);
    const period = await workspaceBillingPeriod(svc, workspaceId, at);
    expect(period?.campaignsLimit).toBe(2);
  });
});
