import { describe, expect, it } from 'vitest';
import { parseProviderParams } from './generation-config';

describe('provider_params : schéma strict (modèle indisponible si invalide)', () => {
  it('accepte la forme documentée et applique les défauts', () => {
    expect(parseProviderParams({ promptField: 'prompt', body: { aspect_ratio: '4:5' } })).toEqual({
      promptField: 'prompt',
      imagesPerRequest: 1,
      body: { aspect_ratio: '4:5' },
    });
  });

  it('refuse un champ inconnu, un nom en double, un champ aussi dans body, plusieurs images sans champ de nombre', () => {
    expect(parseProviderParams({ promptField: 'p', surprise: 1 })).toBeNull();
    expect(parseProviderParams({ promptField: 'p', referenceField: 'p' })).toBeNull();
    expect(parseProviderParams({ promptField: 'prompt', body: { prompt: 'x' } })).toBeNull();
    expect(parseProviderParams({ promptField: 'p', imagesPerRequest: 2 })).toBeNull();
    expect(
      parseProviderParams({ promptField: 'p', imagesPerRequest: 2, imageCountField: 'n' }),
    ).not.toBeNull();
    expect(parseProviderParams({})).toBeNull();
    expect(parseProviderParams(null)).toBeNull();
    expect(parseProviderParams({ promptField: 'p', imagesPerRequest: 9 })).toBeNull();
  });
});
