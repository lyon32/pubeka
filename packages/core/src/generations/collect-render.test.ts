// Livraison avec rendu des calques (S22) : le visuel naît complet (scène + produit + texte), ou n'est pas livré.
import { describe, expect, it, vi } from 'vitest';
import { fakeCutoutPng, makePng } from './fake-images';
import { getGeneration } from './get-generation';
import { purgeExpiredVisuals } from './purge-expired-visuals';
import { collectResult } from './collect-result';
import {
  attemptOf,
  create,
  deliver,
  deliverAndCollect,
  seedDesign,
  submitAll,
} from './generation-flow.test-helper';
import { setup, WS } from './memory-generation.test-helper';
import { readLayers, readRenderPaths, readVisualSpec } from '../visuals/visual-spec';

const pngSize = (bytes: Uint8Array | undefined) => {
  const view = new DataView((bytes ?? new Uint8Array(24)).buffer, bytes?.byteOffset ?? 0);
  return [view.getUint32(16), view.getUint32(20)];
};

async function deliverOne(over: Record<string, unknown> = {}) {
  const s = setup();
  const created = await create(s, { count: 1, ...over });
  await submitAll(s, created);
  const ref = created.attempts[0];
  if (ref === undefined) throw new Error('tentative absente');
  return { s, created, ref };
}

describe('collectResult avec rendu (S22)', () => {
  it('S22 le visuel livré a layers, render_paths 4:5 et un spec v1', async () => {
    const { s, ref } = await deliverOne();
    const { collected } = await deliverAndCollect(s, ref);
    expect(collected).toMatchObject({ kind: 'delivered', delivered: 1 });
    const visual = s.db.visuals[0];
    const spec = readVisualSpec(visual?.spec);
    expect(spec).toMatchObject({
      version: 1,
      source: 'designer',
      layout_id: 'hero_bottom_band',
      rev: 0,
    });
    expect(readLayers(visual?.layers)).toEqual([
      { role: 'headline', text: 'Tes baskets livrées en 24 h' },
    ]);
    const paths = readRenderPaths(visual?.renderPaths);
    expect(Object.keys(paths)).toEqual(['4:5']);
    expect(pngSize(s.storage.files.get(paths['4:5'] ?? ''))).toEqual([1080, 1350]);
    // La scène seule reste disponible, sans texte : c'est la base des modifications.
    expect(s.storage.files.has(visual?.scenePath ?? '')).toBe(true);
  });

  it('TR-MED-04 4:5 par défaut, le format demandé sinon', async () => {
    const a = await deliverOne();
    await deliverAndCollect(a.s, a.ref);
    expect(Object.keys(readRenderPaths(a.s.db.visuals[0]?.renderPaths))).toEqual(['4:5']);
    const b = await deliverOne({ format: '9:16' });
    await deliverAndCollect(b.s, b.ref);
    const paths = readRenderPaths(b.s.db.visuals[0]?.renderPaths);
    expect(Object.keys(paths)).toEqual(['9:16']);
    expect(pngSize(b.s.storage.files.get(paths['9:16'] ?? ''))).toEqual([1080, 1920]);
  });

  it('S22 rendu qui échoue 3 fois : failed, crédits rendus, coût compté', async () => {
    const { s, created, ref } = await deliverOne();
    // Détourage annoncé mais absent : le rendu échoue, jamais remplacé par la photo brute.
    seedDesign(s, created.generationId, 1, `${WS}/cutouts/absent.png`);
    await deliver(s, ref);
    const first = await collectResult(s.service, s.deps, ref);
    const second = await collectResult(s.service, s.deps, ref);
    const third = await collectResult(s.service, s.deps, ref);
    expect([first.kind, second.kind]).toEqual(['retry', 'retry']);
    expect(third).toMatchObject({ kind: 'failed', reason: 'copy_failed', finalized: true });
    expect(s.db.jobs.get(created.generationId)?.status).toBe('failed');
    expect(s.db.balance).toBe(1000);
    expect(s.db.visuals).toHaveLength(0);
    expect(s.db.costByJob.get(created.generationId)).toBeGreaterThan(0);
    expect(s.storage.files.size).toBe(0);
  });

  it('EC-CRED-13 débordement à la livraison : visuel livré, crédit consommé, overflow dans le spec', async () => {
    const { s, created, ref } = await deliverOne();
    s.db.designs.set(created.generationId, {
      ...(s.db.designs.get(created.generationId) as object),
      visuals: [
        {
          concept: 'c',
          layout_id: 'hero_bottom_band',
          scene: {
            scene_prompt: 'Soft daylight',
            negative_prompt: 'text, letters, watermark, logo',
            palette: ['#1B4D3E'],
            product_placement: null,
          },
          layers: [{ role: 'headline', text: 'Supercalifragilistic'.repeat(6) }],
          self_check: {},
          flags: [],
        },
      ],
    });
    const { collected } = await deliverAndCollect(s, ref);
    expect(collected).toMatchObject({ kind: 'delivered', delivered: 1, finalized: true });
    expect(s.db.balance).toBe(1000 - 4);
    const spec = readVisualSpec(s.db.visuals[0]?.spec);
    expect(spec.version === 1 && spec.overflow).toMatchObject([
      { role: 'headline', reason: 'too_long' },
    ]);
  });

  it('TR-MED-10 collect rejoué : un seul visuel, un seul rendu', async () => {
    const { s, ref } = await deliverOne();
    await deliver(s, ref);
    // Premier passage : la base échoue APRÈS le rendu (processus tué avant la livraison atomique).
    vi.spyOn(s.db, 'finishAttempt').mockRejectedValueOnce(new Error('processus tué'));
    await expect(collectResult(s.service, s.deps, ref)).rejects.toThrow('processus tué');
    const before = [...s.storage.files.keys()].sort();
    const again = await collectResult(s.service, s.deps, ref);
    const twice = await collectResult(s.service, s.deps, ref);
    expect(again).toMatchObject({ kind: 'delivered', delivered: 1 });
    expect(twice).toEqual({ kind: 'noop' });
    expect(s.db.visuals).toHaveLength(1);
    // Les fichiers de l'essai tué (chemins de l'essai 1) sont partis : il reste autant de fichiers, tous ceux du visuel livré (essai 2).
    const files = [...s.storage.files.keys()].sort();
    expect(files).toHaveLength(before.length);
    expect(files.some((f) => before.includes(f))).toBe(false);
    const visual = s.db.visuals[0];
    expect(files).toEqual(
      [visual?.scenePath ?? '', ...Object.values(readRenderPaths(visual?.renderPaths))].sort(),
    );
    expect((await attemptOf(s, ref)).state).toBe('done');
  });

  it('un logo du kit est posé ; un logo illisible (SVG) est écarté avec un signalement, sans échec', async () => {
    const good = await deliverOne();
    const logoPath = `${WS}/logo/logo.png`;
    good.s.storage.brand.set(
      logoPath,
      makePng(40, 20, () => [10, 80, 60, 255]),
    );
    good.s.db.designs.set(good.created.generationId, {
      ...(good.s.db.designs.get(good.created.generationId) as { brand: object }),
      brand: { primary_hex: '#1B4D3E', accent_hex: null, logo_path: logoPath },
    });
    await deliverAndCollect(good.s, good.ref);
    expect(readLayers(good.s.db.visuals[0]?.layers).map((l) => l.role)).toEqual([
      'headline',
      'logo',
    ]);

    const bad = await deliverOne();
    bad.s.storage.brand.set(logoPath, new TextEncoder().encode('<svg onload="x()"></svg>'));
    bad.s.db.designs.set(bad.created.generationId, {
      ...(bad.s.db.designs.get(bad.created.generationId) as { brand: object }),
      brand: { primary_hex: '#1B4D3E', accent_hex: null, logo_path: logoPath },
    });
    const { collected } = await deliverAndCollect(bad.s, bad.ref);
    expect(collected).toMatchObject({ kind: 'delivered' });
    const spec = readVisualSpec(bad.s.db.visuals[0]?.spec);
    expect(spec.version === 1 && spec.flags).toContain('LOGO_UNREADABLE');
    expect(readLayers(bad.s.db.visuals[0]?.layers).map((l) => l.role)).toEqual(['headline']);
  });
});

describe('ménage du détourage (S22, TR-DON-02)', () => {
  it('TR-DON-02 le détourage est supprimé avec le visuel, le cache après 7 jours', async () => {
    const { s, created, ref } = await deliverOne();
    const cacheA = `${WS}/cutouts/${'a'.repeat(64)}.png`;
    const cacheB = `${WS}/cutouts/${'b'.repeat(64)}.png`;
    await s.storage.putVisual(cacheA, fakeCutoutPng());
    seedDesign(s, created.generationId, 1, cacheA);
    await deliverAndCollect(s, ref);
    const copy = readRenderPaths(s.db.visuals[0]?.renderPaths).cutout ?? '';
    expect(copy).toBe(`${WS}/${created.generationId}/0.cutout.t1.png`);
    expect(s.storage.files.has(copy)).toBe(true);

    s.clock.advance({ days: 4 });
    await s.storage.putVisual(cacheB, fakeCutoutPng());
    s.clock.advance({ days: 4 });
    await purgeExpiredVisuals(s.service, s.deps);
    expect(s.storage.files.has(copy)).toBe(false);
    expect(s.storage.files.has(cacheA)).toBe(false);
    expect(s.storage.files.has(cacheB)).toBe(true);
  });

  it('TR-DON-02 génération échouée après le détourage : sa photo détourée du cache part aussi après 7 jours', async () => {
    const { s, created } = await deliverOne();
    const cache = `${WS}/cutouts/${'d'.repeat(64)}.png`;
    await s.storage.putVisual(cache, fakeCutoutPng());
    seedDesign(s, created.generationId, 1, cache);
    // Aucun visuel n'est jamais livré : la génération est abandonnée.
    await s.db.abandonGeneration(created.generationId, WS, 'generation_failed');
    s.clock.advance({ days: 8 });
    await purgeExpiredVisuals(s.service, s.deps);
    expect(s.storage.files.has(cache)).toBe(false);
  });

  describe('S22 deux media.collect simultanés (tâche + media.sweep) : chacun ne supprime que ses fichiers', () => {
    async function twoCollects(fail: 'none' | 'download' | 'render') {
      const { s, created, ref } = await deliverOne();
      const cache = `${WS}/cutouts/${'e'.repeat(64)}.png`;
      await s.storage.putVisual(cache, fakeCutoutPng());
      seedDesign(s, created.generationId, 1, cache);
      await deliver(s, ref);
      if (fail === 'download') {
        const real = s.deps.fetchFile;
        let calls = 0;
        vi.spyOn(s.deps, 'fetchFile').mockImplementation((url, policy) => {
          calls += 1;
          return calls === 2
            ? Promise.resolve({ ok: false, reason: 'unreachable' })
            : real(url, policy);
        });
      }
      if (fail === 'render') {
        const real = s.storage.putVisual.bind(s.storage);
        let renders = 0;
        vi.spyOn(s.storage, 'putVisual').mockImplementation((path: string, bytes: Uint8Array) => {
          if (path.includes('4x5')) {
            renders += 1;
            if (renders === 2) return Promise.reject(new Error('rendu en échec'));
          }
          return real(path, bytes);
        });
      }
      const outcomes = await Promise.all([
        collectResult(s.service, s.deps, ref),
        collectResult(s.service, s.deps, ref),
      ]);
      return { s, created, outcomes, cache };
    }

    function expectIntact(s: Awaited<ReturnType<typeof twoCollects>>['s'], cache: string) {
      expect(s.db.visuals).toHaveLength(1);
      const visual = s.db.visuals[0];
      const referenced = [
        visual?.scenePath ?? '',
        ...Object.values(readRenderPaths(visual?.renderPaths)),
      ];
      for (const path of referenced) expect(s.storage.files.has(path)).toBe(true);
      // Aucun fichier orphelin : tout ce qui est stocké est référencé (ou le cache du détourage).
      expect([...s.storage.files.keys()].filter((p) => p !== cache).sort()).toEqual(
        [...referenced].sort(),
      );
      expect(s.db.balance).toBe(1000 - 4);
    }

    it('(a) la seconde échoue au téléchargement : le visuel gagnant garde tous ses fichiers', async () => {
      const { s, outcomes, cache } = await twoCollects('download');
      expect(outcomes.map((o) => o.kind).sort()).toEqual(['delivered', 'retry']);
      expectIntact(s, cache);
    });

    it('(b) la seconde échoue au rendu : le visuel gagnant garde tous ses fichiers', async () => {
      const { s, outcomes, cache } = await twoCollects('render');
      expect(outcomes.map((o) => o.kind).sort()).toEqual(['delivered', 'retry']);
      expectIntact(s, cache);
    });

    it('(c) les deux réussissent : un seul visuel, aucun orphelin, crédits consommés une fois', async () => {
      const { s, outcomes, cache } = await twoCollects('none');
      expect(outcomes.map((o) => o.kind).sort()).toEqual(['delivered', 'noop']);
      expectIntact(s, cache);
    });
  });

  it('TR-DON-02 le faux se lit comme la vraie base : un espace très actif ne cache pas le suivant', async () => {
    const s = setup();
    const ids = ['a', 'a', 'a', 'b'].map((w, i) => ({ id: `j${String(i)}`, w }));
    for (const { id, w } of ids)
      s.db.jobs.set(id, { workspaceId: w, queuedAt: new Date() } as never);
    const from = new Date(Date.now() - 1000).toISOString();
    const to = new Date(Date.now() + 1000).toISOString();
    expect(await s.db.workspacesWithJobsBetween(from, to, 10, 2)).toEqual(['a', 'b']);
    expect(await s.db.workspacesWithJobsBetween(from, to, 1, 2)).toEqual(['a']);
  });

  it('la clé interne cutout n’apparaît jamais dans les formats montrés au client', async () => {
    const { s, created, ref } = await deliverOne();
    await s.storage.putVisual(`${WS}/cutouts/c.png`, fakeCutoutPng());
    seedDesign(s, created.generationId, 1, `${WS}/cutouts/c.png`);
    await deliverAndCollect(s, ref);
    const view = await getGeneration(s.member(), s.deps, created.generationId);
    expect(Object.keys(view.visuals[0]?.formats ?? {}).sort()).toEqual(['4:5', 'scene']);
  });
});
