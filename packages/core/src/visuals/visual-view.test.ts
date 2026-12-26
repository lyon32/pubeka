import type { AttemptRow } from '@pubeka/db';
import { describe, expect, it } from 'vitest';
import { generationSlots, presentVisual, type VisualSource } from './visual-view';

const NOW = new Date('2026-12-25T12:00:00.000Z');

const attempt = (over: Partial<AttemptRow>): AttemptRow => ({
  id: 'a1',
  generationJobId: 'j',
  workspaceId: 'w',
  providerCode: 'fal',
  requestId: null,
  modelId: 'fal:main',
  slot: 0,
  expectedCount: 1,
  role: 'origin',
  state: 'prepared',
  outcome: null,
  estCostUsd: 0,
  costUsd: null,
  result: null,
  collectAttempts: 0,
  createdAt: '2026-12-25T11:00:00.000Z',
  sendingAt: null,
  sentAt: null,
  resultAt: null,
  finishedAt: null,
  ...over,
});

const layersJson = [
  { role: 'headline', text: 'Promo', color: '#112233' },
  { role: 'logo', path: 'ws/brand/logo.png' },
];
const specJson = {
  version: 1,
  source: 'designer',
  concept: 'Fond chaud',
  layout_id: 'hero_bottom_band',
  layout_library: 1,
  format: '4:5',
  scene: {
    scene_prompt: 'p',
    negative_prompt: 'n',
    palette: ['#112233'],
    model_id: 'fal:main',
    level: 'standard',
  },
  product: { cutout_path: 'ws/cutouts/x.png', placement: null },
  brand: { primary_hex: '#112233', accent_hex: null },
  self_check: {},
  flags: [],
  overflow: [{ role: 'price', reason: 'too_long', minFontPx: 18 }],
  rev: 2,
};

const source = (over: Partial<VisualSource> = {}): VisualSource => ({
  id: '11111111-1111-4111-8111-111111111111',
  kind: 'image',
  scenePath: 'ws/job/0.scene.png',
  chosen: false,
  usedInCampaign: false,
  filesExpireAt: '2026-12-31T12:00:00.000Z',
  filesDeleted: false,
  purgeClaimed: false,
  slot: 0,
  createdAt: '2026-12-25T10:00:00.000Z',
  spec: specJson,
  layers: layersJson,
  renderPaths: { '4:5': 'ws/job/0.4x5.png', cutout: 'ws/job/0.cutout.png' },
  ...over,
});

const storage = {
  signVisual: (path: string, ttl: number, name?: string) =>
    Promise.resolve(
      `https://signed.test/${path}?ttl=${String(ttl)}${name === undefined ? '' : `&dl=${name}`}`,
    ),
};

describe('S23 vue d’un visuel (une seule forme pour génération, liste et détail)', () => {
  it('S23 jamais un chemin de stockage ni la clé interne cutout', async () => {
    const out = await presentVisual(storage, source(), NOW);
    const text = JSON.stringify(out);
    expect(text).not.toContain('cutout');
    expect(text).not.toContain('ws/brand/logo.png');
    expect(Object.keys(out.formats)).toEqual(['scene', '4:5']);
    expect(out.layers).toEqual([
      { role: 'headline', text: 'Promo', color: '#112233' },
      { role: 'logo' },
    ]);
    expect(out.overflow).toEqual([{ role: 'price', reason: 'too_long', min_font_px: 18 }]);
    expect(out).toMatchObject({
      status: 'ready',
      spec_version: 1,
      rev: 2,
      model_id: 'fal:main',
      concept: 'Fond chaud',
      created_at: '2026-12-25T10:00:00.000Z',
    });
    expect(out.download_urls).toBeUndefined();
  });

  it('S23 le détail ajoute des adresses de téléchargement nommées, sans cutout', async () => {
    const out = await presentVisual(storage, source(), NOW, { download: true });
    expect(Object.keys(out.download_urls ?? {})).toEqual(['scene', '4:5']);
    expect(out.download_urls?.['4:5']).toContain('&dl=pubeka-11111111-4x5.png');
  });

  it('S23 réservé par le ménage, supprimé ou échu : expired, aucune adresse', async () => {
    for (const over of [
      { purgeClaimed: true },
      { filesDeleted: true },
      { filesExpireAt: '2026-12-25T12:00:00.000Z' },
    ]) {
      const out = await presentVisual(storage, source(over), NOW, { download: true });
      expect(out.status).toBe('expired');
      expect(out.formats).toEqual({});
      expect(out.download_urls).toEqual({});
    }
  });

  it('S23 visuel utilisé à échéance passée : prêt, et files_expire_at nul (aucune date de suppression fausse)', async () => {
    const used = { usedInCampaign: true, filesExpireAt: '2026-12-20T12:00:00.000Z' };
    const out = await presentVisual(storage, source(used), NOW, { download: true });
    expect(out.status).toBe('ready');
    expect(Object.keys(out.formats)).toEqual(['scene', '4:5']);
    expect(out.files_expire_at).toBeNull();
    // supprimé ou réservé : gone, même utilisé
    for (const over of [{ filesDeleted: true }, { purgeClaimed: true }]) {
      const gone = await presentVisual(storage, source({ ...used, ...over }), NOW);
      expect(gone.status).toBe('expired');
      expect(gone.files_expire_at).toBeNull();
    }
  });

  it('S23 un visuel de la version 0 reste affichable : pas de calques, rev nul', async () => {
    const out = await presentVisual(storage, source({ spec: { version: 0 }, layers: [] }), NOW);
    expect(out).toMatchObject({
      spec_version: 0,
      rev: null,
      model_id: null,
      layers: [],
      overflow: [],
    });
  });

  it('S23 un spec illisible n’empêche pas la liste : traité comme la version 0', async () => {
    const out = await presentVisual(storage, source({ spec: 'abc', layers: 12 }), NOW);
    expect(out).toMatchObject({ spec_version: 0, layers: [] });
  });
});

describe('S23 créneaux d’une génération (un visuel après l’autre, TR-PRF-06)', () => {
  const job = (status: string, count = 3) => ({ status, count });

  it('S23 un envoi par visuel : prêt, en cours, en attente', () => {
    const slots = generationSlots(
      job('running'),
      [
        attempt({ id: 'a0', slot: 0, state: 'done', outcome: 'delivered' }),
        attempt({ id: 'a1', slot: 1, state: 'sent' }),
        attempt({ id: 'a2', slot: 2, state: 'prepared' }),
      ],
      [{ id: 'v0', slot: 0, expired: false }],
    );
    expect(slots).toEqual([
      { slot: 0, state: 'ready', visual_id: 'v0' },
      { slot: 1, state: 'running', visual_id: null },
      { slot: 2, state: 'waiting', visual_id: null },
    ]);
  });

  it('TR-PRF-07 envoyé mais encore dans la file du fournisseur : en attente, pas « en cours »', () => {
    const slots = generationSlots(
      job('queued', 4),
      [
        attempt({ id: 'a0', slot: 0, state: 'sending' }),
        attempt({ id: 'a1', slot: 1, state: 'sent' }),
        attempt({ id: 'a2', slot: 2, state: 'ambiguous' }),
        attempt({ id: 'a3', slot: 3, state: 'result_received' }),
      ],
      [],
    );
    expect(slots.map((s) => s.state)).toEqual(['waiting', 'waiting', 'waiting', 'running']);
  });

  it('S23 un envoi qui couvre trois visuels : chacun garde sa ligne', () => {
    const slots = generationSlots(
      job('running'),
      [attempt({ slot: 0, expectedCount: 3, state: 'result_received' })],
      [],
    );
    expect(slots.map((s) => s.state)).toEqual(['running', 'running', 'running']);
  });

  it('S23 échec d’un envoi : failed ; contenu refusé : refused ; livraison trop courte : failed', () => {
    const slots = generationSlots(
      job('partial', 4),
      [
        attempt({ id: 'a0', slot: 0, state: 'done', outcome: 'failed' }),
        attempt({ id: 'a1', slot: 1, state: 'done', outcome: 'nsfw' }),
        attempt({ id: 'a2', slot: 2, expectedCount: 2, state: 'done', outcome: 'delivered' }),
      ],
      [{ id: 'v2', slot: 2, expired: false }],
    );
    expect(slots.map((s) => s.state)).toEqual(['failed', 'refused', 'ready', 'failed']);
  });

  it('S23 après la bascule : seules les tentatives du nouveau modèle comptent', () => {
    const slots = generationSlots(
      job('running', 1),
      [
        attempt({ id: 'old', role: 'origin', state: 'superseded', outcome: null }),
        attempt({ id: 'new', role: 'fallback', state: 'sent', modelId: 'hf:main' }),
      ],
      [],
    );
    expect(slots).toEqual([{ slot: 0, state: 'running', visual_id: null }]);
  });

  it('S23 génération annulée : plus aucune attente éternelle', () => {
    const slots = generationSlots(
      job('canceled', 2),
      [attempt({ slot: 0, state: 'canceled' }), attempt({ id: 'b', slot: 1, state: 'canceled' })],
      [],
    );
    expect(slots.map((s) => s.state)).toEqual(['failed', 'failed']);
  });

  it('S23 visuel prêt mais expiré : expired', () => {
    const slots = generationSlots(
      job('completed', 1),
      [attempt({ state: 'done', outcome: 'delivered' })],
      [{ id: 'v0', slot: 0, expired: true }],
    );
    expect(slots).toEqual([{ slot: 0, state: 'expired', visual_id: 'v0' }]);
  });
});
