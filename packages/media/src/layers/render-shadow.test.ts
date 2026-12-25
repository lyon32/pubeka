// Réserve du contrôleur : une ombre qui dépasse l'image ne doit jamais faire échouer le rendu d'un visuel déjà payé.
import { describe, expect, it } from 'vitest';
import { FORMATS, LAYOUT_IDS, type ProductPlacement } from './types';
import { renderVisual } from './render';
import { layoutSpec } from './layouts';
import { baseInput, fakeCutout, solidScene } from './render-helpers.test-util';

// Une mise en page ET un format par test (32 tests de ~0,3 s, 2 produits × 3 ombres chacun) : aucun ne s'approche du délai par défaut.
const CASES = LAYOUT_IDS.flatMap((layoutId) =>
  FORMATS.map((format) => [layoutId, format] as const),
);

describe('renderVisual : ombre du produit', () => {
  it.each(CASES)(
    'une ombre ne dépasse jamais l’image : %s en %s, produit très large et très haut, 3 ombres',
    async (layoutId, format) => {
      const shapes = [await fakeCutout(1200, 60, 20), await fakeCutout(60, 1200, 20)];
      const shadows: ProductPlacement['shadow'][] = ['none', 'soft', 'soft_long'];
      const { width, height } = layoutSpec(layoutId, format);
      const scene = await solidScene(width, height);
      for (const cutout of shapes) {
        for (const shadow of shadows) {
          const result = await renderVisual(
            await baseInput({
              scene,
              cutout,
              layoutId,
              format,
              placement: { x: 0.5, y: 0.5, scale: 1, shadow },
            }),
          );
          expect([result.width, result.height]).toEqual([width, height]);
        }
      }
    },
  );
});
