// Un brouillon créé sans compte publicitaire (deux comptes, aucun actif) prend le compte que la personne active ensuite : vraie base
// locale et ses déclencheurs, vraies routes (état de publication, activation, publication), FAUSSE Meta, tâche inline. Aucun appel réel.
import { randomUUID } from 'node:crypto';
import { createFullMetaConnector, FakeMetaConnector } from '@pubeka/core';
import { getEnv } from '@pubeka/shared';
import {
  seedWorkspace,
  testServiceClient,
  queryTestDb,
  type SeededWorkspace,
} from '@pubeka/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { POST as activate } from '../workspaces/[workspaceId]/ad-accounts/[adAccountId]/activate/route';
import { call } from '../meta/int-support';
import { resetRateLimits } from './int-support';
import { campaignRow, json, publish, publishableCampaign, readiness } from './publish-support';
import { overridePublishDeps } from './services';

interface Ready {
  meta: { ad_account: { name: string | null } | null; choose_ad_account: boolean };
}

const svc = () => testServiceClient();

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

function activateRoute(s: SeededWorkspace, accountId: string) {
  return activate(
    call(
      'POST',
      `/workspaces/${s.workspace.id}/ad-accounts/${accountId}/activate`,
      s.owner.headers,
    ),
    { params: Promise.resolve({ workspaceId: s.workspace.id, adAccountId: accountId }) },
  );
}

/** Espace prêt à publier, puis ramené à « deux comptes, aucun actif, brouillon sans compte ». */
async function twoAccountsNoneActive() {
  const s = await seedWorkspace();
  const made = await publishableCampaign(s, { connected: true });
  const second = await svc()
    .from('ad_accounts')
    .insert({
      workspace_id: s.workspace.id,
      meta_connection_id: made.connectionId,
      meta_ad_account_id: `act_${String(Math.floor(1e11 + Math.random() * 9e11))}`,
      name: 'Second compte',
      currency: 'USD',
      has_payment_method: true,
    })
    .select('id, meta_ad_account_id')
    .single();
  expect(second.error).toBeNull();
  expect(
    (await svc().from('campaigns').update({ ad_account_id: null }).eq('id', made.campaign.id))
      .error,
  ).toBeNull();
  expect(
    (
      await svc()
        .from('ad_accounts')
        .update({ is_active: false })
        .eq('workspace_id', s.workspace.id)
    ).error,
  ).toBeNull();
  const first = await svc()
    .from('ad_accounts')
    .select('meta_ad_account_id')
    .eq('id', made.adAccountId)
    .single();
  return {
    s,
    campaignId: made.campaign.id,
    firstId: made.adAccountId,
    firstMetaId: first.data?.meta_ad_account_id ?? '',
    secondId: second.data?.id ?? '',
    secondMetaId: second.data?.meta_ad_account_id ?? '',
  };
}

async function adAccountOf(campaignId: string): Promise<string | null> {
  const r = await svc().from('campaigns').select('ad_account_id').eq('id', campaignId).single();
  expect(r.error).toBeNull();
  return r.data?.ad_account_id ?? null;
}

describe('brouillon sans compte publicitaire : il prend le compte choisi ensuite', () => {
  it('deux comptes, aucun actif : état « Choisis ton compte » → activation → état prêt → publication sur CE compte, rejouée sans second effet', async () => {
    // Un autre espace a un compte actif : il n'est jamais pris.
    const stranger = await seedWorkspace();
    await publishableCampaign(stranger, { connected: true });

    const t = await twoAccountsNoneActive();
    const { s } = t;

    const before = (await json(await readiness(s, s.owner, t.campaignId))) as unknown as Ready;
    expect(before.meta.ad_account).toBeNull();
    expect(before.meta.choose_ad_account).toBe(true);

    const refused = await publish(s, s.owner, t.campaignId, { accept_liability: true });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).toBeLessThan(500);
    expect((await campaignRow(t.campaignId))?.status).toBe('draft');
    expect(await adAccountOf(t.campaignId)).toBeNull();

    expect((await activateRoute(s, t.secondId)).status).toBe(200);

    const after = (await json(await readiness(s, s.owner, t.campaignId))) as unknown as Ready;
    expect(after.meta.ad_account).toMatchObject({ name: 'Second compte' });
    expect(after.meta.choose_ad_account).toBe(false);

    const key = randomUUID();
    const done = await publish(s, s.owner, t.campaignId, { accept_liability: true }, key);
    expect(done.status).toBe(202);
    expect(await adAccountOf(t.campaignId)).toBe(t.secondId);
    const row = await svc()
      .from('campaigns')
      .select('meta_campaign_id')
      .eq('id', t.campaignId)
      .single();
    const metaCampaignId = row.data?.meta_campaign_id ?? '';
    expect(fakeMeta().campaigns.get(metaCampaignId)?.refs.adAccountId).toBe(t.secondMetaId);

    // Même clé rejouée : même réponse, aucune seconde campagne chez Meta, aucun second passage en publication.
    const created = fakeMeta().campaigns.size;
    const events = await queryTestDb(
      `select count(*)::int as n from public.campaign_status_events where campaign_id='${t.campaignId}'`,
    );
    const replay = await publish(s, s.owner, t.campaignId, { accept_liability: true }, key);
    expect(replay.status).toBe(202);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(fakeMeta().campaigns.size).toBe(created);
    expect(
      await queryTestDb(
        `select count(*)::int as n from public.campaign_status_events where campaign_id='${t.campaignId}'`,
      ),
    ).toEqual(events);

    // Activer ensuite l'autre compte ne change pas une campagne déjà créée chez Meta.
    expect((await activateRoute(s, t.firstId)).status).toBe(200);
    expect(await adAccountOf(t.campaignId)).toBe(t.secondId);
    const later = (await json(await readiness(s, s.owner, t.campaignId))) as unknown as Ready;
    expect(later.meta.ad_account).toMatchObject({ name: 'Second compte' });
    expect(fakeMeta().campaigns.get(metaCampaignId)?.refs.adAccountId).toBe(t.secondMetaId);
  });

  it('espace sans aucun compte : le compte actif d’un autre espace n’est jamais pris', async () => {
    const other = await seedWorkspace();
    await publishableCampaign(other, { connected: true });
    const t = await twoAccountsNoneActive();
    expect(
      (await svc().from('ad_accounts').delete().eq('workspace_id', t.s.workspace.id)).error,
    ).toBeNull();
    const state = (await json(await readiness(t.s, t.s.owner, t.campaignId))) as unknown as Ready;
    expect(state.meta.ad_account).toBeNull();
    expect(state.meta.choose_ad_account).toBe(false);
    const res = await publish(t.s, t.s.owner, t.campaignId, { accept_liability: true });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await adAccountOf(t.campaignId)).toBeNull();
  });

  it('décision du 29/12 : un brouillon qui portait A suit B dès que B est actif ; un compte attendu périmé est refusé sans rien écrire ; une campagne publiée ne bouge plus', async () => {
    const t = await twoAccountsNoneActive();
    const { s } = t;
    expect(
      (await svc().from('campaigns').update({ ad_account_id: t.firstId }).eq('id', t.campaignId))
        .error,
    ).toBeNull();
    expect((await activateRoute(s, t.secondId)).status).toBe(200);

    const state = (await json(await readiness(s, s.owner, t.campaignId))) as unknown as Ready & {
      meta: { ad_account: { id: string; currency: string | null } };
    };
    expect(state.meta.ad_account).toMatchObject({
      id: t.secondId,
      name: 'Second compte',
      currency: 'USD',
    });
    // Lecture seule : rien n'est écrit tant qu'on ne publie pas.
    expect(await adAccountOf(t.campaignId)).toBe(t.firstId);

    // Le client avait affiché A : refus, rien d'écrit, rien chez la fausse Meta.
    const created = fakeMeta().campaigns.size;
    const stale = await publish(
      s,
      s.owner,
      t.campaignId,
      { accept_liability: true, expected_ad_account_id: t.firstId },
      randomUUID(),
    );
    expect(stale.status).toBe(409);
    expect(JSON.stringify(await json(stale))).toContain('ad_account_changed');
    expect(await adAccountOf(t.campaignId)).toBe(t.firstId);
    expect((await campaignRow(t.campaignId))?.status).toBe('draft');
    expect(fakeMeta().campaigns.size).toBe(created);

    // Avec le compte réellement affiché : publication sur B, B écrit.
    const done = await publish(
      s,
      s.owner,
      t.campaignId,
      { accept_liability: true, expected_ad_account_id: t.secondId },
      randomUUID(),
    );
    expect(done.status).toBe(202);
    expect(await adAccountOf(t.campaignId)).toBe(t.secondId);
    const row = await svc()
      .from('campaigns')
      .select('meta_campaign_id')
      .eq('id', t.campaignId)
      .single();
    expect(fakeMeta().campaigns.get(row.data?.meta_campaign_id ?? '')?.refs.adAccountId).toBe(
      t.secondMetaId,
    );

    // Campagne déjà chez Meta : activer A ne la déplace pas.
    expect((await activateRoute(s, t.firstId)).status).toBe(200);
    expect(await adAccountOf(t.campaignId)).toBe(t.secondId);
  });

  it('refus net du faux Meta (moyen de paiement absent) → retour en brouillon → autre compte choisi → publication sur le nouveau compte, écrit', async () => {
    const t = await twoAccountsNoneActive();
    const { s } = t;
    expect((await activateRoute(s, t.firstId)).status).toBe(200);
    fakeMeta().simulatePaymentMethodMissing();
    try {
      const refused = await publish(
        s,
        s.owner,
        t.campaignId,
        { accept_liability: true },
        randomUUID(),
      );
      expect(refused.status).toBeLessThan(500);
    } finally {
      fakeMeta().simulatePaymentMethodMissing(false);
    }
    const afterRefusal = await campaignRow(t.campaignId);
    expect(afterRefusal?.status).toBe('draft');
    expect(afterRefusal?.publish_attempt).toBe(1);
    expect(await adAccountOf(t.campaignId)).toBe(t.firstId);

    expect((await activateRoute(s, t.secondId)).status).toBe(200);
    const state = (await json(await readiness(s, s.owner, t.campaignId))) as unknown as Ready;
    expect(state.meta.ad_account).toMatchObject({ name: 'Second compte' });

    const done = await publish(
      s,
      s.owner,
      t.campaignId,
      { accept_liability: true, expected_ad_account_id: t.secondId },
      randomUUID(),
    );
    expect(done.status).toBe(202);
    expect(await adAccountOf(t.campaignId)).toBe(t.secondId);
    const row = await svc()
      .from('campaigns')
      .select('meta_campaign_id')
      .eq('id', t.campaignId)
      .single();
    expect(fakeMeta().campaigns.get(row.data?.meta_campaign_id ?? '')?.refs.adAccountId).toBe(
      t.secondMetaId,
    );
  });
});
