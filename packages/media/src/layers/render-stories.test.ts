import { describe, expect, it } from 'vitest';
import { renderVisual } from './render';
import {
  ALL_TEXT_LAYERS,
  BRAND,
  baseInput,
  fakeLogo,
  rawRgba,
  solidScene,
} from './render-helpers.test-util';
import { LAYOUT_IDS } from './types';

describe('renderVisual : Stories 9:16', () => {
  it.each(LAYOUT_IDS)(
    'TR-MED-04 Stories 9:16 : aucun pixel de calque dans les 14 %% du haut ni les 20 %% du bas (%s, scène unie, sans produit)',
    async (layoutId) => {
      const scene = await solidScene(1080, 1920);
      const bare = await rawRgba(
        (await renderVisual(await baseInput({ scene, format: '9:16', layoutId, layers: [] }))).png,
      );
      const full = await rawRgba(
        (
          await renderVisual(
            await baseInput({
              scene,
              format: '9:16',
              layoutId,
              layers: [...ALL_TEXT_LAYERS, { role: 'logo', path: 'ws/logo.png' }],
              brand: { ...BRAND, logo: await fakeLogo() },
            }),
          )
        ).png,
      );
      const top = Math.round(1920 * 0.14);
      const bottom = Math.round(1920 * 0.8);
      let changed = 0;
      let outside = 0;
      for (let y = 0; y < 1920; y += 1) {
        for (let x = 0; x < 1080; x += 1) {
          const o = (y * 1080 + x) * 4;
          const pixel = [0, 1, 2].map((c) => full.data[o + c] ?? 0);
          const plain = [0x7a, 0x8f, 0x6b];
          if (pixel.some((v, c) => v !== plain[c])) {
            changed += 1;
            if (y < top || y >= bottom) outside += 1;
          }
        }
      }
      expect(bare.height).toBe(1920);
      expect(changed).toBeGreaterThan(20000);
      expect(outside).toBe(0);
    },
  );
});
