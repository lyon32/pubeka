// Modification d'une publicité déjà lancée (S18b), contre une fausse Graph API : aucun appel réel.
import { describe, expect, it } from 'vitest';
import { CONTRACT_SPEC } from '../contract/platform-connector.contract';
import type { PublishPatch } from '../types';
import { MetaGraphError, toAppError } from './errors';
import {
  failure,
  FakeGraph,
  file,
  GraphReply,
  type GraphHandler,
  type RecordedCall,
} from './fake-graph.test-helper';
import { modifyCampaign } from './modify-campaign';

const REFS = {
  campaignId: 'C1',
  adsetId: 'A1',
  adId: 'AD1',
  creativeId: 'CR1',
  adAccountId: 'act_1',
};
const upload = { allowedMediaHosts: ['cdn.test'] };
const PANNE = new GraphReply(503, { error: { code: 2, message: 'panne' } });
const CREATIVE = { id: 'CR1', object_story_spec: { link_data: { image_hash: 'HASH-ACTUEL' } } };

function jouer(patch: PublishPatch, custom: GraphHandler = () => undefined) {
  const graph = new FakeGraph((call: RecordedCall) => {
    const special = custom(call);
    if (special) return special;
    if (call.path.startsWith('https://')) return file('image/jpeg');
    if (call.path.endsWith('adimages')) return { images: { x: { hash: 'HASH-NEUF' } } };
    if (call.method === 'POST' && call.path.endsWith('adcreatives')) return { id: 'CR2' };
    if (call.method === 'GET' && call.path === 'AD1') return { creative: CREATIVE };
    return { success: true, timezone_name: 'Africa/Douala' };
  });
  return { graph, result: modifyCampaign({ graph: graph.client(), upload }, 'jeton', REFS, patch) };
}
const ecritures = (graph: FakeGraph) =>
  graph.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`);
const textes = (message: string, keepImage = true): PublishPatch => ({
  creative: {
    spec: {
      ...CONTRACT_SPEC,
      creative: {
        ...CONTRACT_SPEC.creative,
        mediaType: 'image',
        mediaUrl: 'https://cdn.test/photo.jpg',
        message,
      },
    },
    keepImage,
  },
});
const ZONE = {
  ageMin: 18,
  ageMax: 65,
  locations: [
    { key: '42', name: 'Abidjan', type: 'city' as const, countryCode: 'CI', radiusKm: 20 },
  ],
};

describe('modifyCampaign (S18b)', () => {
  it('textes : nouvelle création avec l’image actuelle, rattachée à la MÊME publicité', async () => {
    const { graph, result } = jouer(textes('Texte corrigé'));
    await expect(result).resolves.toEqual({ creativeId: 'CR2' });
    expect(ecritures(graph)).toEqual(['POST act_100000000001/adcreatives', 'POST AD1']);
    const body = JSON.stringify(graph.find('POST', 'adcreatives')[0]?.body);
    expect(body).toContain('Texte corrigé');
    expect(body).toContain('HASH-ACTUEL');
    expect(graph.find('POST', 'AD1')[0]?.body).toEqual({ creative: { creative_id: 'CR2' } });
  });

  it('image : la nouvelle photo est envoyée, l’ancienne n’est pas relue', async () => {
    const { graph, result } = jouer(textes('Même texte', false));
    await expect(result).resolves.toEqual({ creativeId: 'CR2' });
    expect(JSON.stringify(graph.find('POST', 'adcreatives')[0]?.body)).toContain('HASH-NEUF');
    expect(graph.find('GET', 'AD1')).toHaveLength(0);
  });

  it('image actuelle introuvable : refus net, rien n’est écrit', async () => {
    const { graph, result } = jouer(textes('X'), (c) =>
      c.path === 'AD1' ? { creative: { id: 'CR1' } } : undefined,
    );
    await expect(result).rejects.toThrow(/introuvable/);
    expect(ecritures(graph)).toEqual([]);
  });

  it('zone et date de fin : un seul appel sur l’ensemble de publicités', async () => {
    const { graph, result } = jouer({ targeting: ZONE, endDate: '2026-12-31' });
    await expect(result).resolves.toEqual({ creativeId: null });
    expect(ecritures(graph)).toEqual(['POST A1']);
    expect(graph.find('POST', 'A1')[0]?.body).toMatchObject({
      end_time: '2026-12-31T23:59:59+0100',
      targeting: { geo_locations: { cities: [{ key: '42', radius: 20 }] } },
    });
  });

  it('EC-META-05 : réponse perdue mais modification visible chez Meta → acquise, un seul envoi', async () => {
    const { graph, result } = jouer({ name: 'Neuf', targeting: ZONE }, (c) => {
      if (c.method === 'POST' && c.path === 'A1') return PANNE;
      if (c.method === 'GET' && c.path === 'C1') return { name: 'Neuf' };
      if (c.method === 'GET' && c.path === 'A1')
        return {
          targeting: {
            age_min: 18,
            age_max: 65,
            geo_locations: { cities: [{ key: 42, radius: 20, name: 'Abidjan', country: 'CI' }] },
          },
        };
      return undefined;
    });
    await expect(result).resolves.toEqual({ creativeId: null });
    expect(ecritures(graph)).toEqual(['POST C1', 'POST A1']);
  });

  it.each([
    ['Meta montre l’ancienne valeur', { daily_budget: '500' }],
    ['Meta reste illisible', undefined],
  ])('EC-META-05 : réponse perdue, %s → l’erreur remonte, aucun renvoi', async (_nom, lu) => {
    const { graph, result } = jouer({ dailyBudgetUsdCents: 900, account: { code: 'USD' } }, (c) => {
      if (c.path !== 'A1') return undefined;
      return c.method === 'GET' && lu !== undefined ? lu : PANNE;
    });
    await expect(result).rejects.toBeInstanceOf(MetaGraphError);
    expect(ecritures(graph)).toEqual(['POST A1']);
  });

  it('EC-META-05 : rattachement incertain → on lit la création de la publicité', async () => {
    const { graph, result } = jouer(textes('Y'), (c) => {
      if (c.path !== 'AD1') return undefined;
      if (c.method === 'POST') return PANNE;
      return graph.find('POST', 'AD1').length > 0 ? { creative: { id: 'CR2' } } : undefined;
    });
    await expect(result).resolves.toEqual({ creativeId: 'CR2' });
    expect(graph.find('POST', 'AD1')).toHaveLength(1);
  });

  it('refus net du rattachement : la création inutilisée est retirée', async () => {
    const { graph, result } = jouer(textes('Z'), (c) =>
      c.method === 'POST' && c.path === 'AD1' ? failure({ code: 100, message: 'non' }) : undefined,
    );
    await expect(result).rejects.toBeInstanceOf(MetaGraphError);
    expect(ecritures(graph).at(-1)).toBe('DELETE CR2');
  });

  it('trop de changements de budget (1487632) : message clair, aucun renvoi', async () => {
    const { graph, result } = jouer({ dailyBudgetUsdCents: 900, account: { code: 'USD' } }, (c) =>
      c.method === 'POST'
        ? failure({ code: 613, error_subcode: 1487632, message: 'limite' })
        : undefined,
    );
    const error = await result.catch((e: unknown) => e);
    expect(toAppError(error).opts.meta).toMatchObject({ title: 'Budget changé trop souvent' });
    expect(ecritures(graph)).toEqual(['POST A1']);
  });
});
