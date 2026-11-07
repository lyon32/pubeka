// Types du catalogue de médias (LLD §6.4 et §6.6, DATA_MODEL : media_models, model_quality_levels,
// routing_rules). Les capacités et les fournisseurs reprennent l'énumération d'openapi.yaml.

export const CAPABILITIES = [
  'c1_text_to_image',
  'c2_reference_to_image',
  'c3_edit',
  'c4_extend',
  'cutout',
  'c5_image_to_video',
  'c6_text_to_video',
  'c7_reference_to_video',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const PROVIDER_CODES = ['fal', 'higgsfield', 'byteplus'] as const;
export type ProviderCode = (typeof PROVIDER_CODES)[number];

export const QUALITY_LEVELS = ['standard', 'high'] as const;
export type QualityLevel = (typeof QUALITY_LEVELS)[number];

/** `testing` : en test, invisible. `active` : a réussi nos tests. `disabled` : retiré. */
export type ModelStatus = 'testing' | 'active' | 'disabled';

export function isCapability(value: string): value is Capability {
  return (CAPABILITIES as readonly string[]).includes(value);
}

export function isProviderCode(value: string): value is ProviderCode {
  return (PROVIDER_CODES as readonly string[]).includes(value);
}

/**
 * Niveau de qualité tel qu'un utilisateur le voit. Le coût fournisseur, la marge et le minimum
 * de crédits ne sont lisibles que par le client service (RLS, colonnes réservées) : ils ne
 * sont pas dans le catalogue.
 */
export interface CatalogLevel {
  level: QualityLevel;
  unit: 'image' | 'second';
  /** Crédits calculés et enregistrés (par image, ou pour la durée minimale en vidéo). */
  credits: number;
  creditsByDuration: Readonly<Record<string, number>> | null;
  durationsAllowed: readonly number[] | null;
  estSeconds: number | null;
}

export interface ModelCard {
  for: string | null;
  pros: readonly string[];
  cons: readonly string[];
}

export type CardLocale = 'fr' | 'en';

export interface CatalogModel {
  id: string;
  providerCode: ProviderCode;
  capabilities: readonly Capability[];
  displayName: string;
  status: ModelStatus;
  /** Usages pour lesquels ce modèle est présélectionné (« Recommandé »). */
  recommendedFor: readonly string[];
  maxReferences: number;
  sortOrder: number;
  /** Fiche utilisateur par langue (`null` : pas de fiche rédigée). */
  card: Readonly<Record<CardLocale, ModelCard | null>>;
  levels: readonly CatalogLevel[];
}

export type Catalog = ReadonlyMap<string, CatalogModel>;

export function createCatalog(models: readonly CatalogModel[]): Catalog {
  return new Map(models.map((m) => [m.id, m]));
}

export interface RoutingRule {
  capability: Capability;
  primaryModelId: string;
  fallbackModelId: string | null;
  maxWaitSeconds: number;
  active: boolean;
}

export interface RouteDecision {
  /** Modèle qui sera appelé : toujours celui que l'utilisateur a demandé. */
  model: CatalogModel;
  /** Secours testé et disponible, proposé si l'attente dépasse `maxWaitS` ; jamais appliqué seul. */
  fallback: CatalogModel | null;
  maxWaitS: number;
}
