// S23 : le visuel IA choisi dans l'assistant est EXACTEMENT l'image publiée (rendu 4:5, texte compris), jamais la scène sans
// texte, jamais un repli silencieux sur la photo (EC-CAMP-06, TR-VIS-PUB). Aucun appel à Meta : fausse plateforme.
import { AppError } from '@pubeka/contracts';
import { FakeMetaConnector, MetaGraphError, type PlatformToken } from '@pubeka/platforms';
import { describe, expect, it } from 'vitest';
import type { ServiceCtx } from '../../context';
import { ANALYSIS, NOW, PAGE, W } from '../campaigns.test-helper';
import { loadPublishInputs } from './load-inputs';
import { getPublicationReadiness } from './publication-readiness';
import { publishCampaign } from './publish-campaign';
import { KEY_A, PHOTO_PATH, publishWorld, type PublishWorld } from './publish.test-helper';
import { runPublication } from './run-publication';
import { listCampaignAds } from '../sync/campaign-lists';

const VISUAL = '00000000-0000-4000-8000-0000000000e1';
const RENDER_4X5 = `${W}/job1/1.4x5.png`;
const SCENE = `${W}/job1/1.scene.png`;
const TOKEN: PlatformToken = { accessToken: 'jeton-de-test', expiresAt: null };

const SPEC_V1 = {
  version: 1,
  source: 'designer',
  concept: 'Produit sur fond clair',
  layout_id: 'hero_bottom_band',
  layout_library: 1,
  format: '4:5',
  scene: {
    scene_prompt: 'warm light',
    negative_prompt: 'text, letters, watermark, logo',
    palette: ['#1B4D3E'],
    model_id: 'fal:main',
    level: 'standard',
  },
  product: { cutout_path: null, placement: null },
  brand: { primary_hex: '#1B4D3E', accent_hex: null },
  self_check: { readability_1s: true },
  flags: [],
  overflow: [],
  rev: 0,
};

function aiWorld(visual: Record<string, unknown> = {}): PublishWorld {
  const w = publishWorld({ draft: { visual_id: VISUAL } });
  w.db.rows('visuals').push({
    id: VISUAL,
    workspace_id: W,
    kind: 'image',
    spec: SPEC_V1,
    render_paths: { '4:5': RENDER_4X5, '1:1': `${W}/job1/1.1x1.png` },
    scene_path: SCENE,
    files_expire_at: null,
    files_deleted_at: null,
    files_purge_claimed_at: null,
    used_in_campaign: false,
    ...visual,
  });
  w.db.put('visuals', RENDER_4X5, new Uint8Array([9, 9]));
  w.db.put('visuals', SCENE, new Uint8Array([8]));
  return w;
}

async function runTask(w: PublishWorld, fake: FakeMetaConnector): Promise<void> {
  const svcCtx: ServiceCtx = { requestId: 'req_TASK', svc: w.db.asService(), now: () => NOW };
  await runPublication(
    svcCtx,
    { campaignId: w.campaignId, workspaceId: W },
    {
      connector: fake,
      loadToken: () => Promise.resolve(TOKEN),
      metaPublishEnabled: () => true,
      beforeSpend: w.hooks.beforeSpend,
      afterAccepted: w.hooks.afterAccepted,
      release: w.hooks.release,
    },
  );
}

async function failure(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('une AppError était attendue');
}

const accept = { idempotencyKey: KEY_A, acceptLiability: true };

describe('TR-VIS-PUB : l’image publiée est le visuel choisi', () => {
  it('les entrées de publication prennent le rendu 4:5 du compartiment visuals, jamais la scène ni la photo', async () => {
    const w = aiWorld();
    const inputs = await loadPublishInputs(
      w.db.asDb(),
      W,
      {
        page_id: PAGE,
        ad_account_id: 'ad1',
        analysis_id: ANALYSIS,
        visual_source_id: null,
        visual_id: VISUAL,
      },
      NOW,
    );
    expect(inputs.visual).toMatchObject({
      visualId: VISUAL,
      sourceId: null,
      bucket: 'visuals',
      filePath: RENDER_4X5,
      defect: null,
    });
  });

  it('l’aperçu montre la même image que la publication', async () => {
    const w = aiWorld();
    const ready = await getPublicationReadiness(w.ctx, w.campaignId);
    expect(ready.visual).toMatchObject({
      status: 'ready',
      url: `https://storage.test/visuals/${RENDER_4X5}?ttl=900`,
    });
  });

  it('la tâche envoie à Meta l’adresse du rendu choisi', async () => {
    const w = aiWorld();
    await publishCampaign(w.ctx, w.campaignId, accept, w.deps);
    const fake = new FakeMetaConnector();
    await runTask(w, fake);
    const sent = [...fake.campaigns.values()][0]?.spec.creative.mediaUrl;
    expect(sent).toContain(`/visuals/${RENDER_4X5}`);
    expect(sent).not.toContain('/sources/');
  });

  it('TR-VIS-PUB : visuel utilisé dont l’échéance est passée : toujours publiable (le ménage ne le prend jamais)', async () => {
    const used = { used_in_campaign: true, files_expire_at: '2026-10-01T00:00:00.000Z' };
    const w = aiWorld(used);
    const ready = await getPublicationReadiness(w.ctx, w.campaignId);
    expect(ready.visual).toMatchObject({ status: 'ready' });
    await publishCampaign(w.ctx, w.campaignId, accept, w.deps);
    const fake = new FakeMetaConnector();
    await runTask(w, fake);
    expect([...fake.campaigns.values()][0]?.spec.creative.mediaUrl).toContain(RENDER_4X5);
  });

  it('TR-VIS-PUB : visuel non utilisé dont l’échéance est passée : toujours échu', async () => {
    const w = aiWorld({ used_in_campaign: false, files_expire_at: '2026-10-01T00:00:00.000Z' });
    const error = await failure(publishCampaign(w.ctx, w.campaignId, accept, w.deps));
    expect(error.code).toBe('gone');
  });

  it('TR-VIS-PUB : visuel utilisé mais réservé par le ménage : gone, même utilisé', async () => {
    const w = aiWorld({
      used_in_campaign: true,
      files_purge_claimed_at: '2026-10-02T00:00:00.000Z',
    });
    const error = await failure(publishCampaign(w.ctx, w.campaignId, accept, w.deps));
    expect(error.code).toBe('gone');
  });

  it('pas de repli silencieux : le visuel choisi est introuvable, la photo n’est pas publiée à sa place', async () => {
    const w = aiWorld();
    w.db.rows('visuals').length = 0;
    const error = await failure(publishCampaign(w.ctx, w.campaignId, accept, w.deps));
    expect(error.code).toBe('validation_failed');
    expect(w.hooks.events).toEqual([]);
  });

  it('fichier parti du stockage : 410 gone, rien n’est dépensé', async () => {
    const w = aiWorld();
    w.db.objects.delete(`visuals/${RENDER_4X5}`);
    const error = await failure(publishCampaign(w.ctx, w.campaignId, accept, w.deps));
    expect(error.code).toBe('gone');
    expect(error.opts.meta).toMatchObject({ reason: 'visual_expired', visual_id: VISUAL });
    expect(w.hooks.events).toEqual([]);
  });

  it('fichiers supprimés par le ménage : 410 gone', async () => {
    const w = aiWorld({ files_deleted_at: '2026-10-11T00:00:00Z' });
    const error = await failure(publishCampaign(w.ctx, w.campaignId, accept, w.deps));
    expect(error.code).toBe('gone');
    expect(w.hooks.events).toEqual([]);
  });

  it('rendu 4:5 absent : refus clair avant toute publication', async () => {
    const w = aiWorld({ render_paths: { '1:1': `${W}/job1/1.1x1.png` } });
    const error = await failure(publishCampaign(w.ctx, w.campaignId, accept, w.deps));
    expect(error.code).toBe('validation_failed');
    expect(error.opts.meta).toMatchObject({ reason: 'visual_unusable', defect: 'render_missing' });
    expect(w.hooks.events).toEqual([]);
  });

  it('texte qui déborde (spec.overflow non vide) : refus clair avant toute publication', async () => {
    const overflow = [{ role: 'headline', reason: 'too_long', minFontPx: 24 }];
    const w = aiWorld({ spec: { ...SPEC_V1, overflow } });
    const error = await failure(publishCampaign(w.ctx, w.campaignId, accept, w.deps));
    expect(error.code).toBe('validation_failed');
    expect(error.opts.meta).toMatchObject({ reason: 'visual_unusable', defect: 'text_overflow' });
    expect(w.hooks.events).toEqual([]);
    const ready = await getPublicationReadiness(w.ctx, w.campaignId);
    expect(ready.visual).toEqual({ status: 'missing', url: null, expires_at: null });
  });

  it('visuel d’un autre espace : jamais lu', async () => {
    const w = aiWorld({ workspace_id: '00000000-0000-4000-8000-0000000000a2' });
    const error = await failure(publishCampaign(w.ctx, w.campaignId, accept, w.deps));
    expect(error.code).toBe('validation_failed');
  });

  it('la liste des publicités montre le rendu choisi, pas la photo', async () => {
    const w = aiWorld();
    w.db.rows('ads').push({
      id: w.db.nextId(),
      workspace_id: W,
      campaign_id: w.campaignId,
      format: '4:5',
      variant: null,
      status: 'paused',
    });
    const { data } = await listCampaignAds(w.ctx, w.campaignId);
    expect(data[0]?.photo_url).toContain(`/visuals/${RENDER_4X5}`);
  });

  it('la publicité enregistrée garde le visuel publié (ads.visual_id), et un rejeu n’en crée pas une seconde', async () => {
    const w = aiWorld();
    await publishCampaign(w.ctx, w.campaignId, accept, w.deps);
    const fake = new FakeMetaConnector();
    await runTask(w, fake);
    expect(w.db.rows('ads')).toHaveLength(1);
    expect(w.db.rows('ads')[0]).toMatchObject({ campaign_id: w.campaignId, visual_id: VISUAL });
    await runTask(w, fake);
    expect(w.db.rows('ads')).toHaveLength(1);
    expect(fake.createAttempts).toBe(1);
  });

  it('republication après un refus : la ligne vidée est réutilisée et reçoit le visuel publié', async () => {
    const w = aiWorld();
    await publishCampaign(w.ctx, w.campaignId, accept, w.deps);
    w.db.rows('ads').push({
      id: w.db.nextId(),
      workspace_id: W,
      campaign_id: w.campaignId,
      meta_ad_id: null,
      meta_creative_id: null,
      format: '4:5',
      status: 'paused',
      visual_id: null,
    });
    await runTask(w, new FakeMetaConnector());
    expect(w.db.rows('ads')).toHaveLength(1);
    expect(w.db.rows('ads')[0]).toMatchObject({ visual_id: VISUAL });
  });

  it('publication retirée chez Meta : le visuel n’est plus lié à la publicité, ses textes redeviennent modifiables', async () => {
    const w = aiWorld();
    await publishCampaign(w.ctx, w.campaignId, accept, w.deps);
    const fake = new FakeMetaConnector();
    fake.resume = () => Promise.reject(new MetaGraphError({ code: 100, message: 'refus' }, 400));
    await runTask(w, fake);
    expect([...fake.campaigns.values()].every((c) => c.deleted)).toBe(true);
    // La ligne reste (statistiques), sans identifiant Meta NI visuel : `update_visual_render` refuse tout visuel lié à une ligne `ads`.
    expect(w.db.rows('ads')).toHaveLength(1);
    expect(w.db.rows('ads')[0]).toMatchObject({ meta_ad_id: null, visual_id: null });
    expect(w.db.rows('campaigns')[0]).toMatchObject({ status: 'error', visual_id: VISUAL });
  });

  it('campagne avec une photo : ads.visual_id reste nul', async () => {
    const w = publishWorld();
    await publishCampaign(w.ctx, w.campaignId, accept, w.deps);
    await runTask(w, new FakeMetaConnector());
    expect(w.db.rows('ads')[0]?.visual_id ?? null).toBeNull();
  });
});

describe('photo de la campagne quand un visuel IA est choisi (S23)', () => {
  it('TR-VIS-PHOTO la photo de l’étape Sources reste donnée, à côté du visuel choisi', async () => {
    const w = aiWorld();
    const r = await getPublicationReadiness(w.ctx, w.campaignId);
    expect(r.visual.url).toContain(RENDER_4X5);
    expect(r.campaign_photo_url).toBe(`https://storage.test/sources/${PHOTO_PATH}?ttl=900`);
  });

  it('le visuel choisi a disparu : la photo est quand même proposée', async () => {
    const w = aiWorld({ files_deleted_at: '2026-10-11T00:00:00Z' });
    const r = await getPublicationReadiness(w.ctx, w.campaignId);
    expect(r.visual.status).toBe('expired');
    expect(r.campaign_photo_url).toContain(PHOTO_PATH);
  });

  it('photo absente, expirée ou supprimée du stockage : aucune adresse', async () => {
    const none = aiWorld();
    none.db.rows('sources').length = 0;
    const expired = aiWorld();
    for (const source of expired.db.rows('sources')) source.expires_at = '2026-10-11T00:00:00Z';
    const gone = aiWorld();
    gone.db.objects.delete(`sources/${PHOTO_PATH}`);
    for (const w of [none, expired, gone]) {
      expect((await getPublicationReadiness(w.ctx, w.campaignId)).campaign_photo_url).toBeNull();
    }
  });
});
