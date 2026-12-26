// S23, décision 4 : `similar_to_visual_id` (« 3 autres », « visuels similaires ») a un vrai effet. Le visuel source est contrôlé AVANT
// toute réservation ; sa direction part au Designer (`inspiration`), ses textes et sa photo sont repris tels quels, rien n'est inventé.
import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import { fakeOpaquePng } from './fake-images';
import { create } from './generation-flow.test-helper';
import { createGeneration } from './create-generation';
import { parseStoredRequest } from './generation-schemas';
import { OTHER_WS, REQUEST, setup, WS } from './memory-generation.test-helper';

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof AppError ? `${e.code}:${JSON.stringify(e.opts.meta ?? {})}` : 'autre';
  }
};

const PHOTO = `${WS}/photo.png`;

const SPEC_V1 = {
  version: 1,
  source: 'designer',
  concept: 'Concept',
  layout_id: 'hero_bottom_band',
  layout_library: 1,
  format: '4:5',
  scene: {
    scene_prompt: 'Soft daylight on a wooden table',
    negative_prompt: 'text',
    palette: ['#1B4D3E'],
    model_id: 'fal:main',
    level: 'standard',
  },
  product: { cutout_path: null, placement: null },
  brand: { primary_hex: '#1B4D3E', accent_hex: null },
  self_check: {},
  flags: [],
  overflow: [],
  rev: 0,
};
const LAYERS = [
  { role: 'headline', text: 'Tes baskets livrées en 24 h' },
  { role: 'price', text: '25 000 F' },
  { role: 'contact', text: '+237 6 12 34 56 78' },
];

/** Un visuel source semé dans la fausse base (spec v1, sans rendu d'image) : les règles se testent sans le flux complet. */
async function seeded(over: Record<string, unknown> = {}) {
  const s = setup();
  const created = await create(s, { count: 1, ...over }, 'key-src');
  const visual = {
    id: 'e0000000-0000-4000-8000-0000000000f1',
    kind: 'image' as const,
    scenePath: `${WS}/${created.generationId}/0.png`,
    chosen: false,
    usedInCampaign: false,
    filesExpireAt: '2099-01-01T00:00:00.000Z',
    filesDeleted: false,
    deleted: false,
    leaseUntil: null as string | null,
    jobId: created.generationId,
    slot: 0,
    ws: WS,
    spec: { ...SPEC_V1 } as Record<string, unknown>,
    layers: LAYERS as unknown,
    renderPaths: {} as Record<string, string>,
  };
  s.db.visuals.push(visual);
  return { s, visual, ctx: s.member(), created };
}

/** Un visuel livré, puis une demande « similaire » sur lui. */
async function similarTo(over: Record<string, unknown> = {}, key = 'key-similar') {
  const d = await seeded();
  const request = { ...REQUEST, count: 3, similar_to_visual_id: d.visual.id, ...over };
  const run = () => createGeneration(d.ctx, d.s.deps, request, key);
  return { ...d, run };
}

function storedOf(d: Awaited<ReturnType<typeof similarTo>>, jobId: string) {
  const job = d.s.db.jobs.get(jobId);
  const stored = parseStoredRequest(job?.request);
  if (stored === null) throw new Error('demande illisible');
  return stored;
}

describe('TR-MED-01 (S23 décision 4) similar_to_visual_id : contrôles avant toute réservation', () => {
  it('un visuel inconnu ou d’un autre espace répond not_found, rien n’est réservé', async () => {
    const d = await similarTo({ similar_to_visual_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' });
    const balance = d.s.db.balance;
    const jobs = d.s.db.jobs.size;
    expect(await code(d.run())).toBe('not_found:{}');
    const v = d.s.db.visuals[0];
    if (v === undefined) throw new Error('visuel absent');
    v.ws = OTHER_WS;
    expect(
      await code(
        createGeneration(d.ctx, d.s.deps, { ...REQUEST, similar_to_visual_id: v.id }, 'k2'),
      ),
    ).toBe('not_found:{}');
    expect(d.s.db.balance).toBe(balance);
    expect(d.s.db.jobs.size).toBe(jobs);
  });

  it('une capacité non « designée » (vidéo, retouche) avec similar_to_visual_id : validation_failed, jamais ignoré, rien n’est réservé', async () => {
    for (const capability of ['c3_edit', 'c5_image_to_video']) {
      const d = await similarTo({ capability });
      const balance = d.s.db.balance;
      const jobs = d.s.db.jobs.size;
      expect(await code(d.run())).toBe('validation_failed:{"reason":"similar_unsupported"}');
      expect(d.s.db.balance).toBe(balance);
      expect(d.s.db.jobs.size).toBe(jobs);
    }
  });

  it('un visuel de la version 0 (S21) répond conflict legacy_visual', async () => {
    const d = await similarTo();
    const v = d.s.db.visuals[0];
    if (v === undefined) throw new Error('visuel absent');
    v.spec = { version: 0 };
    const balance = d.s.db.balance;
    expect(await code(d.run())).toContain('conflict');
    expect(await code(d.run())).toContain('legacy_visual');
    expect(d.s.db.balance).toBe(balance);
  });

  it('un visuel échu, supprimé ou réservé par le ménage répond gone, rien n’est réservé', async () => {
    for (const break_ of [
      (v: { filesExpireAt: string | null }) => (v.filesExpireAt = '2026-01-01T00:00:00.000Z'),
      (v: { deleted: boolean }) => (v.deleted = true),
      (v: { leaseUntil: string | null }) => (v.leaseUntil = '2099-01-01T00:00:00.000Z'),
    ]) {
      const d = await similarTo();
      const v = d.s.db.visuals[0];
      if (v === undefined) throw new Error('visuel absent');
      break_(v);
      const balance = d.s.db.balance;
      expect(await code(d.run())).toBe('gone:{}');
      expect(d.s.db.balance).toBe(balance);
    }
  });

  it('un visuel vidéo répond conflict, un spectateur répond role_insufficient', async () => {
    const d = await similarTo();
    const v = d.s.db.visuals[0];
    if (v === undefined) throw new Error('visuel absent');
    v.kind = 'video';
    expect(await code(d.run())).toContain('conflict');
    expect(await code(createGeneration(d.s.member('viewer'), d.s.deps, REQUEST, 'k3'))).toContain(
      'role_insufficient',
    );
  });
});

describe('TR-MED-01 (S23 décision 4) similar_to_visual_id : ce que le serveur reprend du visuel source', () => {
  it('la direction (concept, mise en page, palette) et les textes des calques partent dans la demande ; un seul débit', async () => {
    const d = await similarTo();
    const balance = d.s.db.balance;
    const out = await d.run();
    expect(out.created).toBe(true);
    expect(balance - d.s.db.balance).toBeGreaterThan(0);
    const stored = storedOf(d, out.generationId);
    expect(stored.inspiration).toEqual({
      concept: 'Concept',
      layout_id: 'hero_bottom_band',
      palette: ['#1B4D3E'],
    });
    expect(stored.request.copy).toEqual({
      headline: 'Tes baskets livrées en 24 h',
      price: '25 000 F',
      contact: '+237 6 12 34 56 78',
    });
    expect(stored.request.similar_to_visual_id).toBe(d.visual.id);
  });

  it('un texte donné dans la demande n’est jamais remplacé par celui du visuel source', async () => {
    const d = await similarTo({ copy: { headline: 'Nouveau titre' } });
    const out = await d.run();
    expect(storedOf(d, out.generationId).request.copy).toEqual({ headline: 'Nouveau titre' });
  });

  it('la photo du produit vient de la demande du visuel source quand la nouvelle n’en donne pas', async () => {
    const d = await seeded({ product_image_path: PHOTO });
    d.s.storage.sources.set(PHOTO, fakeOpaquePng());
    const out = await createGeneration(
      d.ctx,
      d.s.deps,
      { ...REQUEST, similar_to_visual_id: d.visual.id },
      'k-photo',
    );
    const stored = parseStoredRequest(d.s.db.jobs.get(out.generationId)?.request);
    expect(stored?.request.product_image_path).toBe(PHOTO);
  });

  it('la photo d’un visuel issu d’une modification de scène remonte au visuel d’origine', async () => {
    const d = await seeded({ product_image_path: PHOTO });
    d.s.storage.sources.set(PHOTO, fakeOpaquePng());
    const origin = d.visual;
    const editJob = [...d.s.db.jobs.values()][0];
    if (editJob === undefined) throw new Error('génération absente');
    d.s.db.jobs.set('c0000000-0000-4000-8000-000000000001', {
      ...editJob,
      id: 'c0000000-0000-4000-8000-000000000001',
      key: 'k-edit',
      request: {
        capability: 'c3_edit',
        model_id: 'fal:edit',
        level: 'standard',
        count: 1,
        edit_of_visual_id: origin.id,
        instruction: 'fond bleu',
      },
    });
    d.s.db.visuals.push({
      ...origin,
      id: 'e0000000-0000-4000-8000-0000000000aa',
      jobId: 'c0000000-0000-4000-8000-000000000001',
    });
    const out = await createGeneration(
      d.ctx,
      d.s.deps,
      { ...REQUEST, similar_to_visual_id: 'e0000000-0000-4000-8000-0000000000aa' },
      'k-chain',
    );
    const stored = parseStoredRequest(d.s.db.jobs.get(out.generationId)?.request);
    expect(stored?.request.product_image_path).toBe(PHOTO);
  });

  it('sans photo dans la demande source, la nouvelle génération n’en invente pas', async () => {
    const d = await similarTo();
    const out = await d.run();
    expect(storedOf(d, out.generationId).request.product_image_path).toBeUndefined();
  });

  it('la photo d’origine purgée répond gone product_photo_gone AVANT toute réservation', async () => {
    const d = await seeded({ product_image_path: PHOTO });
    const balance = d.s.db.balance;
    const jobs = d.s.db.jobs.size;
    const err = await code(
      createGeneration(
        d.ctx,
        d.s.deps,
        { ...REQUEST, similar_to_visual_id: d.visual.id },
        'k-gone',
      ),
    );
    expect(err).toBe('gone:{"reason":"product_photo_gone"}');
    expect(d.s.db.balance).toBe(balance);
    expect(d.s.db.jobs.size).toBe(jobs);
  });

  it('une photo donnée par la nouvelle demande n’est pas remplacée par celle du visuel source', async () => {
    const d = await seeded({ product_image_path: PHOTO });
    const other = `${WS}/autre.png`;
    d.s.storage.sources.set(other, fakeOpaquePng());
    const out = await createGeneration(
      d.ctx,
      d.s.deps,
      { ...REQUEST, similar_to_visual_id: d.visual.id, product_image_path: other },
      'k-own',
    );
    const stored = parseStoredRequest(d.s.db.jobs.get(out.generationId)?.request);
    expect(stored?.request.product_image_path).toBe(other);
  });
});

describe('EC-CRED-02 (S23 décision 4) similar_to_visual_id : même clé, une seule dépense', () => {
  it('rejouer la même clé rend la même génération, même si le visuel source a expiré entre-temps', async () => {
    const d = await similarTo();
    const first = await d.run();
    const balance = d.s.db.balance;
    const v = d.s.db.visuals[0];
    if (v === undefined) throw new Error('visuel absent');
    v.filesExpireAt = '2026-01-01T00:00:00.000Z';
    v.deleted = true;
    const again = await d.run();
    expect(again.generationId).toBe(first.generationId);
    expect(again.created).toBe(false);
    expect(d.s.db.balance).toBe(balance);
  });
});
