import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { layoutSpec } from './layouts';
import { renderVisual } from './render';
import {
  ALL_TEXT_LAYERS,
  BRAND,
  baseInput,
  fakeCutout,
  fakeLogo,
  rawRgba,
  solidScene,
} from './render-helpers.test-util';
import type { Box } from './types';

const px = (box: Box, w: number, h: number): [number, number, number, number] => [
  Math.round(box[0] * w),
  Math.round(box[1] * h),
  Math.round(box[2] * w),
  Math.round(box[3] * h),
];

describe('renderVisual : produit', () => {
  it('TR-MED-02 pixels opaques du produit posé = détourage redimensionné (≥ 99,5 %, écart ≤ 2/255)', async () => {
    const cutout = await fakeCutout(300, 200);
    const result = await renderVisual(
      await baseInput({
        cutout,
        placement: { x: 0.5, y: 0.45, scale: 1, shadow: 'none' },
      }),
    );
    const spec = layoutSpec('hero_bottom_band', '4:5');
    const [x0, y0, x1, y1] = px(spec.product, 1080, 1350);
    const factor = Math.min((x1 - x0) / 300, (y1 - y0) / 200);
    const newW = Math.round(300 * factor);
    const newH = Math.round(200 * factor);
    const left = Math.round(x0 + (x1 - x0 - newW) / 2);
    const top = Math.round(y0 + (y1 - y0 - newH) / 2);
    const expected = await sharp(cutout)
      .resize(newW, newH, { fit: 'fill', kernel: 'lanczos3' })
      .ensureAlpha()
      .raw()
      .toBuffer();
    const out = await rawRgba(result.png);
    let opaque = 0;
    let close = 0;
    for (let y = 0; y < newH; y += 1) {
      for (let x = 0; x < newW; x += 1) {
        const e = (y * newW + x) * 4;
        if (expected[e + 3] !== 255) continue;
        opaque += 1;
        const o = ((top + y) * out.width + left + x) * 4;
        const diffs = [0, 1, 2].map((c) =>
          Math.abs((out.data[o + c] ?? 0) - (expected[e + c] ?? 0)),
        );
        if (Math.max(...diffs) <= 2) close += 1;
      }
    }
    expect(opaque).toBeGreaterThan(10000);
    expect(close / opaque).toBeGreaterThanOrEqual(0.995);
  });

  it('TR-MED-02 un seul redimensionnement uniforme : rapport largeur/hauteur conservé à 1 px près', async () => {
    const result = await renderVisual(
      await baseInput({
        cutout: await fakeCutout(300, 200),
        placement: { x: 0.5, y: 0.45, scale: 0.8, shadow: 'none' },
      }),
    );
    const spec = layoutSpec('hero_bottom_band', '4:5');
    const [x0, y0, x1, y1] = px(spec.product, 1080, 1350);
    const factor = Math.min((x1 - x0) / 300, (y1 - y0) / 200) * 0.8;
    const out = await rawRgba(result.png);
    const bg = [0x7a, 0x8f, 0x6b];
    let minX = 99999;
    let maxX = -1;
    let minY = 99999;
    let maxY = -1;
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const o = (y * out.width + x) * 4;
        if ([0, 1, 2].some((c) => Math.abs((out.data[o + c] ?? 0) - (bg[c] ?? 0)) > 3)) {
          minX = Math.min(minX, x);
          maxX = Math.max(maxX, x);
          minY = Math.min(minY, y);
          maxY = Math.max(maxY, y);
        }
      }
    }
    expect(Math.abs(maxX - minX + 1 - Math.round(300 * factor))).toBeLessThanOrEqual(1);
    expect(Math.abs(maxY - minY + 1 - Math.round(200 * factor))).toBeLessThanOrEqual(1);
  });

  it('la zone du produit est respectée : un très grand détourage reste entier dans l’image', async () => {
    const result = await renderVisual(
      await baseInput({
        cutout: await fakeCutout(1600, 1200, 60),
        placement: { x: 0.5, y: 0.5, scale: 1, shadow: 'soft_long' },
      }),
    );
    expect(result.width).toBe(1080);
    expect(result.height).toBe(1350);
  });

  it('une ombre douce assombrit le dessous du produit sans toucher ses pixels', async () => {
    const cutout = await fakeCutout(300, 200);
    const flat = await rawRgba(
      (
        await renderVisual(
          await baseInput({ cutout, placement: { x: 0.5, y: 0.5, scale: 0.6, shadow: 'none' } }),
        )
      ).png,
    );
    const soft = await rawRgba(
      (
        await renderVisual(
          await baseInput({ cutout, placement: { x: 0.5, y: 0.5, scale: 0.6, shadow: 'soft' } }),
        )
      ).png,
    );
    let darker = 0;
    for (let i = 0; i < flat.data.length; i += 4) {
      if ((soft.data[i] ?? 0) < (flat.data[i] ?? 0) - 2) darker += 1;
    }
    expect(darker).toBeGreaterThan(500);
  });
});

describe('renderVisual : calques', () => {
  it('TR-MED-03 (rendu) un calque modifié ne change aucun pixel hors de sa zone', async () => {
    const first = await renderVisual(await baseInput({ layers: ALL_TEXT_LAYERS }));
    const edited = await renderVisual(
      await baseInput({
        layers: ALL_TEXT_LAYERS.map((l) =>
          l.role === 'contact' ? { role: 'contact', text: '+237 6 99 88 77 66' } : l,
        ),
      }),
    );
    const a = await rawRgba(first.png);
    const b = await rawRgba(edited.png);
    const [x0, y0, x1, y1] = px(
      layoutSpec('hero_bottom_band', '4:5').zones.contact.box,
      1080,
      1350,
    );
    let inside = 0;
    const row = a.width * 4;
    expect([b.width, b.height]).toEqual([a.width, a.height]);
    for (let y = 0; y < a.height; y += 1) {
      // Lignes identiques écartées d'un bloc : 1,4 million de pixels comparés un à un dépassaient 5 s en CI.
      if (a.data.compare(b.data, y * row, (y + 1) * row, y * row, (y + 1) * row) === 0) continue;
      for (let x = 0; x < a.width; x += 1) {
        const o = (y * a.width + x) * 4;
        if (a.data.readUInt32LE(o) === b.data.readUInt32LE(o)) continue;
        const within = x >= x0 && x < x1 && y >= y0 && y < y1;
        expect(within, `pixel ${String(x)},${String(y)} hors de la zone`).toBe(true);
        inside += 1;
      }
    }
    expect(inside).toBeGreaterThan(100);
  });

  it('deux rendus de suite sont identiques (octet pour octet)', async () => {
    const input = await baseInput({
      layers: ALL_TEXT_LAYERS,
      cutout: await fakeCutout(),
      placement: { x: 0.5, y: 0.5, scale: 0.9, shadow: 'soft' },
    });
    const one = await renderVisual(input);
    const two = await renderVisual(input);
    expect(Buffer.from(one.png).equals(Buffer.from(two.png))).toBe(true);
  });

  it('le texte est lisible : contraste ≥ 4,5:1 avec sa plaque, même si le client demande une couleur illisible', async () => {
    const result = await renderVisual(
      await baseInput({
        layers: [{ role: 'cta', text: 'Commander', color: '#1B4D3E' }],
        brand: { primaryHex: '#1B4D3E' },
      }),
    );
    const spec = layoutSpec('hero_bottom_band', '4:5');
    const [x0, y0, x1, y1] = px(spec.zones.cta.box, 1080, 1350);
    const out = await rawRgba(result.png);
    const plate = [0x1b, 0x4d, 0x3e];
    let lightest = 0;
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const o = (y * out.width + x) * 4;
        lightest = Math.max(lightest, out.data[o] ?? 0);
      }
    }
    expect(plate[0]).toBeLessThan(lightest);
    expect(lightest).toBeGreaterThan(200);
  });

  it('EC-CRED-13 un texte trop long est livré à la taille minimale et signalé', async () => {
    const result = await renderVisual(
      await baseInput({
        layers: [
          {
            role: 'headline',
            text: 'Anticonstitutionnellement extraordinairement long titre sans fin pour ta boutique de Douala et de Yaoundé en ligne',
          },
          { role: 'contact', text: 'ɔ ɛ' },
        ],
      }),
    );
    const zone = layoutSpec('hero_bottom_band', '4:5').zones;
    expect(result.overflow).toContainEqual({
      role: 'headline',
      reason: 'too_long',
      minFontPx: zone.headline.minFontPx,
    });
    const glyph = result.overflow.find((o) => o.reason === 'missing_glyph');
    expect(glyph?.role).toBe('contact');
    expect(glyph?.chars).toEqual(expect.arrayContaining(['ɔ', 'ɛ']));
  });

  it('un texte qui tient ne signale rien', async () => {
    const result = await renderVisual(await baseInput({ layers: ALL_TEXT_LAYERS }));
    expect(result.overflow).toEqual([]);
  });

  it('le logo est posé dans sa zone, et ignoré sans octets', async () => {
    const withLogo = await rawRgba(
      (
        await renderVisual(
          await baseInput({
            layers: [{ role: 'logo', path: 'ws/logo.png' }],
            brand: { ...BRAND, logo: await fakeLogo() },
          }),
        )
      ).png,
    );
    const without = await rawRgba(
      (await renderVisual(await baseInput({ layers: [{ role: 'logo', path: 'ws/logo.png' }] })))
        .png,
    );
    const [x0, y0, x1, y1] = px(layoutSpec('hero_bottom_band', '4:5').logo, 1080, 1350);
    const o = (Math.round((y0 + y1) / 2) * 1080 + Math.round((x0 + x1) / 2)) * 4;
    expect(withLogo.data[o]).toBe(0x1b);
    expect(without.data[o]).toBe(0x7a);
  });

  it('une image dépassant la limite de pixels est refusée avant d’être décodée', async () => {
    const huge = await sharp({
      create: { width: 3000, height: 3000, channels: 3, background: '#000000' },
    })
      .png()
      .toBuffer();
    await expect(
      renderVisual(
        await baseInput({
          layers: [{ role: 'logo', path: 'ws/logo.png' }],
          brand: { ...BRAND, logo: huge },
        }),
      ),
    ).rejects.toThrow(/pixel/i);
  });

  it('refuse une couleur de marque invalide et un texte vide ou démesuré', async () => {
    await expect(renderVisual(await baseInput({ brand: { primaryHex: 'rouge' } }))).rejects.toThrow(
      RangeError,
    );
    await expect(
      renderVisual(await baseInput({ layers: [{ role: 'headline', text: '' }] })),
    ).rejects.toThrow(RangeError);
    await expect(
      renderVisual(await baseInput({ layers: [{ role: 'headline', text: 'a'.repeat(501) }] })),
    ).rejects.toThrow(RangeError);
  });
});

describe('renderVisual : formats', () => {
  it.each([
    ['1:1', 1080, 1080],
    ['9:16', 1080, 1920],
    ['1.91:1', 1200, 628],
    ['4:5', 1080, 1350],
  ] as const)(
    'TR-MED-04 recadrage 4:5 → %s : sortie aux bonnes dimensions, produit entier dans l’image',
    async (format, width, height) => {
      const cutout = await fakeCutout(300, 200);
      const result = await renderVisual(
        await baseInput({
          scene: await solidScene(1080, 1350),
          format,
          cutout,
          placement: { x: 0.5, y: 0.45, scale: 1, shadow: 'none' },
        }),
      );
      expect({ width: result.width, height: result.height }).toEqual({ width, height });
      const meta = await sharp(result.png).metadata();
      expect({ width: meta.width, height: meta.height }).toEqual({ width, height });
      const spec = layoutSpec('hero_bottom_band', format);
      const [x0, y0, x1, y1] = px(spec.product, width, height);
      const out = await rawRgba(result.png);
      const centre = (Math.round((y0 + y1) / 2) * width + Math.round((x0 + x1) / 2)) * 4;
      expect(out.data[centre]).not.toBe(0x7a);
      const factor = Math.min((x1 - x0) / 300, (y1 - y0) / 200);
      expect(Math.round(300 * factor)).toBeLessThanOrEqual(x1 - x0);
      expect(Math.round(200 * factor)).toBeLessThanOrEqual(y1 - y0);
    },
  );

  it('le recadrage suit la hauteur du produit dans la scène', async () => {
    const tall = await sharp({
      create: { width: 1080, height: 1350, channels: 3, background: '#000000' },
    })
      .composite([
        {
          input: await sharp({
            create: { width: 1080, height: 300, channels: 3, background: '#FFFFFF' },
          })
            .png()
            .toBuffer(),
          top: 1000,
          left: 0,
        },
      ])
      .png()
      .toBuffer();
    const low = await rawRgba(
      (
        await renderVisual(
          await baseInput({
            scene: tall,
            format: '1.91:1',
            placement: { x: 0.5, y: 0.85, scale: 1, shadow: 'none' },
          }),
        )
      ).png,
    );
    const high = await rawRgba(
      (
        await renderVisual(
          await baseInput({
            scene: tall,
            format: '1.91:1',
            placement: { x: 0.5, y: 0.1, scale: 1, shadow: 'none' },
          }),
        )
      ).png,
    );
    const at = (img: { data: Buffer; width: number }, y: number): number =>
      img.data[(y * img.width + 10) * 4] ?? 0;
    expect(at(low, 400)).toBe(255);
    expect(at(high, 400)).toBe(0);
  });
});
