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
import { createTestUser, openTestDbClient, queryTestDb, testServiceClient } from '@pubeka/testing';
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

// --- 0033, dernier correctif : suppression d'une campagne contre hold, à deux connexions ---------------------------------------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const backendPid = async (client: Awaited<ReturnType<typeof openTestDbClient>>) =>
  Number((await client.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid);
/**
 * Attend, en le lisant dans la base, qu'une autre connexion soit bloquée par la transaction de `blockerPid` (pg_blocking_pids).
 * Remplace un délai fixe : on ne suppose plus que l'attente a commencé, on l'observe ; si elle n'arrive jamais, le test échoue ici.
 */
async function waitUntilBlockedBy(blockerPid: number): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const rows = await queryTestDb<{ n: number }>(
      'select count(*)::int as n from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
      [blockerPid],
    );
    if (Number(rows[0]?.n) > 0) return;
    await sleep(50);
  }
  throw new Error(
    `aucune connexion n'est bloquée par la transaction ${String(blockerPid)} après 5 s`,
  );
}
const lockKey = (workspaceId: string) =>
  `select pg_advisory_xact_lock(hashtextextended('${workspaceId}', 0))`;
const quotaRows = async (campaignId: string) =>
  (
    await queryTestDb('select 1 from private.campaign_quota_uses where campaign_id = $1', [
      campaignId,
    ])
  ).length;

describe('EC-CAMP-02 suppression d’une campagne contre hold (vraie base, deux connexions)', () => {
  it('déterministe : la campagne est supprimée pendant que le hold attend le verrou de l’espace → not_found, aucune place créée', async () => {
    const { workspaceId, ownerId } = await space('s24-del-hold');
    await subscribe(workspaceId, 'starter');
    const campaignId = await campaign(workspaceId, ownerId);
    const holder = await openTestDbClient();
    try {
      await holder.query('begin');
      await holder.query(lockKey(workspaceId)); // le verrou de l'espace est tenu : le hold attend
      const pending = holdCampaignQuota(svc, {
        workspaceId,
        campaignId,
        at: new Date().toISOString(),
      }).then(
        () => 'ok',
        (e: unknown) => (e instanceof Error ? e.message : 'erreur'),
      );
      await waitUntilBlockedBy(await backendPid(holder));
      const del = await svc.from('campaigns').delete().eq('id', campaignId);
      expect(del.error).toBeNull();
      await holder.query('commit');
      expect(await pending).not.toBe('ok');
      expect(await quotaRows(campaignId)).toBe(0);
    } finally {
      await holder.query('rollback').catch(() => undefined);
      await holder.end();
    }
  });

  it('déterministe : une suppression en cours (non validée) est attendue par le hold, qui voit ensuite la campagne disparue', async () => {
    const { workspaceId, ownerId } = await space('s24-del-hold2');
    await subscribe(workspaceId, 'starter');
    const campaignId = await campaign(workspaceId, ownerId);
    const deleter = await openTestDbClient();
    try {
      await deleter.query('begin');
      await deleter.query('delete from public.campaigns where id = $1', [campaignId]);
      const pending = holdCampaignQuota(svc, {
        workspaceId,
        campaignId,
        at: new Date().toISOString(),
      }).then(
        () => 'ok',
        () => 'not_found',
      );
      await waitUntilBlockedBy(await backendPid(deleter));
      await deleter.query('commit');
      expect(await pending).toBe('not_found');
      expect(await quotaRows(campaignId)).toBe(0);
    } finally {
      await deleter.query('rollback').catch(() => undefined);
      await deleter.end();
    }
  });

  it('course répétée dans les deux ordres : jamais de place pour une campagne disparue, aucun interblocage', async () => {
    const { workspaceId, ownerId } = await space('s24-del-race');
    await subscribe(workspaceId, 'pro');
    for (let i = 0; i < 30; i++) {
      const campaignId = await campaign(workspaceId, ownerId);
      const at = new Date().toISOString();
      const holdFirst = i % 2 === 0;
      const hold = (async () => {
        if (!holdFirst) await sleep(i % 4);
        return holdCampaignQuota(svc, { workspaceId, campaignId, at }).then(
          () => 'ok',
          () => 'not_found',
        );
      })();
      const del = (async () => {
        if (holdFirst) await sleep(i % 4);
        return svc.from('campaigns').delete().eq('id', campaignId);
      })();
      const [h, d] = await Promise.all([hold, del]);
      expect(d.error).toBeNull();
      expect(['ok', 'not_found']).toContain(h);
      expect(await quotaRows(campaignId)).toBe(0);
    }
  });

  it('un UPDATE ordinaire de la campagne ne bloque pas un hold, ni l’inverse (verrou de clé seulement)', async () => {
    const { workspaceId, ownerId } = await space('s24-upd');
    await subscribe(workspaceId, 'starter');
    const campaignId = await campaign(workspaceId, ownerId);
    const writer = await openTestDbClient();
    try {
      await writer.query('begin');
      await writer.query("update public.campaigns set name = 'renommée' where id = $1", [
        campaignId,
      ]);
      const hold = await holdCampaignQuota(svc, {
        workspaceId,
        campaignId,
        at: new Date().toISOString(),
      });
      expect(hold.allowed).toBe(true);
      await writer.query('commit');
    } finally {
      await writer.query('rollback').catch(() => undefined);
      await writer.end();
    }
  });

  it('récupération d’une place abandonnée à deux connexions : deux hold simultanés d’autres campagnes, une seule place reprise', async () => {
    const { workspaceId, ownerId } = await space('s24-abandon');
    await subscribe(workspaceId, 'starter'); // 2 places
    const [c1, c2, c3, c4] = await Promise.all(
      Array.from({ length: 4 }, () => campaign(workspaceId, ownerId)),
    );
    const t0 = new Date(Date.now() - 3_600_000).toISOString(); // il y a une heure
    expect(
      (await holdCampaignQuota(svc, { workspaceId, campaignId: c1 ?? '', at: t0 })).allowed,
    ).toBe(true);
    expect(
      (await holdCampaignQuota(svc, { workspaceId, campaignId: c2 ?? '', at: t0 })).allowed,
    ).toBe(true);
    const now = new Date().toISOString();
    const holds = await Promise.all([
      holdCampaignQuota(svc, { workspaceId, campaignId: c3 ?? '', at: now }),
      holdCampaignQuota(svc, { workspaceId, campaignId: c4 ?? '', at: now }),
    ]);
    expect(holds.every((h) => h.allowed)).toBe(true); // les deux places abandonnées sont reprises
    expect(await campaignQuotaUsed(svc, workspaceId, now)).toBe(2);
    expect(await quotaRows(c1 ?? '')).toBe(0);
    expect(await quotaRows(c2 ?? '')).toBe(0);
  });
});
