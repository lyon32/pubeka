import { describe, expect, it } from 'vitest';
import { generationRequestSchema } from './generation-schemas';

const BASE = { capability: 'c1_text_to_image', model_id: 'fal:main', level: 'standard' };

describe('S22 demande de génération : textes du client', () => {
  it('accepte copy, visual_brief, edit_of_visual_id et instruction', () => {
    const parsed = generationRequestSchema.safeParse({
      ...BASE,
      copy: { headline: 'Tes baskets en 24 h', cta_label: 'Écris-nous' },
      visual_brief: 'Produit sur fond clair',
      edit_of_visual_id: '3d1f0c7e-0000-4000-8000-000000000001',
      instruction: 'fond plus sombre',
    });
    expect(parsed.success).toBe(true);
  });

  it('refuse un champ inconnu dans copy et un texte de plus de 120 caractères', () => {
    expect(generationRequestSchema.safeParse({ ...BASE, copy: { logo: 'x' } }).success).toBe(false);
    expect(
      generationRequestSchema.safeParse({ ...BASE, copy: { headline: 'a'.repeat(121) } }).success,
    ).toBe(false);
  });
});
