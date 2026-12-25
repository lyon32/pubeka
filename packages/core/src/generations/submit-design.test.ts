import { describe, expect, it } from 'vitest';
import { create, submitAll } from './generation-flow.test-helper';
import { setup, standardModel, WS } from './memory-generation.test-helper';
import { parseProviderParams } from './generation-config';

const PHOTO = `${WS}/photos/produit.png`;

describe('submitAttempt avec un design (S22)', () => {
  it('TR-MED-02 la photo du produit n’est jamais envoyée au modèle de scène', async () => {
    const s = setup();
    const created = await create(s, {
      product_image_path: PHOTO,
      reference_paths: [`${WS}/ref/ambiance.png`],
    });
    await submitAll(s, created);
    const sent = s.fal.received();
    expect(sent).toHaveLength(3);
    for (const request of sent) {
      const urls = JSON.stringify(request.input);
      expect(urls).not.toContain('photos/produit.png');
      expect(urls).toContain('ref/ambiance.png');
    }
  });

  it('le prompt de la scène reçoit la zone vide de la mise en page, et le prompt négatif si le modèle a un champ', async () => {
    const s = setup();
    s.db.models.set(
      'fal:main',
      standardModel({
        id: 'fal:main',
        providerCode: 'fal',
        level: {
          unit: 'image',
          costUsd: 0.05,
          credits: 4,
          creditsByDuration: null,
          durationsAllowed: null,
          providerParams: { promptField: 'prompt', negativePromptField: 'negative_prompt' },
          estSeconds: 40,
        },
      }),
    );
    const created = await create(s, { format: '9:16' });
    await submitAll(s, created);
    const input = s.fal.received()[0]?.input;
    expect(input?.prompt).toMatch(
      /^Soft daylight on a wooden table\. Leave empty space at the bottom \d+% of the frame, for text\.$/,
    );
    expect(input?.negative_prompt).toBe('text, letters, watermark, logo');
  });

  it('negativePromptField ne peut pas porter le même nom qu’un autre champ', () => {
    expect(
      parseProviderParams({ promptField: 'prompt', negativePromptField: 'prompt' }),
    ).toBeNull();
  });
});
