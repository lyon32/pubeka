// Catalogue (LLD §4 « media », TR-MED-05, TR-MED-06) : lecture des lignes de `media_models` et de
// `model_quality_levels`, filtres par capacité et par usage, vue renvoyée par GET /media-models.
import { describe, expect, it } from 'vitest';
import {
  buildCatalog,
  capabilitiesForUseCase,
  listModelViews,
  type LevelRow,
  type ModelRow,
} from './catalog';
import { DEFAULT_MONTHLY_BUDGET_USD, type ProviderState } from './providers';
import type { ProviderCode } from './types';

const marketing: ModelRow = {
  id: 'higgsfield:marketing-studio',
  provider_code: 'higgsfield',
  capabilities: ['c1_text_to_image', 'c2_reference_to_image', 'c3_edit'],
  display_name: 'Marketing Studio',
  card: {
    fr: { for: 'Images de campagne', pros: ['16 références'], cons: ['Plus lent'] },
    en: { for: 'Campaign images', pros: ['16 references'], cons: ['Slower'] },
  },
  max_references: 16,
  status: 'active',
  recommended_for: ['product'],
  sort_order: 10,
};
const seedream: ModelRow = {
  id: 'fal:seedream-5.0-flash',
  provider_code: 'fal',
  capabilities: ['c1_text_to_image'],
  display_name: 'Seedream 5.0 Flash',
  card: { for: 'Images rapides', pros: ['Économique'], cons: [] },
  max_references: 0,
  status: 'active',
  recommended_for: [],
  sort_order: 20,
};
const wan: ModelRow = {
  id: 'fal:wan-3.0',
  provider_code: 'fal',
  capabilities: ['c5_image_to_video', 'c6_text_to_video'],
  display_name: 'Wan 3.0',
  card: {},
  max_references: 1,
  status: 'active',
  recommended_for: ['video'],
  sort_order: 30,
};
const testing: ModelRow = { ...seedream, id: 'fal:en-test', status: 'testing', sort_order: 1 };

const level = (model_id: string, over: Partial<LevelRow> = {}): LevelRow => ({
  model_id,
  level: 'standard',
  unit: 'image',
  cost_usd: 0.0222,
  min_margin: 0.75,
  min_credits: 1,
  credits: 1,
  durations_allowed: null,
  credits_by_duration: null,
  est_seconds: 40,
  ...over,
});

const levels: LevelRow[] = [
  level(marketing.id),
  level(marketing.id, { level: 'high', cost_usd: 0.44, credits: 3, est_seconds: 70 }),
  level(seedream.id),
  level(wan.id, {
    unit: 'second',
    cost_usd: 0.1,
    min_credits: 2,
    credits: 3,
    durations_allowed: [5, 10, 15, 30],
    credits_by_duration: { '5': 3, '10': 5, '15': 8, '30': 15 },
    est_seconds: 120,
  }),
];

const ok: ProviderState = {
  healthy: true,
  balanceLow: false,
  monthSpentUsd: 2,
  monthBudgetUsd: DEFAULT_MONTHLY_BUDGET_USD,
};
const providers = (over: Partial<Record<ProviderCode, Partial<ProviderState>>> = {}) => ({
  fal: { ...ok, ...over.fal },
  higgsfield: { ...ok, ...over.higgsfield },
  byteplus: { ...ok, ...over.byteplus },
});

const catalog = buildCatalog([testing, wan, seedream, marketing], levels);

describe('buildCatalog', () => {
  it("lit les modèles avec leurs niveaux, dans l'ordre standard puis haute qualité", () => {
    const m = catalog.get(marketing.id);
    expect(m?.providerCode).toBe('higgsfield');
    expect(m?.levels.map((l) => [l.level, l.credits])).toEqual([
      ['standard', 1],
      ['high', 3],
    ]);
    expect(m?.levels[1]?.costUsd).toBe(0.44);
  });
  it('convertit les nombres reçus en texte par la base (numeric)', () => {
    const c = buildCatalog([seedream], [level(seedream.id, { cost_usd: '0.027' })]);
    expect(c.get(seedream.id)?.levels[0]?.costUsd).toBe(0.027);
  });
  it('ignore les capacités et les fournisseurs inconnus, sans planter', () => {
    const c = buildCatalog(
      [
        { ...seedream, capabilities: ['c1_text_to_image', 'c99_inconnue'] },
        { ...wan, provider_code: 'autre' },
      ],
      levels,
    );
    expect(c.get(seedream.id)?.capabilities).toEqual(['c1_text_to_image']);
    expect(c.has(wan.id)).toBe(false);
  });
  it("un niveau dont l'unité est inconnue est ignoré", () => {
    const c = buildCatalog([seedream], [level(seedream.id, { unit: 'page' })]);
    expect(c.get(seedream.id)?.levels).toEqual([]);
  });
  it('lit les crédits par durée, et ignore les valeurs qui ne sont pas des entiers', () => {
    const w = buildCatalog([wan], levels).get(wan.id)?.levels[0];
    expect(w?.creditsByDuration).toEqual({ '5': 3, '10': 5, '15': 8, '30': 15 });
    const bad = buildCatalog(
      [wan],
      [level(wan.id, { credits_by_duration: { '5': 'x', '10': 5, '15': 1.5 } })],
    );
    expect(bad.get(wan.id)?.levels[0]?.creditsByDuration).toEqual({ '10': 5 });
  });
});

describe('capabilitiesForUseCase', () => {
  it("relie les usages de l'écran aux capacités", () => {
    expect(capabilitiesForUseCase('product')).toEqual(['c2_reference_to_image']);
    expect(capabilitiesForUseCase('text')).toEqual(['c1_text_to_image']);
    expect(capabilitiesForUseCase('edit')).toEqual(['c3_edit']);
    expect(capabilitiesForUseCase('video')).toEqual([
      'c5_image_to_video',
      'c6_text_to_video',
      'c7_reference_to_video',
    ]);
  });
});

describe('listModelViews (TR-MED-05, TR-MED-06)', () => {
  const list = (query: Parameters<typeof listModelViews>[0]['query'] = {}, p = providers()) =>
    listModelViews({ catalog, providerState: p, query, locale: 'fr' });

  it("un modèle en test n'est jamais visible (TR-MED-06)", () => {
    expect(list().map((m) => m.id)).not.toContain('fal:en-test');
  });
  it("trie par ordre d'affichage", () => {
    expect(list().map((m) => m.id)).toEqual([marketing.id, seedream.id, wan.id]);
  });
  it('filtre par capacité', () => {
    expect(list({ capability: 'c3_edit' }).map((m) => m.id)).toEqual([marketing.id]);
  });
  it('filtre par usage', () => {
    expect(list({ use_case: 'video' }).map((m) => m.id)).toEqual([wan.id]);
    expect(list({ use_case: 'text' }).map((m) => m.id)).toEqual([marketing.id, seedream.id]);
  });
  it("capacité et usage ensemble : les deux filtres s'appliquent", () => {
    expect(list({ capability: 'c1_text_to_image', use_case: 'product' })).toEqual([]);
  });
  it("« Recommandé » : le modèle dont l'usage correspond est présélectionné", () => {
    const product = list({ use_case: 'product' });
    expect(product.find((m) => m.id === marketing.id)?.recommended).toBe(true);
    expect(list({ use_case: 'text' }).find((m) => m.id === seedream.id)?.recommended).toBe(false);
  });
  it('sans usage, recommended signale un modèle recommandé quelque part', () => {
    const all = list();
    expect(all.find((m) => m.id === marketing.id)?.recommended).toBe(true);
    expect(all.find((m) => m.id === seedream.id)?.recommended).toBe(false);
  });
  it('renvoie les crédits des deux niveaux, calculés une fois côté serveur', () => {
    const m = list().find((x) => x.id === marketing.id);
    expect(m?.levels).toEqual([
      { level: 'standard', credits: 1, est_seconds: 40 },
      { level: 'high', credits: 3, est_seconds: 70 },
    ]);
  });
  it('vidéo : crédits par durée', () => {
    const m = list().find((x) => x.id === wan.id);
    expect(m?.levels[0]).toEqual({
      level: 'standard',
      credits: 3,
      credits_by_duration: { '5': 3, '10': 5, '15': 8, '30': 15 },
      est_seconds: 120,
    });
  });
  it("fiche dans la langue de l'utilisateur, avec repli sur le français puis sur la forme plate", () => {
    const fr = list().find((x) => x.id === marketing.id)?.card;
    expect(fr).toEqual({ for: 'Images de campagne', pros: ['16 références'], cons: ['Plus lent'] });
    const en = listModelViews({ catalog, providerState: providers(), query: {}, locale: 'en' });
    expect(en.find((x) => x.id === marketing.id)?.card?.for).toBe('Campaign images');
    expect(en.find((x) => x.id === seedream.id)?.card?.for).toBe('Images rapides');
    expect(en.find((x) => x.id === wan.id)?.card).toBeUndefined();
  });
  it('fournisseur en pause ou budget de 15 $ atteint : modèle listé mais indisponible', () => {
    const paused = list({}, providers({ higgsfield: { healthy: false } }));
    expect(paused.find((m) => m.id === marketing.id)?.status).toBe('unavailable');
    expect(paused.find((m) => m.id === seedream.id)?.status).toBe('active');
    const budget = list({}, providers({ fal: { monthSpentUsd: 15 } }));
    expect(budget.find((m) => m.id === seedream.id)?.status).toBe('unavailable');
    expect(budget.find((m) => m.id === marketing.id)?.status).toBe('active');
  });
  it("n'expose ni coût fournisseur ni marge", () => {
    const json = JSON.stringify(list());
    expect(json).not.toMatch(/cost_usd|costUsd|min_margin|endpoint|provider_params/);
  });
});
