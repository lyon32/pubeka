// Prix d'une génération en crédits (LLD §6.4). Valeurs fixes de TESTING §5.5 :
// plans-et-credits.md §3 (seuil 125 XAF, 1 $ = 600 XAF) et gains-images-videos.md.
import { describe, expect, it } from 'vitest';
import { creditsFor, thresholdFromMargin } from './pricing';

const USD_TO_XAF = 600;
const IMAGE_THRESHOLD_XAF = 125;

describe('thresholdFromMargin (TR-PAY-04)', () => {
  it('images et Wan : 500 XAF avec 75 % de marge donnent 125', () => {
    expect(thresholdFromMargin(500, 0.75)).toBe(125);
  });
  it('Seedance : 500 XAF avec 65 % de marge donnent 175', () => {
    expect(thresholdFromMargin(500, 0.65)).toBe(175);
  });
  it('exemple du LLD : 1 000 XAF avec 87,5 % de marge donnent 125', () => {
    expect(thresholdFromMargin(1000, 0.875)).toBe(125);
  });
  it('marge 0 : le seuil est le prix du crédit', () => {
    expect(thresholdFromMargin(500, 0)).toBe(500);
  });
  it('refuse un prix de crédit nul, négatif ou non fini', () => {
    for (const price of [0, -500, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => thresholdFromMargin(price, 0.75)).toThrow(RangeError);
    }
  });
  it('refuse une marge hors de [0 ; 0,95] (plafond de la base)', () => {
    for (const margin of [-0.01, 0.951, 1, Number.NaN]) {
      expect(() => thresholdFromMargin(500, margin)).toThrow(RangeError);
    }
  });
  it('accepte la marge maximale 0,95', () => {
    expect(thresholdFromMargin(1000, 0.95)).toBe(50);
  });
});

describe('creditsFor : images (TR-PAY-04, calcul-credits §5 bis)', () => {
  const image = (costUsd: number, units = 1, minCredits = 1) =>
    creditsFor({
      costUsd,
      units,
      usdToXaf: USD_TO_XAF,
      thresholdXaf: IMAGE_THRESHOLD_XAF,
      minCredits,
    });

  it.each([
    ['Marketing Studio 2K basse', 0.0222, 1],
    ['Seedream 5.0 Flash', 0.027, 1],
    ['Bria Product Shot', 0.04, 1],
    ['Nano Banana 2.1 4K', 0.134, 1],
    ['GPT Image 2.5 haute', 0.053, 1],
    ['GPT Image 2.5 max (126 XAF)', 0.211, 2],
    ['Marketing Studio 2K haute (264 XAF)', 0.44, 3],
    ['Marketing Studio 4K haute (433 XAF)', 0.7219, 4],
  ])('%s : %f $ donne %i crédit(s)', (_name, costUsd, expected) => {
    expect(image(costUsd)).toBe(expected);
  });

  it("coût nul : le minimum s'applique", () => {
    expect(image(0)).toBe(1);
    expect(image(0, 3, 2)).toBe(2);
  });
  it('3 images Marketing Studio standard = 1 crédit (arrondi sur le total)', () => {
    expect(image(0.0222, 3)).toBe(1);
  });
  it('juste sous le seuil : 125 XAF exactement donne 1, 125,0001 donne 2', () => {
    // 125 XAF = 0,2083333… $ : on part d'un coût en XAF pour éviter l'arrondi du dollar.
    expect(
      creditsFor({ costUsd: 125, units: 1, usdToXaf: 1, thresholdXaf: 125, minCredits: 1 }),
    ).toBe(1);
    expect(
      creditsFor({ costUsd: 125.0001, units: 1, usdToXaf: 1, thresholdXaf: 125, minCredits: 1 }),
    ).toBe(2);
    expect(
      creditsFor({ costUsd: 124.9999, units: 1, usdToXaf: 1, thresholdXaf: 125, minCredits: 1 }),
    ).toBe(1);
  });
  it('taux de change non entier (612,5 XAF pour 1 $)', () => {
    // 0,2 $ × 612,5 = 122,5 XAF → 1 ; 0,21 $ × 612,5 = 128,625 XAF → 2
    const args = { units: 1, usdToXaf: 612.5, thresholdXaf: 125, minCredits: 1 };
    expect(creditsFor({ ...args, costUsd: 0.2 })).toBe(1);
    expect(creditsFor({ ...args, costUsd: 0.21 })).toBe(2);
  });
  it('un produit flottant juste sur le seuil ne gagne pas un crédit de trop', () => {
    // 0,15 $ × 5 s × 600 = 450 XAF = 3 × 150 : sans correction, 450,00000000000006 donnerait 4.
    expect(
      creditsFor({ costUsd: 0.15, units: 5, usdToXaf: 600, thresholdXaf: 150, minCredits: 1 }),
    ).toBe(3);
  });
});

describe('creditsFor : vidéo (TR-PAY-01, TR-PAY-04, plans-et-credits §3 et §3 bis)', () => {
  const video = (costUsdPerSecond: number, seconds: number, thresholdXaf: number) =>
    creditsFor({
      costUsd: costUsdPerSecond,
      units: seconds,
      usdToXaf: USD_TO_XAF,
      thresholdXaf,
      minCredits: 2,
    });
  const WAN = thresholdFromMargin(500, 0.75);
  const SEEDANCE = thresholdFromMargin(500, 0.65);

  it.each([
    [5, 3],
    [10, 5],
    [15, 8],
    [30, 15],
  ])('Wan 3.0 720p (0,10 $/s) %i s donne %i crédits (marge 75 %%)', (seconds, expected) => {
    expect(video(0.1, seconds, WAN)).toBe(expected);
  });

  it.each([
    [5, 8],
    [10, 16],
    [15, 24],
    [30, 48],
  ])('Seedance 2.5 720p (0,462 $/s) %i s donne %i crédits (marge 65 %%)', (seconds, expected) => {
    expect(video(0.462, seconds, SEEDANCE)).toBe(expected);
  });

  it('Seedance à 75 % de marge : 12 / 23 / 34 / 67 crédits', () => {
    expect([5, 10, 15, 30].map((s) => video(0.462, s, WAN))).toEqual([12, 23, 34, 67]);
  });

  it('une vidéo coûte au moins 2 crédits (Veo 3.1 Lite 5 s, 90 XAF)', () => {
    expect(video(0.03, 5, WAN)).toBe(2);
  });
});

describe('creditsFor : arguments invalides', () => {
  const ok = { costUsd: 0.1, units: 1, usdToXaf: 600, thresholdXaf: 125, minCredits: 1 };
  it.each(['costUsd', 'units', 'usdToXaf', 'thresholdXaf', 'minCredits'] as const)(
    'lève si %s est NaN, infini ou négatif',
    (key) => {
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
        expect(() => creditsFor({ ...ok, [key]: bad })).toThrow(RangeError);
      }
    },
  );
  it('lève si le seuil est nul (division par zéro)', () => {
    expect(() => creditsFor({ ...ok, thresholdXaf: 0 })).toThrow(RangeError);
  });
  it("lève si le minimum n'est pas un entier ≥ 1", () => {
    expect(() => creditsFor({ ...ok, minCredits: 0 })).toThrow(RangeError);
    expect(() => creditsFor({ ...ok, minCredits: 1.5 })).toThrow(RangeError);
  });
  it('le résultat est un entier ≥ 1', () => {
    const credits = creditsFor(ok);
    expect(Number.isInteger(credits)).toBe(true);
    expect(credits).toBeGreaterThanOrEqual(1);
  });
});
