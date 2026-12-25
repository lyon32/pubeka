import { DESIGNER_LAYOUT_IDS } from '@pubeka/agents';
import { LAYOUT_IDS } from '@pubeka/media';
import { describe, expect, it } from 'vitest';
import { readVisualSpec, type VisualSpecV1 } from './visual-spec';

const V1: VisualSpecV1 = {
  version: 1,
  source: 'designer',
  concept: 'Produit sur fond clair',
  layout_id: 'hero_bottom_band',
  layout_library: 1,
  format: '4:5',
  scene: {
    scene_prompt: 'warm light',
    negative_prompt: 'text, letters, watermark, logo',
    palette: ['#1B4D3E'],
    model_id: 'fal:main',
    level: 'standard',
  },
  product: { cutout_path: null, placement: null },
  brand: { primary_hex: '#1B4D3E', accent_hex: null },
  self_check: { readability_1s: true },
  flags: [],
  overflow: [],
  rev: 0,
};

describe('visual-spec', () => {
  it('S22 lit un spec v0 de S21 sans le modifier', () => {
    const v0 = {
      version: 0,
      source: 'generation',
      capability: 'c1_text_to_image',
      model_id: 'fal:main',
      level: 'standard',
      answers: [{ question_id: 'q1', answer: 'x' }],
    };
    const copy = structuredClone(v0);
    expect(readVisualSpec(v0)).toEqual({ version: 0 });
    expect(v0).toEqual(copy);
  });

  it('lit un spec v1 et refuse une forme inconnue (internal_error)', () => {
    expect(readVisualSpec(V1)).toMatchObject({ version: 1, layout_id: 'hero_bottom_band', rev: 0 });
    expect(() => readVisualSpec({ version: 2 })).toThrow(/internal_error|spec/i);
    expect(() => readVisualSpec({ ...V1, layout_id: 'inconnue' })).toThrow();
    expect(() => readVisualSpec(null)).toThrow();
  });

  it('S22 les listes de mises en page de agents et media sont égales', () => {
    expect([...DESIGNER_LAYOUT_IDS]).toEqual([...LAYOUT_IDS]);
  });
});
