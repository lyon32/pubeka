// GET /media-models (cas d'usage) : catalogue visible, crédits et état des fournisseurs.
import { describe, expect, it } from 'vitest';
import { FakeClient } from '../fake-client.test-helper';
import { listMediaModels } from './list-media-models';

const USER_ID = '11111111-1111-4111-8111-111111111111';

function ctx(db: FakeClient, svc: FakeClient, locale: 'fr' | 'en' = 'fr') {
  return {
    requestId: 'req_TEST',
    user: { id: USER_ID, email: 'awa@example.com', locale, timezone: 'Africa/Douala' },
    db: db.asDb(),
    svc: svc.asService(),
    now: () => new Date('2026-10-31T23:30:00Z'),
  };
}

const modelRows = [
  {
    id: 'higgsfield:marketing-studio',
    provider_code: 'higgsfield',
    capabilities: ['c2_reference_to_image'],
    display_name: 'Marketing Studio',
    card: {
      fr: { for: 'Images de campagne', pros: [], cons: [] },
      en: { for: 'Campaign images', pros: [], cons: [] },
    },
    max_references: 16,
    status: 'active',
    recommended_for: ['product'],
    sort_order: 10,
  },
  {
    id: 'fal:nano-banana-2',
    provider_code: 'fal',
    capabilities: ['c2_reference_to_image'],
    display_name: 'Nano Banana 2',
    card: {},
    max_references: 14,
    status: 'active',
    recommended_for: [],
    sort_order: 20,
  },
];
const levelRows = [
  {
    model_id: 'higgsfield:marketing-studio',
    level: 'standard',
    unit: 'image',
    credits: 1,
    durations_allowed: null,
    credits_by_duration: null,
    est_seconds: 40,
  },
  {
    model_id: 'higgsfield:marketing-studio',
    level: 'high',
    unit: 'image',
    credits: 3,
    durations_allowed: null,
    credits_by_duration: null,
    est_seconds: 70,
  },
  {
    model_id: 'fal:nano-banana-2',
    level: 'standard',
    unit: 'image',
    credits: 1,
    durations_allowed: null,
    credits_by_duration: null,
    est_seconds: null,
  },
];
// Lignes de `provider_budget_state` : budget, dépensé du mois, engagé (tentatives en cours), solde.
const stateRow = (code: string, over: Record<string, unknown> = {}) => ({
  provider_code: code,
  status: 'active',
  monthly_budget_usd: 15,
  spent_usd: 0,
  committed_usd: 0,
  balance_usd: null,
  balance_checked_at: null,
  ...over,
});
const providerRows = [
  stateRow('fal'),
  stateRow('higgsfield'),
  stateRow('byteplus', { status: 'paused' }),
];
const reply = (data: unknown) => ({ data, error: null });

describe('listMediaModels (TR-MED-05, TR-MED-06, TR-MED-08)', () => {
  it("renvoie les modèles actifs avec leurs crédits, dans la langue de l'utilisateur", async () => {
    const db = new FakeClient().reply(reply(modelRows), reply(levelRows));
    const svc = new FakeClient().reply(
      reply([stateRow('fal', { spent_usd: 4.5 }), providerRows[1], providerRows[2]]),
    );
    const { data } = await listMediaModels(ctx(db, svc, 'en'), { use_case: 'product' });
    expect(data.map((m) => m.id)).toEqual(['higgsfield:marketing-studio', 'fal:nano-banana-2']);
    expect(data[0]).toMatchObject({
      recommended: true,
      status: 'active',
      card: { for: 'Campaign images' },
      levels: [
        { level: 'standard', credits: 1, est_seconds: 40 },
        { level: 'high', credits: 3, est_seconds: 70 },
      ],
    });
    expect(data[1]?.recommended).toBe(false);
  });

  it('ne lit que les modèles actifs et les niveaux de ces modèles', async () => {
    const db = new FakeClient().reply(reply(modelRows), reply(levelRows));
    const svc = new FakeClient().reply(reply(providerRows));
    await listMediaModels(ctx(db, svc), {});
    const [models, levels] = db.calls;
    expect(models?.target).toBe('media_models');
    expect(models?.ops).toContainEqual(['eq', 'status', 'active']);
    expect(levels?.target).toBe('model_quality_levels');
    expect(levels?.ops).toContainEqual([
      'in',
      'model_id',
      ['higgsfield:marketing-studio', 'fal:nano-banana-2'],
    ]);
  });

  it("lit l'état des fournisseurs par la fonction de budget, avec l'heure du contexte", async () => {
    const db = new FakeClient().reply(reply(modelRows), reply(levelRows));
    const svc = new FakeClient().reply(reply(providerRows));
    await listMediaModels(ctx(db, svc), {});
    expect(svc.calls.map((c) => c.target)).toEqual(['rpc:provider_budget_state']);
    expect(svc.calls[0]?.ops).toContainEqual([
      'args',
      { p_now: expect.stringMatching(/^2026-10/) },
    ]);
  });

  it('TR-MED-08 le budget tient dépensé + engagé : 10 $ dépensés et 5 $ engagés = atteint', async () => {
    const db = new FakeClient().reply(reply(modelRows), reply(levelRows));
    const svc = new FakeClient().reply(
      reply([
        stateRow('fal', { spent_usd: 10, committed_usd: 5 }),
        providerRows[1],
        providerRows[2],
      ]),
    );
    const { data } = await listMediaModels(ctx(db, svc), {});
    expect(data.find((m) => m.id === 'fal:nano-banana-2')?.status).toBe('unavailable');
  });

  it('TR-MED-08 solde bas récent : indisponible ; solde périmé ou absent : disponible', async () => {
    const recent = '2026-10-31T22:00:00Z';
    const stale = '2026-10-30T08:00:00Z';
    const low = async (over: Record<string, unknown>) => {
      const db = new FakeClient().reply(reply(modelRows), reply(levelRows));
      const svc = new FakeClient().reply(
        reply([stateRow('fal', over), providerRows[1], providerRows[2]]),
      );
      const { data } = await listMediaModels(ctx(db, svc), {});
      return data.find((m) => m.id === 'fal:nano-banana-2')?.status;
    };
    expect(await low({ balance_usd: 1, balance_checked_at: recent })).toBe('unavailable');
    expect(await low({ balance_usd: 1, balance_checked_at: stale })).toBe('active');
    expect(await low({ balance_usd: null, balance_checked_at: null })).toBe('active');
  });

  it('budget de 15 $ atteint : les modèles du fournisseur passent en indisponible (TR-MED-08)', async () => {
    const db = new FakeClient().reply(reply(modelRows), reply(levelRows));
    const svc = new FakeClient().reply(
      reply([stateRow('fal', { spent_usd: 15 }), providerRows[1], providerRows[2]]),
    );
    const { data } = await listMediaModels(ctx(db, svc), {});
    expect(data.find((m) => m.id === 'fal:nano-banana-2')?.status).toBe('unavailable');
    expect(data.find((m) => m.id === 'higgsfield:marketing-studio')?.status).toBe('active');
  });

  it('fournisseur en pause : indisponible ; fournisseur sans ligne de dépense : disponible', async () => {
    const db = new FakeClient().reply(reply(modelRows), reply(levelRows));
    const svc = new FakeClient().reply(
      reply([stateRow('fal', { status: 'paused' }), providerRows[1]]),
    );
    const { data } = await listMediaModels(ctx(db, svc), {});
    expect(data.find((m) => m.id === 'fal:nano-banana-2')?.status).toBe('unavailable');
    expect(data.find((m) => m.id === 'higgsfield:marketing-studio')?.status).toBe('active');
  });

  it('un fournisseur absent de media_providers est traité comme indisponible', async () => {
    const db = new FakeClient().reply(reply(modelRows), reply(levelRows));
    const svc = new FakeClient().reply(reply([providerRows[1]]), reply([]));
    const { data } = await listMediaModels(ctx(db, svc), {});
    expect(data.find((m) => m.id === 'fal:nano-banana-2')?.status).toBe('unavailable');
  });

  it('catalogue vide : liste vide, sans autre requête', async () => {
    const db = new FakeClient().reply(reply([]));
    const svc = new FakeClient();
    expect(await listMediaModels(ctx(db, svc), {})).toEqual({ data: [] });
    expect(db.calls).toHaveLength(1);
    expect(svc.calls).toHaveLength(0);
  });

  it('ne demande au client utilisateur que les colonnes publiques des niveaux', async () => {
    const db = new FakeClient().reply(reply(modelRows), reply(levelRows));
    const svc = new FakeClient().reply(reply(providerRows));
    await listMediaModels(ctx(db, svc), {});
    const select = db.calls[1]?.ops.find(([op]) => op === 'select');
    expect(String(select?.[1])).not.toMatch(/cost_usd|min_margin|min_credits/);
  });

  it('une erreur de la base devient internal_error', async () => {
    const db = new FakeClient().reply({ data: null, error: { message: 'boom' } });
    await expect(listMediaModels(ctx(db, new FakeClient()), {})).rejects.toMatchObject({
      code: 'internal_error',
    });
  });
});
