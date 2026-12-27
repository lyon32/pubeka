// Route + tâche de bout en bout sur la vraie base locale, avec la FAUSSE Meta et le lanceur `inline` (aucune dépense, aucun appel
// réel) : le clic sur Publier passe la campagne en publication, la tâche crée chez la fausse Meta, active, et la campagne arrive
// en « envoyée à Meta ». C'est le parcours P2 côté serveur (le parcours d'écran vient en 9/9).
import { randomUUID } from 'node:crypto';
import { claimExpiredVisuals } from '@pubeka/db';
import {
  queryTestDb,
  seedWorkspace,
  testServiceClient,
  type SeededWorkspace,
} from '@pubeka/testing';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { edit } from '../visuals/visuals-support';
import { patch, resetRateLimits } from './int-support';
import {
  campaignRow,
  json,
  publish,
  publishableCampaign,
  readiness,
  relaunch,
  update,
  seedAiVisual,
} from './publish-support';
import { overridePublishDeps } from './services';

let s: SeededWorkspace;
beforeAll(async () => {
  s = await seedWorkspace();
});
beforeEach(async () => {
  await resetRateLimits();
  overridePublishDeps(undefined);
  // Cet espace publie beaucoup de campagnes pour prouver AUTRE chose que le quota : les places des tests précédents sont libérées
  // (le quota lui-même est prouvé dans quota.int.test.ts).
  await queryTestDb('delete from private.campaign_quota_uses where workspace_id = $1', [
    s.workspace.id,
  ]);
});

describe('publication de bout en bout (fausse Meta, tâche inline)', () => {
  it('Publier → tâche → la campagne est chez la fausse Meta, enregistrée, en vérification', async () => {
    const { campaign } = await publishableCampaign(s, { connected: true });
    const res = await publish(s, s.owner, campaign.id, { accept_liability: true });
    expect(res.status).toBe(202);
    expect(((await json(res)) as unknown as { status: string }).status).toBe('publishing');

    const row = await campaignRow(campaign.id);
    expect(row).toMatchObject({ status: 'in_review', publish_phase: 'done', editable: false });
    const svc = testServiceClient();
    const full = await svc
      .from('campaigns')
      .select('meta_campaign_id, meta_adset_id, published_at, publish_error')
      .eq('id', campaign.id)
      .single();
    expect(full.data?.meta_campaign_id).toMatch(/^[0-9]{5,25}$/);
    expect(full.data?.meta_adset_id).toMatch(/^[0-9]{5,25}$/);
    expect(full.data?.published_at).not.toBeNull();
    expect(full.data?.publish_error).toBeNull();
    const ads = await svc.from('ads').select('meta_ad_id').eq('campaign_id', campaign.id);
    expect(ads.data).toHaveLength(1);
    const events = await svc
      .from('campaign_status_events')
      .select('status')
      .eq('campaign_id', campaign.id)
      .order('id', { ascending: true });
    expect((events.data ?? []).map((e) => e.status)).toEqual(['publishing', 'in_review']);
  });

  it('rejouer la même clé ne publie pas une deuxième fois', async () => {
    const { campaign } = await publishableCampaign(s, { connected: true });
    const key = randomUUID();
    expect((await publish(s, s.owner, campaign.id, { accept_liability: true }, key)).status).toBe(
      202,
    );
    const before = await queryTestDb(
      `select meta_campaign_id from public.campaigns where id='${campaign.id}'`,
    );
    const replay = await publish(s, s.owner, campaign.id, { accept_liability: true }, key);
    expect(replay.status).toBe(202);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    const after = await queryTestDb(
      `select meta_campaign_id from public.campaigns where id='${campaign.id}'`,
    );
    expect(after).toEqual(before);
  });

  it('une autre clé sur une campagne déjà chez Meta : 409 already_published, rien de recréé', async () => {
    const { campaign } = await publishableCampaign(s, { connected: true });
    expect((await publish(s, s.owner, campaign.id)).status).toBe(202);
    const again = await publish(s, s.owner, campaign.id);
    expect(again.status).toBe(409);
    expect(((await json(again)) as unknown as { code: string }).code).toBe('already_published');
  });
});

describe('S23 : le visuel choisi est exactement l’image publiée (TR-VIS-PUB)', () => {
  it('TR-VIS-PUB visuel choisi dont l’échéance est passée : prêt et publié ; ensuite les textes ne changent plus', async () => {
    const { campaign } = await publishableCampaign(s, { connected: true });
    const { visualId } = await seedAiVisual(s.workspace.id);
    const svc = testServiceClient();
    expect(
      (await patch(s, s.owner, campaign.id, { version: campaign.version, visual_id: visualId }))
        .status,
    ).toBe(200);
    // Utilisé par la campagne : le ménage ne le prend jamais, même échéance passée.
    const past = await svc
      .from('visuals')
      .update({ files_expire_at: new Date(Date.now() - 86_400_000).toISOString() })
      .eq('id', visualId);
    expect(past.error).toBeNull();
    const ready = (await json(await readiness(s, s.owner, campaign.id))) as unknown as {
      visual: { status: string };
    };
    expect(ready.visual.status).toBe('ready');
    expect((await publish(s, s.owner, campaign.id, { accept_liability: true })).status).toBe(202);
    const ad = await svc.from('ads').select('visual_id').eq('campaign_id', campaign.id).single();
    expect(ad.data?.visual_id).toBe(visualId);
    // Publié : les textes ne changent plus.
    const res = await edit(s, s.owner, visualId, {
      layers: [{ role: 'contact', op: 'set_text', value: '+237 6 99 00 11 22' }],
    });
    expect(res.status).toBe(409);
    expect(((await json(res)) as unknown as { meta: unknown }).meta).toMatchObject({
      reason: 'visual_published',
    });
  });

  it('choix → aperçu → publication → publicité : le même visuel, et le ménage ne le prend pas', async () => {
    const { campaign } = await publishableCampaign(s, { connected: true });
    const { visualId, renderPath } = await seedAiVisual(s.workspace.id);
    const svc = testServiceClient();

    const chosen = await patch(s, s.owner, campaign.id, {
      version: campaign.version,
      visual_id: visualId,
    });
    expect(chosen.status).toBe(200);

    // L'aperçu montre le rendu choisi (compartiment visuals), jamais la photo téléversée.
    const ready = (await json(await readiness(s, s.owner, campaign.id))) as unknown as {
      visual: { status: string; url: string };
    };
    expect(ready.visual.status).toBe('ready');
    expect(ready.visual.url).toContain(`/visuals/${renderPath}`);

    expect((await publish(s, s.owner, campaign.id, { accept_liability: true })).status).toBe(202);
    expect((await campaignRow(campaign.id))?.status).toBe('in_review');

    const ad = await svc.from('ads').select('visual_id').eq('campaign_id', campaign.id).single();
    expect(ad.data?.visual_id).toBe(visualId);
    const kept = await svc
      .from('campaigns')
      .select('visual_id, visual_source_id')
      .eq('id', campaign.id)
      .single();
    expect(kept.data).toEqual({ visual_id: visualId, visual_source_id: null });

    // Ménage : horloge de 1998, seule fenêtre où ces deux visuels sont échus. Le visuel utilisé n'est PAS pris, un visuel libre l'est.
    const free = await seedAiVisual(s.workspace.id, { expireAt: '1997-12-31T00:00:00Z' });
    const used = await svc
      .from('visuals')
      .update({ files_expire_at: '1997-12-31T00:00:00Z' })
      .eq('id', visualId);
    expect(used.error).toBeNull();
    const claimed = (await claimExpiredVisuals(svc, '1998-01-01T00:00:00Z', 1000, 60)).map(
      (v) => v.visualId,
    );
    expect(claimed).toContain(free.visualId);
    expect(claimed).not.toContain(visualId);
  });

  it('visuel au texte qui déborde : la publication est refusée avant toute dépense, la photo n’est pas publiée à sa place', async () => {
    const { campaign } = await publishableCampaign(s, { connected: true });
    const { visualId } = await seedAiVisual(s.workspace.id, {
      overflow: [{ role: 'headline', reason: 'too_long', minFontPx: 24 }],
    });
    expect(
      (await patch(s, s.owner, campaign.id, { version: campaign.version, visual_id: visualId }))
        .status,
    ).toBe(200);
    const res = await publish(s, s.owner, campaign.id, { accept_liability: true });
    expect(res.status).toBe(400);
    expect((await json(res)) as unknown as { meta: { reason: string } }).toMatchObject({
      meta: { reason: 'visual_unusable' },
    });
    expect((await campaignRow(campaign.id))?.status).toBe('draft');
  });

  it('relance en copie : le visuel IA suit ; devenu indisponible, une erreur claire (410), jamais la photo à sa place', async () => {
    const { campaign } = await publishableCampaign(s, { connected: true });
    const { visualId } = await seedAiVisual(s.workspace.id);
    const svc = testServiceClient();
    expect(
      (await patch(s, s.owner, campaign.id, { version: campaign.version, visual_id: visualId }))
        .status,
    ).toBe(200);
    expect((await publish(s, s.owner, campaign.id, { accept_liability: true })).status).toBe(202);

    const copied = await relaunch(s, s.owner, campaign.id, { mode: 'copy', visual_mode: 'same' });
    expect(copied.status).toBe(201);
    const copy = (await json(copied)) as unknown as { id: string; visual_id: string | null };
    expect(copy.visual_id).toBe(visualId);

    const gone = await svc
      .from('visuals')
      .update({ files_deleted_at: new Date().toISOString() })
      .eq('id', visualId);
    expect(gone.error).toBeNull();
    const refused = await relaunch(s, s.owner, campaign.id, { mode: 'copy', visual_mode: 'same' });
    expect(refused.status).toBe(410);
    expect((await json(refused)) as unknown as { meta: { reason: string } }).toMatchObject({
      meta: { reason: 'visual_expired' },
    });
  });

  it('campagne publiée : remplacer le visuel IA par une photo, après l’accord de Meta, libère l’ancien visuel (7 jours neufs)', async () => {
    const { campaign, sourceId } = await publishableCampaign(s, { connected: true });
    const { visualId } = await seedAiVisual(s.workspace.id);
    const svc = testServiceClient();
    expect(
      (await patch(s, s.owner, campaign.id, { version: campaign.version, visual_id: visualId }))
        .status,
    ).toBe(200);
    expect((await publish(s, s.owner, campaign.id, { accept_liability: true })).status).toBe(202);
    const version = (await campaignRow(campaign.id))?.version ?? 0;

    const res = await update(s, s.owner, campaign.id, {
      version,
      visual_source_id: sourceId,
      confirm_review: true,
    });
    expect(res.status).toBe(200);

    const kept = await svc
      .from('campaigns')
      .select('visual_id, visual_source_id')
      .eq('id', campaign.id)
      .single();
    expect(kept.data).toEqual({ visual_id: null, visual_source_id: sourceId });
    const ad = await svc.from('ads').select('visual_id').eq('campaign_id', campaign.id).single();
    expect(ad.data?.visual_id).toBeNull();
    const old = await svc
      .from('visuals')
      .select('used_in_campaign, files_expire_at')
      .eq('id', visualId)
      .single();
    expect(old.data?.used_in_campaign).toBe(false);
    const days = (Date.parse(old.data?.files_expire_at ?? '') - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThan(7.1);
  });
});
