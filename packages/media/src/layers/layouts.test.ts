import { describe, expect, it } from 'vitest';
import { allLayoutSpecs, FORMAT_SIZES, layoutSpec } from './layouts';
import { FORMATS, LAYOUT_IDS, STORIES_SAFE, TEXT_ROLES, type Box, type LayoutSpec } from './types';

const EPS = 1e-6;

function everyBox(spec: LayoutSpec): { name: string; box: Box }[] {
  return [
    ...TEXT_ROLES.map((role) => ({ name: role, box: spec.zones[role].box })),
    ...spec.bands.map((band, i) => ({ name: `bande ${String(i)}`, box: band.box })),
    { name: 'logo', box: spec.logo },
    { name: 'produit', box: spec.product },
    ...(spec.productAfter ? [{ name: 'produit après', box: spec.productAfter }] : []),
  ];
}

describe('bibliothèque de mises en page', () => {
  it('contient 8 identifiants × 4 formats = 32 mises en page', () => {
    expect(allLayoutSpecs()).toHaveLength(32);
    expect(LAYOUT_IDS).toHaveLength(8);
  });

  it('TR-MED-04 4 formats : dimensions exactes 1080×1350, 1080×1920, 1080×1080, 1200×628', () => {
    expect(FORMAT_SIZES['4:5']).toEqual({ width: 1080, height: 1350 });
    expect(FORMAT_SIZES['9:16']).toEqual({ width: 1080, height: 1920 });
    expect(FORMAT_SIZES['1:1']).toEqual({ width: 1080, height: 1080 });
    expect(FORMAT_SIZES['1.91:1']).toEqual({ width: 1200, height: 628 });
    for (const spec of allLayoutSpecs()) {
      expect({ width: spec.width, height: spec.height }).toEqual(FORMAT_SIZES[spec.format]);
    }
  });

  it('TR-MED-04 Stories 9:16 : tous les calques (8 mises en page, tous les rôles, logo, bande) dans y ∈ [0,14 ; 0,80]', () => {
    for (const id of LAYOUT_IDS) {
      const spec = layoutSpec(id, '9:16');
      for (const { name, box } of everyBox(spec)) {
        expect(box[1], `${id} ${name} : haut`).toBeGreaterThanOrEqual(STORIES_SAFE.top - EPS);
        expect(box[3], `${id} ${name} : bas`).toBeLessThanOrEqual(1 - STORIES_SAFE.bottom + EPS);
      }
    }
  });

  it('chaque boîte reste dans l’image et a une surface positive', () => {
    for (const spec of allLayoutSpecs()) {
      for (const { name, box } of everyBox(spec)) {
        const label = `${spec.id} ${spec.format} ${name}`;
        expect(box[0], label).toBeGreaterThanOrEqual(0);
        expect(box[1], label).toBeGreaterThanOrEqual(0);
        expect(box[2], label).toBeLessThanOrEqual(1 + EPS);
        expect(box[3], label).toBeLessThanOrEqual(1 + EPS);
        expect(box[2] - box[0], label).toBeGreaterThan(0.003);
        expect(box[3] - box[1], label).toBeGreaterThan(0.003);
      }
    }
  });

  it('EC-CRED-13 chaque zone de texte a une taille minimale ≥ 36 px (référence 1080)', () => {
    for (const spec of allLayoutSpecs()) {
      for (const role of TEXT_ROLES) {
        const zone = spec.zones[role];
        const reference = (zone.minFontPx * 1080) / spec.width;
        expect(reference, `${spec.id} ${spec.format} ${role}`).toBeGreaterThanOrEqual(36);
        expect(zone.maxFontPx).toBeGreaterThanOrEqual(zone.minFontPx);
      }
    }
  });

  it('une zone de texte contient au moins sa plus petite taille sur chaque ligne', () => {
    for (const spec of allLayoutSpecs()) {
      for (const role of TEXT_ROLES) {
        const zone = spec.zones[role];
        const heightPx = (zone.box[3] - zone.box[1]) * spec.height;
        expect(heightPx, `${spec.id} ${spec.format} ${role}`).toBeGreaterThanOrEqual(
          zone.minFontPx * zone.maxLines,
        );
      }
    }
  });

  it('les zones de texte ne se chevauchent pas', () => {
    for (const spec of allLayoutSpecs()) {
      const zones = TEXT_ROLES.map((role) => ({ role, box: spec.zones[role].box }));
      for (const [i, a] of zones.entries()) {
        for (const b of zones.slice(i + 1)) {
          const overlapX = Math.min(a.box[2], b.box[2]) - Math.max(a.box[0], b.box[0]);
          const overlapY = Math.min(a.box[3], b.box[3]) - Math.max(a.box[1], b.box[1]);
          expect(
            overlapX > 0.001 && overlapY > 0.001,
            `${spec.id} ${spec.format} ${a.role}/${b.role}`,
          ).toBe(false);
        }
      }
    }
  });

  it('before_after a deux emplacements pour le produit, les autres un seul', () => {
    for (const format of FORMATS) {
      expect(layoutSpec('before_after', format).productAfter).not.toBeNull();
      expect(layoutSpec('hero_bottom_band', format).productAfter).toBeNull();
    }
  });

  it('chaque mise en page décrit sa zone vide en une phrase pour le prompt de la scène', () => {
    expect(layoutSpec('hero_bottom_band', '4:5').emptyZoneLabel).toMatch(
      /^the bottom \d+% of the frame$/,
    );
    expect(layoutSpec('hero_top_title', '4:5').emptyZoneLabel).toMatch(
      /^the top \d+% of the frame$/,
    );
    expect(layoutSpec('split_left_product', '4:5').emptyZoneLabel).toMatch(
      /^the right \d+% of the frame$/,
    );
    expect(layoutSpec('lifestyle_full_bleed', '4:5').emptyZoneLabel).toMatch(/of the frame$/);
  });

  it('rend la même entrée à chaque appel', () => {
    expect(layoutSpec('promo_burst', '1:1')).toBe(layoutSpec('promo_burst', '1:1'));
  });

  it('TR-MED-02 aucun calque ne recouvre la zone du produit (promo_burst : au plus 5 % de la zone)', () => {
    const MAX_BURST_OVERLAP = 0.05;
    const area = (b: Box): number => (b[2] - b[0]) * (b[3] - b[1]);
    const overlap = (a: Box, b: Box): number =>
      Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
      Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
    for (const spec of allLayoutSpecs()) {
      const products = [spec.product, ...(spec.productAfter ? [spec.productAfter] : [])];
      const layers = [
        ...TEXT_ROLES.map((role) => ({ name: role, box: spec.zones[role].box })),
        { name: 'logo', box: spec.logo },
      ];
      for (const product of products) {
        for (const layer of layers) {
          const share = overlap(layer.box, product) / area(product);
          const allowed =
            spec.id === 'promo_burst' && layer.name === 'promo' ? MAX_BURST_OVERLAP : 0;
          expect(share, `${spec.id} ${spec.format} ${layer.name}`).toBeLessThanOrEqual(allowed);
        }
      }
    }
  });

  it('minimal_frame : cadre complet autour de la scène (4 côtés en paysage), logo et pastille à l’intérieur avec une marge', () => {
    for (const format of FORMATS) {
      const spec = layoutSpec('minimal_frame', format);
      const lines = spec.bands.filter(
        (b) => Math.min(b.box[2] - b.box[0], b.box[3] - b.box[1]) < 0.03 && b.opacity === 1,
      );
      expect(lines.length, format).toBeGreaterThanOrEqual(format === '1.91:1' ? 4 : 3);
      const margin = 0.008;
      for (const inner of [spec.logo, spec.zones.promo.box]) {
        for (const line of lines) {
          const apart =
            inner[2] + margin <= line.box[0] ||
            inner[0] - margin >= line.box[2] ||
            inner[3] + margin <= line.box[1] ||
            inner[1] - margin >= line.box[3];
          expect(apart, `${format} : un calque touche le cadre`).toBe(true);
        }
      }
    }
  });
});
