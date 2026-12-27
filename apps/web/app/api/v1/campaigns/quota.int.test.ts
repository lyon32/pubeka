// S24 : le quota de campagnes sur la VRAIE base, par la vraie route de publication et la tâche lancée `inline` avec la FAUSSE Meta
// (aucun appel réel). EC-CAMP-02 (limite), EC-CAMP-07 (republication après refus), EC-CAMP-01 (clics simultanés, rejeu), TR-PLA-09 :
// une place par campagne et par période, retenue au clic, rendue si la publication échoue, jamais comptée deux fois.
import { randomUUID } from 'node:crypto';
import { AppError } from '@pubeka/contracts';
import { createFullMetaConnector, FakeMetaConnector } from '@pubeka/core';
import { campaignQuotaUsed, startTrial } from '@pubeka/db';
import { getEnv } from '@pubeka/shared';
import {
  ensureSubscription,
  queryTestDb,
  seedWorkspace,
  testServiceClient,
  type SeededWorkspace,
} from '@pubeka/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { create, inDays, patch, resetRateLimits, type CampaignBody } from './int-support';
import {
  campaignRow,
  forceStatus,
  json,
  publish,
  publishableCampaign,
  relaunch,
  type PublishableCampaign,
} from './publish-support';
import { overridePublishDeps } from './services';

beforeEach(async () => {
  await resetRateLimits();
  overridePublishDeps(undefined);
});

function fakeMeta(): FakeMetaConnector {
  const connector = createFullMetaConnector(getEnv(), () => new Date());
  if (!(connector instanceof FakeMetaConnector)) {
    throw new Error(
      'PUBEKA_FAKE_PROVIDERS doit contenir « meta » : ce test n’appelle jamais le vrai Meta',
    );
  }
  return connector;
}

const used = async (s: SeededWorkspace): Promise<number> =>
  campaignQuotaUsed(testServiceClient(), s.workspace.id, new Date().toISOString());
const rows = async (campaignId: string): Promise<number> =>
  (
    await queryTestDb<{ n: number }>(
      'select count(*)::int as n from private.campaign_quota_uses where campaign_id = $1',
      [campaignId],
    )
  )[0]?.n ?? -1;

/** Essai en cours : limite de campagnes de l'essai (réglage `trial`). */
async function trialSpace(): Promise<{
  s: SeededWorkspace;
  made: PublishableCampaign;
  limit: number;
}> {
  const s = await seedWorkspace();
  const made = await publishableCampaign(s, { connected: true });
  const svc = testServiceClient();
  await svc.from('subscriptions').delete().eq('workspace_id', s.workspace.id);
  await queryTestDb('update public.profiles set trial_used = false where id = $1', [s.owner.id]);
  expect(
    await startTrial(svc, {
      workspaceId: s.workspace.id,
      userId: s.owner.id,
      at: new Date().toISOString(),
    }),
  ).toBe('started');
  const limit = Number(
    (
      await queryTestDb<{ v: unknown }>(
        "select value->'campaigns' as v from private.app_settings where key = 'trial'",
      )
    )[0]?.v,
  );
  return { s, made, limit };
}

/** Un deuxième brouillon complet dans le même espace, sur la même analyse et la même Page. */
async function secondDraft(s: SeededWorkspace, made: PublishableCampaign): Promise<CampaignBody> {
  const analysisId = made.campaign.analysis_id;
  if (analysisId === null) throw new Error('analyse absente');
  const created = await create(s, s.owner, {
    analysis_id: analysisId,
    page_id: made.pageId,
    platform: 'meta',
  });
  expect(created.status).toBe(201);
  const draft = (await json(created)) as unknown as CampaignBody;
  const filled = await patch(s, s.owner, draft.id, {
    version: draft.version,
    objective: 'OUTCOME_ENGAGEMENT',
    destination: 'WHATSAPP',
    geo: { countries: ['CM'] },
    daily_budget_usd_cents: 500,
    start_date: inDays(2),
    end_date: inDays(8),
    copy: {
      primary_text: 'Des baskets neuves à Douala.',
      headline: 'Baskets à prix doux',
      cta: 'SEND_WHATSAPP_MESSAGE',
    },
  });
  expect(filled.status).toBe(200);
  return (await json(filled)) as unknown as CampaignBody;
}

describe('EC-CAMP-02 : limite de campagnes de la période', () => {
  it('sans essai ni formule : 402 campaign_quota_reached, reason trial_not_started, upgrade_to starter, brouillon intact', async () => {
    const s = await seedWorkspace();
    const { campaign } = await publishableCampaign(s, { connected: true });
    await testServiceClient().from('subscriptions').delete().eq('workspace_id', s.workspace.id);
    const res = await publish(s, s.owner, campaign.id);
    expect(res.status).toBe(402);
    const body = (await json(res)) as unknown as { code: string; meta: Record<string, unknown> };
    expect(body.code).toBe('campaign_quota_reached');
    expect(body.meta).toEqual({
      upgrade_to: 'starter',
      campaigns_used: 0,
      campaigns_limit: 0,
      reason: 'trial_not_started',
    });
    expect(await campaignRow(campaign.id)).toMatchObject({
      status: 'draft',
      quota_state: 'none',
      publish_attempt: 0,
    });
    expect(await rows(campaign.id)).toBe(0);
  });

  it('essai : la première campagne passe et compte ; la suivante est refusée (upgrade_to starter, used = limit)', async () => {
    const { s, made, limit } = await trialSpace();
    expect(limit).toBeGreaterThanOrEqual(1);
    const first = await publish(s, s.owner, made.campaign.id);
    expect(first.status).toBe(202);
    expect(await campaignRow(made.campaign.id)).toMatchObject({
      status: 'in_review',
      quota_state: 'counted',
    });
    expect(await used(s)).toBe(1);
    // Remplit jusqu'à la limite, puis une de plus.
    for (let n = 1; n < limit; n += 1) {
      const extra = await secondDraft(s, made);
      expect((await publish(s, s.owner, extra.id)).status).toBe(202);
    }
    const over = await secondDraft(s, made);
    const refused = await publish(s, s.owner, over.id);
    expect(refused.status).toBe(402);
    expect(((await json(refused)) as unknown as { meta: Record<string, unknown> }).meta).toEqual({
      upgrade_to: 'starter',
      campaigns_used: limit,
      campaigns_limit: limit,
    });
    expect(await campaignRow(over.id)).toMatchObject({ status: 'draft', quota_state: 'none' });
    expect(await used(s)).toBe(limit);
  });

  it('Starter plein (2) : upgrade_to pro ; Pro plein : upgrade_to business (la limite lue en base)', async () => {
    for (const [plan, next] of [
      ['starter', 'pro'],
      ['pro', 'business'],
    ] as const) {
      const s = await seedWorkspace();
      const made = await publishableCampaign(s, { connected: true });
      await testServiceClient().from('subscriptions').delete().eq('workspace_id', s.workspace.id);
      await ensureSubscription(s.workspace.id, plan);
      const limit = plan === 'starter' ? 2 : 5;
      // Remplit les places avec des lignes de campagnes (données) : la limite est celle de la formule.
      for (let n = 0; n < limit; n += 1) {
        const id = randomUUID();
        await queryTestDb(
          `insert into private.campaign_quota_uses (campaign_id, workspace_id, period_start)
           select $1, $2, period_start from private.billing_period($2, now())`,
          [id, s.workspace.id],
        );
      }
      const res = await publish(s, s.owner, made.campaign.id);
      expect(res.status).toBe(402);
      const body = (await json(res)) as unknown as { meta: Record<string, unknown> };
      expect(body.meta).toEqual({
        upgrade_to: next,
        campaigns_used: limit,
        campaigns_limit: limit,
      });
    }
  });
});

describe('EC-CAMP-01 : jamais deux places pour une campagne', () => {
  it('six clics simultanés (six clés) : une seule publication, une seule place', async () => {
    const { s, made } = await trialSpace();
    const results = await Promise.all(
      Array.from({ length: 6 }, () => publish(s, s.owner, made.campaign.id)),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((c) => c === 202)).toHaveLength(1);
    expect(statuses.filter((c) => c !== 202).every((c) => c === 409)).toBe(true);
    expect(await rows(made.campaign.id)).toBe(1);
    expect(await used(s)).toBe(1);
    expect(await campaignRow(made.campaign.id)).toMatchObject({ quota_state: 'counted' });
  });

  it('la même clé rejouée : même réponse, une seule place', async () => {
    const { s, made } = await trialSpace();
    const key = randomUUID();
    expect(
      (await publish(s, s.owner, made.campaign.id, { accept_liability: true }, key)).status,
    ).toBe(202);
    const replay = await publish(s, s.owner, made.campaign.id, { accept_liability: true }, key);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(await rows(made.campaign.id)).toBe(1);
  });

  it('publication échouée (Meta refuse nettement) : la place est rendue, la campagne revient en brouillon et peut être republiée', async () => {
    const { s, made } = await trialSpace();
    fakeMeta().simulateCreateRefusal(new AppError('meta_error'));
    expect((await publish(s, s.owner, made.campaign.id)).status).toBe(202);
    const failed = await campaignRow(made.campaign.id);
    expect(failed?.quota_state).toBe('released');
    expect(failed?.status).not.toBe('in_review');
    expect(await rows(made.campaign.id)).toBe(0);
    expect(await used(s)).toBe(0);
    // La place rendue sert : la même campagne repart et compte une fois.
    const again = await publish(s, s.owner, made.campaign.id);
    expect(again.status).toBe(202);
    expect(await campaignRow(made.campaign.id)).toMatchObject({
      status: 'in_review',
      quota_state: 'counted',
    });
    expect(await used(s)).toBe(1);
  });

  it('une tâche rejouée (même publication) ne compte pas une deuxième fois', async () => {
    const { s, made } = await trialSpace();
    expect((await publish(s, s.owner, made.campaign.id)).status).toBe(202);
    const row = await queryTestDb(
      'select count(*)::int as n from private.campaign_quota_uses where workspace_id = $1',
      [s.workspace.id],
    );
    const { campaignPublishHandler } = await import('@pubeka/jobs');
    await campaignPublishHandler.run(
      { campaignId: made.campaign.id, workspaceId: s.workspace.id },
      { now: () => new Date(), runtime: 'inline' },
    );
    expect(
      await queryTestDb(
        'select count(*)::int as n from private.campaign_quota_uses where workspace_id = $1',
        [s.workspace.id],
      ),
    ).toEqual(row);
    expect(await used(s)).toBe(1);
  });
});

describe('EC-CAMP-07 : republication et relance', () => {
  it('republication après un refus de Meta : aucune place de plus', async () => {
    const { s, made } = await trialSpace();
    expect((await publish(s, s.owner, made.campaign.id)).status).toBe(202);
    await forceStatus(made.campaign.id, 'rejected');
    const again = await publish(s, s.owner, made.campaign.id);
    expect(again.status).toBe(202);
    expect(await used(s)).toBe(1);
    expect(await rows(made.campaign.id)).toBe(1);
  });

  it('relance en copie : une NOUVELLE campagne, donc une nouvelle place (refusée si la limite est atteinte)', async () => {
    const { s, made, limit } = await trialSpace();
    expect((await publish(s, s.owner, made.campaign.id)).status).toBe(202);
    const copied = await relaunch(s, s.owner, made.campaign.id, {
      mode: 'copy',
      visual_mode: 'same',
    });
    expect(copied.status).toBe(201);
    const copy = (await json(copied)) as unknown as { id: string };
    expect(copy.id).not.toBe(made.campaign.id);
    const res = await publish(s, s.owner, copy.id);
    if (limit <= 1) {
      expect(res.status).toBe(402);
      expect(await used(s)).toBe(1);
    } else {
      expect(res.status).toBe(202);
      expect(await used(s)).toBe(2);
    }
  });
});
