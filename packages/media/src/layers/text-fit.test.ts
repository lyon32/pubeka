import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { fitText, keepTogether, pathBounds, type FitRequest } from './text-fit';

const base: FitRequest = {
  text: 'Tes baskets livrées en 24 h',
  width: 900,
  height: 180,
  minPx: 56,
  maxPx: 76,
  maxLines: 2,
  align: 'left',
  weight: 800,
  color: '#FFFFFF',
};

describe('ajustement du texte dans sa zone', () => {
  it('un texte court garde la plus grande taille', async () => {
    const fit = await fitText({ ...base, text: 'Promo' });
    expect(fit.fontPx).toBe(76);
    expect(fit.tooLong).toBe(false);
    expect(fit.missing).toEqual([]);
  });

  it('un texte plus long réduit la taille sans passer sous le minimum', async () => {
    const fit = await fitText({
      ...base,
      text: 'Livraison rapide à Douala, Yaoundé et Bafoussam',
    });
    expect(fit.fontPx).toBeLessThan(76);
    expect(fit.fontPx).toBeGreaterThanOrEqual(56);
    expect(fit.tooLong).toBe(false);
    expect(fit.ink.width).toBeLessThanOrEqual(900);
    expect(fit.ink.height).toBeLessThanOrEqual(180);
  });

  it('EC-CRED-13 mot plus large que sa zone : débordement signalé même si la hauteur est bonne (239 px pour 240)', async () => {
    const fit = await fitText({
      ...base,
      text: 'Anticonstitutionnellement',
      width: 300,
      height: 240,
    });
    expect(fit.ink.height).toBeLessThanOrEqual(240);
    expect(fit.ink.width).toBeGreaterThan(300);
    expect(fit.tooLong).toBe(true);
  });

  it('EC-CRED-13 la taille n’est jamais inférieure au minimum de la zone', async () => {
    const fit = await fitText({
      ...base,
      text: 'Un texte vraiment beaucoup trop long pour tenir dans une si petite zone de calque',
      width: 360,
      height: 120,
    });
    expect(fit.tooLong).toBe(true);
    expect(fit.fontPx).toBe(56);
  });

  it('un texte trop haut pour sa zone est signalé même quand chaque mot tient en largeur', async () => {
    const fit = await fitText({
      ...base,
      text: 'un deux trois quatre cinq six sept huit neuf dix onze douze',
      width: 400,
      height: 130,
    });
    expect(fit.tooLong).toBe(true);
  });

  it.each([
    ['ɛ ɔ', ['ɛ', 'ɔ']],
    ['ẹ ọ', ['ọ']],
    ['مرحبا', ['م', 'ر', 'ح', 'ب', 'ا']],
    ['Soldes 🔥', ['🔥']],
  ])(
    'EC-CRED-13 caractère absent de Sora (%s) : signalé missing_glyph, jamais un carré silencieux',
    async (text, expected) => {
      const fit = await fitText({ ...base, text });
      expect(fit.missing.length).toBeGreaterThan(0);
      for (const char of expected) expect(fit.missing).toContain(char);
    },
  );

  it('les caractères français courants sont dans Sora (œ, é, ç, guillemets, F CFA)', async () => {
    const fit = await fitText({ ...base, text: 'Œufs frais « à 1 500 F » ç’est ça' });
    expect(fit.missing).toEqual([]);
  });

  it('le texte n’est jamais interprété comme du balisage', async () => {
    const fit = await fitText({
      ...base,
      text: '<script>alert(1)</script><svg onload=x> & "ok"',
    });
    expect(fit.svg).not.toContain('<script');
    expect(fit.svg).not.toContain('onload');
  });

  it('une zone sans place pour la plus petite taille est refusée', async () => {
    await expect(fitText({ ...base, width: 0 })).rejects.toThrow(RangeError);
    await expect(fitText({ ...base, minPx: 80, maxPx: 76 })).rejects.toThrow(RangeError);
  });

  it.each([
    ['en 24 h à Yaoundé', 'en 24\u00A0h à Yaoundé'],
    ['25 000 F', '25\u00A0000\u00A0F'],
    ['25 000 F CFA', '25\u00A0000\u00A0F\u00A0CFA'],
    ['-30 %', '-30\u00A0%'],
    ['+237 6 12 34 56 78', '+237\u00A06\u00A012\u00A034\u00A056\u00A078'],
    ['livré en 24 heures', 'livré en 24 heures'],
    ['Tes baskets livrées', 'Tes baskets livrées'],
  ])('keepTogether lie un nombre à son unité : %s', (input, expected) => {
    expect(keepTogether(input)).toBe(expected);
  });

  it('un nombre et son unité ne sont jamais séparés', async () => {
    // Dernière ligne du texte, mesurée sur les pixels : « 24 h » seul sur sa ligne serait réduit à un « h » étroit.
    const FONT = 60;
    for (let width = 330; width <= 760; width += 6) {
      const fit = await fitText({
        ...base,
        text: 'Tes baskets livrées en 24 h',
        width,
        height: 520,
        minPx: FONT,
        maxPx: FONT,
        maxLines: 6,
      });
      const { data, info } = await sharp(Buffer.from(fit.svg))
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const inked = (x: number, y: number): boolean =>
        (data[(y * info.width + x) * 4 + 3] ?? 0) > 16;
      let bottom = -1;
      for (let y = info.height - 1; y >= 0 && bottom < 0; y -= 1) {
        for (let x = 0; x < info.width; x += 1) if (inked(x, y)) bottom = y;
      }
      let left = info.width;
      let right = -1;
      for (let y = Math.max(0, bottom - Math.round(FONT * 0.6)); y <= bottom; y += 1) {
        for (let x = 0; x < info.width; x += 1) {
          if (inked(x, y)) {
            left = Math.min(left, x);
            right = Math.max(right, x);
          }
        }
      }
      expect(right - left + 1, `largeur ${String(width)} : dernière ligne`).toBeGreaterThan(
        FONT * 1.3,
      );
    }
  }, 60000);

  it.each([
    'Tes baskets livrées en 24 h',
    'Anticonstitutionnellement',
    'Œufs frais à Yaoundé, çà et là',
    'Écris-nous sur WhatsApp',
    'ÀÉÈÊÔÛÇ 25 000 F',
  ])(
    'la mesure par les tracés égale la mesure par les pixels (2 px au plus) : %s',
    async (text) => {
      // Zone très large : rien n'est coupé, on compare l'encombrement annoncé à celui des pixels rasterisés.
      const fit = await fitText({
        ...base,
        text,
        width: 1600,
        height: 400,
        minPx: 60,
        maxPx: 60,
        maxLines: 4,
      });
      const { data, info } = await sharp(Buffer.from(fit.svg))
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      let minX = info.width;
      let maxX = -1;
      let minY = info.height;
      let maxY = -1;
      for (let y = 0; y < info.height; y += 1) {
        for (let x = 0; x < info.width; x += 1) {
          if ((data[(y * info.width + x) * 4 + 3] ?? 0) > 16) {
            minX = Math.min(minX, x);
            maxX = Math.max(maxX, x);
            minY = Math.min(minY, y);
            maxY = Math.max(maxY, y);
          }
        }
      }
      expect(Math.abs(fit.ink.width - (maxX - minX + 1))).toBeLessThanOrEqual(2);
      expect(Math.abs(fit.ink.height - (maxY - minY + 1))).toBeLessThanOrEqual(2);
    },
  );
});

describe('réserves du contrôleur', () => {
  it('pathBounds lève une erreur claire pour une commande autre que M, L, Q, Z absolues', () => {
    for (const d of ['M0 0 C1 1 2 2 3 3', 'm0 0 l1 1', 'M0 0 H5', 'M0 0 A1 1 0 0 1 2 2']) {
      expect(() => pathBounds(`<svg><path d="${d}"/></svg>`)).toThrow(/commande/);
    }
    expect(pathBounds('<svg><path d="M1 2 L3 4 Q5 6 7 8 Z"/></svg>')).toEqual({
      minX: 1,
      minY: 2,
      maxX: 7,
      maxY: 8,
    });
  });

  it('jamais plus de maxLines lignes : un texte qui tient en hauteur mais pas en lignes réduit la taille', async () => {
    const fit = await fitText({
      ...base,
      text: 'Livraison rapide partout à Douala et Yaoundé',
      width: 420,
      height: 700,
      minPx: 36,
      maxPx: 76,
      maxLines: 2,
    });
    expect(fit.lines).toBeLessThanOrEqual(2);
    expect(fit.tooLong).toBe(false);
  });
});
