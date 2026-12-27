// Un visuel livré (scène + produit détouré + calques) pour les tests de modification.
import { renderVisual } from '@pubeka/media';
import { fakeCutoutPng, fakeScenePng } from '../generations/fake-images';
import { create, deliverAndCollect, submitAll } from '../generations/generation-flow.test-helper';
import { setup, standardModel, WS } from '../generations/memory-generation.test-helper';
import { fakeDesignDeps } from './fake-design-deps';

/**
 * Premier rendu d'un processus de test, fait avant les tests. Le premier rendu paie une fois l'initialisation de Satori
 * (WebAssembly de mise en page, décompression des polices) et de sharp ; sur un poste chargé, ce coût unique multiplié
 * dépassait à lui seul la part du délai de 5 s du premier test de chaque fichier (mesure : voir docs/suivi/S24.md).
 */
export async function warmRenderer(): Promise<void> {
  await renderVisual({
    scene: fakeScenePng(),
    cutout: fakeCutoutPng(),
    placement: { x: 0.5, y: 0.55, scale: 0.8, shadow: 'soft' },
    layoutId: 'hero_bottom_band',
    format: '4:5',
    layers: [{ role: 'headline', text: 'Test' }],
    brand: { primaryHex: '#1B4D3E' },
  });
}

export const CACHE = `${WS}/cutouts/${'c'.repeat(64)}.png`;

export async function deliveredVisual(over: Record<string, unknown> = {}) {
  const s = setup();
  s.db.models.set(
    'fal:edit',
    standardModel({
      id: 'fal:edit',
      providerCode: 'fal',
      capabilities: ['c3_edit'],
      level: {
        unit: 'image',
        costUsd: 0.04,
        credits: 3,
        creditsByDuration: null,
        durationsAllowed: null,
        providerParams: { promptField: 'prompt', referenceField: 'image_urls' },
        estSeconds: 30,
      },
    }),
  );
  const created = await create(s, { count: 1, ...over });
  await s.storage.putVisual(CACHE, fakeCutoutPng());
  s.db.designs.set(created.generationId, {
    version: 1,
    prompt_version: 'designer@2',
    visuals: [
      {
        concept: 'Concept',
        layout_id: 'hero_bottom_band',
        scene: {
          scene_prompt: 'Soft daylight on a wooden table',
          negative_prompt: 'text, letters, watermark, logo',
          palette: ['#1B4D3E'],
          product_placement: { x: 0.5, y: 0.55, scale: 0.8, shadow: 'soft' },
        },
        layers: [
          { role: 'headline', text: 'Tes baskets livrées en 24 h' },
          { role: 'price', text: '25 000 F' },
          { role: 'contact', text: '+237 6 12 34 56 78' },
        ],
        self_check: {},
        flags: [],
      },
    ],
    cutout_path: CACHE,
    brand: { primary_hex: '#1B4D3E', accent_hex: '#E8A33D', logo_path: null },
    flags: [],
  });
  await submitAll(s, created);
  const ref = created.attempts[0];
  if (ref === undefined) throw new Error('tentative absente');
  await deliverAndCollect(s, ref);
  const visual = s.db.visuals[0];
  if (visual === undefined) throw new Error('visuel absent');
  const design = fakeDesignDeps(s.deps);
  return {
    s,
    created,
    visual,
    design,
    ctx: s.member(),
    scenePath: visual.scenePath ?? '',
  };
}
