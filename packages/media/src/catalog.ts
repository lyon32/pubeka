// Catalogue de modèles (LLD §4 « media », ARCHITECTURE §8.1 et §8.3, TR-MED-05, TR-MED-06).
// Lit les lignes de `media_models` et de `model_quality_levels` (déjà filtrées par la RLS pour un
// utilisateur : seuls les modèles `active` sont lisibles) et fabrique la vue de GET /media-models.
// Ce module ne touche ni la base ni le réseau : les lignes lui sont données.
import {
  CAPABILITIES,
  createCatalog,
  isCapability,
  isProviderCode,
  QUALITY_LEVELS,
  type Capability,
  type Catalog,
  type CatalogLevel,
  type CardLocale,
  type CatalogModel,
  type ModelCard,
  type ModelStatus,
  type ProviderCode,
  type QualityLevel,
} from './types';
import { isProviderAvailable, type ProviderState } from './providers';

/** Ligne de `media_models` (colonnes lisibles par un utilisateur connecté). */
export interface ModelRow {
  id: string;
  provider_code: string;
  capabilities: readonly string[];
  display_name: string;
  card: unknown;
  max_references: number;
  status: string;
  recommended_for: readonly string[];
  sort_order: number;
}

/** Ligne de `model_quality_levels`. `numeric` peut arriver en texte selon le pilote. */
export interface LevelRow {
  model_id: string;
  level: string;
  unit: string;
  cost_usd: number | string;
  min_margin: number | string;
  min_credits: number;
  credits: number;
  durations_allowed: readonly number[] | null;
  credits_by_duration: unknown;
  est_seconds: number | null;
}

/** Usages proposés à l'écran « Que veux-tu créer ? » (GET /media-models?use_case=). */
export const USE_CASES = ['product', 'text', 'edit', 'video'] as const;
export type UseCase = (typeof USE_CASES)[number];

const USE_CASE_CAPABILITIES: Record<UseCase, readonly Capability[]> = {
  product: ['c2_reference_to_image'],
  text: ['c1_text_to_image'],
  edit: ['c3_edit'],
  video: ['c5_image_to_video', 'c6_text_to_video', 'c7_reference_to_video'],
};

export function capabilitiesForUseCase(useCase: UseCase): readonly Capability[] {
  return USE_CASE_CAPABILITIES[useCase];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLevel(value: string): value is QualityLevel {
  return (QUALITY_LEVELS as readonly string[]).includes(value);
}

function toStatus(value: string): ModelStatus {
  return value === 'active' || value === 'disabled' ? value : 'testing';
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function parseCard(value: unknown): ModelCard | null {
  if (!isRecord(value)) return null;
  const forText = typeof value.for === 'string' ? value.for : null;
  const pros = strings(value.pros);
  const cons = strings(value.cons);
  if (forText === null && pros.length === 0 && cons.length === 0) return null;
  return { for: forText, pros, cons };
}

function parseCreditsByDuration(value: unknown): Record<string, number> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, number> = {};
  for (const [duration, credits] of Object.entries(value)) {
    if (typeof credits === 'number' && Number.isInteger(credits) && credits >= 1) {
      out[duration] = credits;
    }
  }
  return out;
}

function toLevel(row: LevelRow): CatalogLevel | null {
  if (!isLevel(row.level)) return null;
  if (row.unit !== 'image' && row.unit !== 'second') return null;
  return {
    level: row.level,
    unit: row.unit,
    costUsd: Number(row.cost_usd),
    minMargin: Number(row.min_margin),
    minCredits: row.min_credits,
    credits: row.credits,
    creditsByDuration: parseCreditsByDuration(row.credits_by_duration),
    estSeconds: row.est_seconds,
  };
}

/**
 * La colonne `card` porte une fiche par langue (`{ fr: {…}, en: {…} }`, catalogue-modeles §5)
 * ou une fiche unique `{ for, pros, cons }`. Chaque langue prend sa fiche, puis le français,
 * puis la fiche unique.
 */
function cardsFrom(raw: unknown): Record<CardLocale, ModelCard | null> {
  if (!isRecord(raw)) return { fr: null, en: null };
  const flat = parseCard(raw);
  const fr = parseCard(raw.fr) ?? flat;
  return { fr, en: parseCard(raw.en) ?? fr };
}

/**
 * Fabrique le catalogue. Une ligne qu'on ne comprend pas (fournisseur ou unité inconnus) est
 * ignorée plutôt que de faire échouer tout l'écran ; une capacité inconnue est retirée du modèle.
 */
export function buildCatalog(models: readonly ModelRow[], levels: readonly LevelRow[]): Catalog {
  const byModel = new Map<string, CatalogLevel[]>();
  for (const row of levels) {
    const level = toLevel(row);
    if (level === null) continue;
    byModel.set(row.model_id, [...(byModel.get(row.model_id) ?? []), level]);
  }
  const built: CatalogModel[] = [];
  for (const row of models) {
    if (!isProviderCode(row.provider_code)) continue;
    built.push({
      id: row.id,
      providerCode: row.provider_code,
      capabilities: row.capabilities.filter(isCapability),
      displayName: row.display_name,
      status: toStatus(row.status),
      recommendedFor: row.recommended_for,
      maxReferences: row.max_references,
      sortOrder: row.sort_order,
      card: cardsFrom(row.card),
      levels: (byModel.get(row.id) ?? []).sort(
        (a, b) => QUALITY_LEVELS.indexOf(a.level) - QUALITY_LEVELS.indexOf(b.level),
      ),
    });
  }
  return createCatalog(built);
}

export interface MediaModelView {
  id: string;
  display_name: string;
  provider: ProviderCode;
  capabilities: Capability[];
  recommended: boolean;
  card?: { for?: string; pros: string[]; cons: string[] };
  max_references: number;
  status: 'active' | 'unavailable';
  levels: {
    level: QualityLevel;
    credits: number;
    credits_by_duration?: Record<string, number>;
    est_seconds?: number;
  }[];
}

/**
 * Modèles visibles : seulement `active` (TR-MED-06), filtrés par capacité et par usage, triés par
 * `sort_order`. Un fournisseur en panne, à solde bas ou à 15 $ de budget rend ses modèles
 * `unavailable` (ils restent listés, grisés). Jamais de coût fournisseur ni de marge dans la vue.
 */
export function listModelViews(args: {
  catalog: Catalog;
  providerState: Record<ProviderCode, ProviderState>;
  query: { capability?: Capability | undefined; use_case?: UseCase | undefined };
  locale: CardLocale;
}): MediaModelView[] {
  const { catalog, providerState, query, locale } = args;
  // Capacités demandées : celles de l'usage, réduites à la capacité si les deux sont donnés.
  const wanted = [
    ...(query.use_case === undefined ? CAPABILITIES : capabilitiesForUseCase(query.use_case)),
  ].filter((cap) => query.capability === undefined || cap === query.capability);
  return [...catalog.values()]
    .filter((m) => m.status === 'active')
    .filter((m) => m.capabilities.some((cap) => wanted.includes(cap)))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
    .map((m) => toView(m, query.use_case, providerState, locale));
}

function toView(
  m: CatalogModel,
  useCase: UseCase | undefined,
  providerState: Record<ProviderCode, ProviderState>,
  locale: CardLocale,
): MediaModelView {
  const card = m.card[locale];
  return {
    id: m.id,
    display_name: m.displayName,
    provider: m.providerCode,
    capabilities: [...m.capabilities],
    recommended:
      useCase === undefined ? m.recommendedFor.length > 0 : m.recommendedFor.includes(useCase),
    ...(card === null
      ? {}
      : {
          card: {
            ...(card.for === null ? {} : { for: card.for }),
            pros: [...card.pros],
            cons: [...card.cons],
          },
        }),
    max_references: m.maxReferences,
    status: isProviderAvailable(providerState[m.providerCode]) ? 'active' : 'unavailable',
    levels: m.levels.map((l) => ({
      level: l.level,
      credits: l.credits,
      ...(l.creditsByDuration === null ? {} : { credits_by_duration: { ...l.creditsByDuration } }),
      ...(l.estSeconds === null ? {} : { est_seconds: l.estSeconds }),
    })),
  };
}
