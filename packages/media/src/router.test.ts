// Aiguilleur (LLD §6.6, ARCHITECTURE §8.3, TR-MED-08) : le secours est proposé, jamais imposé.
import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MONTHLY_BUDGET_USD,
  isBudgetReached,
  isProviderAvailable,
  providerUnavailableReason,
  type ProviderState,
} from './providers';
import { chooseModel, shouldOfferFallback } from './router';
import {
  createCatalog,
  type Capability,
  type CatalogModel,
  type ProviderCode,
  type RoutingRule,
} from './types';

function model(
  id: string,
  providerCode: ProviderCode,
  over: Partial<CatalogModel> = {},
): CatalogModel {
  return {
    id,
    providerCode,
    capabilities: ['c2_reference_to_image'],
    displayName: id,
    status: 'active',
    recommendedFor: [],
    maxReferences: 10,
    sortOrder: 100,
    card: { fr: null, en: null },
    levels: [],
    ...over,
  };
}

const HIGGS = model('higgsfield:marketing-studio', 'higgsfield');
const FAL = model('fal:nano-banana-2', 'fal');
const BYTE = model('byteplus:seedream-5.0-flash', 'byteplus');

const healthy: ProviderState = {
  healthy: true,
  balanceLow: false,
  monthSpentUsd: 3,
  monthBudgetUsd: DEFAULT_MONTHLY_BUDGET_USD,
};
const states = (over: Partial<Record<ProviderCode, Partial<ProviderState>>> = {}) => ({
  fal: { ...healthy, ...over.fal },
  higgsfield: { ...healthy, ...over.higgsfield },
  byteplus: { ...healthy, ...over.byteplus },
});

const rule = (over: Partial<RoutingRule> = {}): RoutingRule => ({
  capability: 'c2_reference_to_image',
  primaryModelId: HIGGS.id,
  fallbackModelId: FAL.id,
  maxWaitSeconds: 60,
  active: true,
  ...over,
});

function choose(over: {
  requestedModelId?: string;
  catalog?: CatalogModel[];
  rule?: RoutingRule;
  providerState?: ReturnType<typeof states>;
  capability?: Capability;
}) {
  return chooseModel({
    capability: over.capability ?? 'c2_reference_to_image',
    requestedModelId: over.requestedModelId ?? HIGGS.id,
    catalog: createCatalog(over.catalog ?? [HIGGS, FAL, BYTE]),
    rule: over.rule ?? rule(),
    providerState: over.providerState ?? states(),
  });
}

function thrown(fn: () => unknown): AppError {
  try {
    fn();
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
  throw new Error('aucune erreur levée');
}

describe('état des fournisseurs (TR-MED-08)', () => {
  it('le budget par défaut est de 15 $ par mois', () => {
    expect(DEFAULT_MONTHLY_BUDGET_USD).toBe(15);
  });
  it('budget atteint à 15 $ pile, pas à 14,99 $', () => {
    expect(isBudgetReached({ monthSpentUsd: 14.99, monthBudgetUsd: 15 })).toBe(false);
    expect(isBudgetReached({ monthSpentUsd: 15, monthBudgetUsd: 15 })).toBe(true);
    expect(isBudgetReached({ monthSpentUsd: 15.01, monthBudgetUsd: 15 })).toBe(true);
  });
  it("raison d'indisponibilité : panne, solde bas, budget (dans cet ordre)", () => {
    expect(providerUnavailableReason(healthy)).toBeNull();
    expect(providerUnavailableReason({ ...healthy, healthy: false })).toBe('down');
    expect(providerUnavailableReason({ ...healthy, balanceLow: true })).toBe('balance_low');
    expect(providerUnavailableReason({ ...healthy, monthSpentUsd: 15 })).toBe('budget_reached');
    expect(
      providerUnavailableReason({
        healthy: false,
        balanceLow: true,
        monthSpentUsd: 20,
        monthBudgetUsd: 15,
      }),
    ).toBe('down');
    expect(isProviderAvailable(healthy)).toBe(true);
    expect(isProviderAvailable({ ...healthy, balanceLow: true })).toBe(false);
  });
});

describe('chooseModel (TR-MED-08)', () => {
  it('renvoie le modèle demandé, le secours de la règle et le délai maximal', () => {
    const d = choose({});
    expect(d.model.id).toBe(HIGGS.id);
    expect(d.fallback?.id).toBe(FAL.id);
    expect(d.maxWaitS).toBe(60);
  });

  it("ne choisit jamais le secours à la place de l'utilisateur, même si le principal est en panne", () => {
    const e = thrown(() => choose({ providerState: states({ higgsfield: { healthy: false } }) }));
    expect(e.code).toBe('provider_unavailable');
    expect(e.opts.meta).toMatchObject({
      requested_model_id: HIGGS.id,
      reason: 'down',
      fallback_model_id: FAL.id,
    });
  });

  it('respecte un modèle demandé différent du principal et propose le secours de la règle', () => {
    const d = choose({ requestedModelId: BYTE.id });
    expect(d.model.id).toBe(BYTE.id);
    expect(d.fallback?.id).toBe(FAL.id);
  });

  it('pas de secours dans la règle : fallback = null', () => {
    expect(choose({ rule: rule({ fallbackModelId: null }) }).fallback).toBeNull();
  });

  it('règle désactivée : aucun secours proposé, délai conservé', () => {
    const d = choose({ rule: rule({ active: false, maxWaitSeconds: 90 }) });
    expect(d.fallback).toBeNull();
    expect(d.maxWaitS).toBe(90);
  });

  it('le secours est le modèle demandé lui-même : pas de secours', () => {
    expect(choose({ requestedModelId: FAL.id }).fallback).toBeNull();
  });

  it("un modèle non testé n'est jamais un secours (statut en test)", () => {
    const untested = { ...FAL, status: 'testing' as const };
    expect(choose({ catalog: [HIGGS, untested, BYTE] }).fallback).toBeNull();
  });

  it("un secours désactivé ou absent du catalogue n'est pas proposé", () => {
    expect(choose({ catalog: [HIGGS, { ...FAL, status: 'disabled' }] }).fallback).toBeNull();
    expect(choose({ catalog: [HIGGS] }).fallback).toBeNull();
  });

  it("un secours qui ne sait pas faire la capacité n'est pas proposé", () => {
    const edit = { ...FAL, capabilities: ['c3_edit' as const] };
    expect(choose({ catalog: [HIGGS, edit] }).fallback).toBeNull();
  });

  it.each([
    ['en panne', { healthy: false }],
    ['au solde bas', { balanceLow: true }],
    ['au budget de 15 $ atteint', { monthSpentUsd: 15 }],
  ])("un secours dont le fournisseur est %s n'est pas proposé", (_label, patch) => {
    expect(choose({ providerState: states({ fal: patch }) }).fallback).toBeNull();
  });

  it('modèle demandé inconnu du catalogue : provider_unavailable avec le secours testé', () => {
    const e = thrown(() => choose({ requestedModelId: 'fal:inconnu' }));
    expect(e.code).toBe('provider_unavailable');
    expect(e.opts.meta).toMatchObject({ reason: 'not_active', fallback_model_id: FAL.id });
  });

  it('modèle en test : refusé, avec la proposition du secours testé', () => {
    const e = thrown(() => choose({ catalog: [{ ...HIGGS, status: 'testing' }, FAL] }));
    expect(e.code).toBe('provider_unavailable');
    expect(e.opts.meta).toMatchObject({ reason: 'not_active', fallback_model_id: FAL.id });
  });

  it('modèle qui ne fait pas la capacité demandée : refusé', () => {
    const e = thrown(() => choose({ capability: 'c3_edit' }));
    expect(e.code).toBe('provider_unavailable');
    expect(e.opts.meta).toMatchObject({ reason: 'capability_unsupported' });
  });

  it.each([
    ['solde bas', { balanceLow: true }, 'balance_low'],
    ['budget de 15 $ atteint', { monthSpentUsd: 15 }, 'budget_reached'],
  ])('fournisseur au %s : modèle refusé avec la raison', (_label, patch, reason) => {
    const e = thrown(() => choose({ providerState: states({ higgsfield: patch }) }));
    expect(e.code).toBe('provider_unavailable');
    expect(e.opts.meta).toMatchObject({ reason });
  });

  it('modèle refusé et aucun secours testé : fallback_model_id vaut null', () => {
    const e = thrown(() =>
      choose({
        rule: rule({ fallbackModelId: null }),
        providerState: states({ higgsfield: { healthy: false } }),
      }),
    );
    expect(e.code).toBe('provider_unavailable');
    expect(e.opts.meta?.fallback_model_id).toBeNull();
  });
});

describe('shouldOfferFallback (TR-MED-08 : attente > 60 s)', () => {
  const queuedAt = new Date('2026-10-10T09:00:00.000Z');
  const at = (ms: number) => new Date(queuedAt.getTime() + ms);
  const job = (over: { started_at?: Date | null; fallback_offered?: boolean } = {}) => ({
    queued_at: queuedAt,
    started_at: null,
    fallback_offered: false,
    ...over,
  });

  it('59 s et 60 s exactement : pas encore', () => {
    expect(shouldOfferFallback(job(), 60, at(59_000))).toBe(false);
    expect(shouldOfferFallback(job(), 60, at(60_000))).toBe(false);
  });
  it('60,001 s et 61 s : on propose', () => {
    expect(shouldOfferFallback(job(), 60, at(60_001))).toBe(true);
    expect(shouldOfferFallback(job(), 60, at(61_000))).toBe(true);
  });
  it('déjà proposé : pas une deuxième fois', () => {
    expect(shouldOfferFallback(job({ fallback_offered: true }), 60, at(120_000))).toBe(false);
  });
  it('déjà démarré chez le fournisseur : plus de bascule', () => {
    expect(shouldOfferFallback(job({ started_at: at(10_000) }), 60, at(120_000))).toBe(false);
  });
  it('respecte un délai de la règle différent de 60 s', () => {
    expect(shouldOfferFallback(job(), 30, at(31_000))).toBe(true);
    expect(shouldOfferFallback(job(), 300, at(120_000))).toBe(false);
  });
});
