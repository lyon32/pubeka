// Route GET /api/v1/media-models contre la pile Supabase locale (API_SPEC §15 : les 5 cas).
import {
  createTestUser,
  describeRoute,
  na,
  setMaintenance,
  testServiceClient,
  type TestUser,
} from '@pubeka/testing';
import { afterAll, beforeAll, expect } from 'vitest';
import { GET } from './route';

const APP = process.env.NEXT_PUBLIC_APP_URL ?? 'http://app.localhost:5173';
const svc = testServiceClient();
let awa: TestUser;

// Modèles propres à ce fichier (préfixe unique) : la table est partagée avec les autres tests.
const ACTIVE = 'fal:s20-test-active';
const TESTING = 'fal:s20-test-testing';
const IDS = [ACTIVE, TESTING];

beforeAll(async () => {
  awa = await createTestUser({ label: 'media-models' });
  await svc.from('media_models').delete().in('id', IDS);
  const models = await svc.from('media_models').insert([
    {
      id: ACTIVE,
      provider_code: 'fal',
      endpoint: 'fal-ai/s20-test',
      capabilities: ['c2_reference_to_image'],
      display_name: 'Modèle de test actif',
      card: { fr: { for: 'Pour tester', pros: ['Rapide'], cons: [] } },
      max_references: 4,
      status: 'active',
      recommended_for: ['product'],
      sort_order: 5,
    },
    {
      id: TESTING,
      provider_code: 'fal',
      endpoint: 'fal-ai/s20-test-wip',
      capabilities: ['c2_reference_to_image'],
      display_name: 'Modèle de test en test',
      card: {},
      max_references: 0,
      status: 'testing',
      recommended_for: [],
      sort_order: 6,
    },
  ]);
  expect(models.error).toBeNull();
  const levels = await svc.from('model_quality_levels').insert(
    IDS.map((model_id) => ({
      model_id,
      level: 'standard' as const,
      provider_params: {},
      unit: 'image',
      cost_usd: 0.04,
      min_margin: 0.75,
      min_credits: 1,
      credits: 1,
      est_seconds: 20,
    })),
  );
  expect(levels.error).toBeNull();
});

afterAll(async () => {
  await svc.from('media_models').delete().in('id', IDS);
  await setMaintenance(false);
});

function call(headers: Record<string, string>, search = ''): Request {
  return new Request(`${APP}/api/v1/media-models${search}`, {
    method: 'GET',
    headers: { 'x-forwarded-for': `10.${String(Math.floor(Math.random() * 250))}.1.1`, ...headers },
  });
}

interface View {
  id: string;
  status: string;
  recommended: boolean;
  levels: { level: string; credits: number }[];
}
async function models(res: Response): Promise<View[]> {
  return ((await res.json()) as { data: View[] }).data;
}

describeRoute('listMediaModels', {
  success: async () => {
    const res = await GET(call(awa.headers, '?use_case=product'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const mine = (await models(res)).find((m) => m.id === ACTIVE);
    expect(mine).toMatchObject({
      status: 'active',
      recommended: true,
      card: { for: 'Pour tester', pros: ['Rapide'] },
      levels: [{ level: 'standard', credits: 1, est_seconds: 20 }],
    });
  },
  unauthenticated: async () => {
    const res = await GET(call({}));
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toBe('application/problem+json');
    expect(await res.json()).toMatchObject({ code: 'unauthenticated', status: 401 });
  },
  otherWorkspace: na("/media-models ne dépend d'aucun espace : le catalogue est commun à tous"),
  forbiddenRole: na('/media-models est ouvert à tout utilisateur connecté, sans rôle'),
  invalidBody: async () => {
    // GET sans corps : le « corps invalide » est la requête invalide (valeur ou paramètre inconnus).
    for (const search of ['?capability=c99_inconnue', '?use_case=music', '?inconnu=1']) {
      const res = await GET(call(awa.headers, search));
      expect(res.status, search).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'validation_failed' });
    }
  },
  extra: {
    'TR-MED-06 : un modèle en test n’apparaît jamais': async () => {
      const ids = (await models(await GET(call(awa.headers)))).map((m) => m.id);
      expect(ids).toContain(ACTIVE);
      expect(ids).not.toContain(TESTING);
    },
    'filtre par capacité : une capacité sans modèle renvoie les seuls modèles qui la portent': async () => {
      const list = await models(await GET(call(awa.headers, '?capability=c4_extend')));
      expect(list.find((m) => m.id === ACTIVE)).toBeUndefined();
    },
    'la réponse n’expose ni coût fournisseur, ni marge, ni point d’accès': async () => {
      const text = await (await GET(call(awa.headers))).text();
      expect(text).not.toMatch(/cost_usd|min_margin|endpoint|provider_params/);
    },
    '503 maintenance (EC-ADM-02)': async () => {
      await setMaintenance(true);
      try {
        const res = await GET(call(awa.headers));
        expect(res.status).toBe(503);
      } finally {
        await setMaintenance(false);
      }
    },
  },
});
