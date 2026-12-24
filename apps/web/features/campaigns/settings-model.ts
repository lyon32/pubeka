// Règles pures de l'onglet « Réglages » modifiable (S18b) : aucun React, aucun réseau. Mêmes limites que le serveur, qui revalide
// tout et exige lui-même les deux confirmations (dépense, nouvel examen).
import { ApiError } from '../../lib/api';
import type { Campaign } from '../campaign-wizard/proposal-api';
import {
  codePointLength,
  LIMITS,
  MAX_BUDGET_CENTS,
  MIN_BUDGET_CENTS,
  parseUsdInput,
  usdInputFromCents,
} from '../campaign-wizard/proposal-model';

export const MODIFIABLE_STATUSES: readonly string[] = ['in_review', 'active', 'paused', 'rejected'];

export interface SettingsForm {
  name: string;
  budget: string;
  endDate: string;
  cities: { name: string; radius: string }[];
  primaryText: string;
  headline: string;
  description: string;
  /** Photo choisie ; `null` : l'image actuelle est gardée. */
  photo: string | null;
}

export interface SettingsUpdateBody {
  version: number;
  name?: string;
  daily_budget_usd_cents?: number;
  end_date?: string;
  geo?: { countries: string[]; cities: { name: string; radius_km: number }[] };
  copy?: { primary_text?: string; headline?: string; description?: string };
  visual_source_id?: string;
  confirm_spend?: boolean;
  confirm_review?: boolean;
}

export function settingsFormOf(campaign: Campaign): SettingsForm {
  return {
    name: campaign.name,
    budget: usdInputFromCents(campaign.daily_budget_usd_cents ?? MIN_BUDGET_CENTS),
    endDate: campaign.end_date ?? '',
    cities: (campaign.geo.cities ?? []).map((c) => ({ name: c.name, radius: String(c.radius_km) })),
    primaryText: campaign.copy.primary_text ?? '',
    headline: campaign.copy.headline ?? '',
    description: campaign.copy.description ?? '',
    photo: null,
  };
}

/** Les réglages affichés n'ont pas bougé : la version la plus récente peut remplacer celle lue à l'ouverture. */
export function sameSettings(a: Campaign, b: Campaign): boolean {
  const pick = (c: Campaign): string => JSON.stringify([settingsFormOf(c), c.geo.countries ?? []]);
  return pick(a) === pick(b);
}

/** Messages propres à cet onglet (`campaigns.settings.errors`). */
export const OWN_ERRORS = ['name_required', 'name_too_long', 'end_past', 'zone_required'] as const;
/** Messages repris du formulaire de l'assistant (`campaign.wizard.proposal.errors`). */
export const SHARED_ERRORS = [
  'budget_invalid',
  'budget_too_low',
  'budget_too_high',
  'end_invalid',
  'end_before_start',
  'span_too_long',
  'primary_required',
  'primary_too_long',
  'headline_required',
  'headline_too_long',
  'description_too_long',
  'html',
  'city_name',
  'city_radius',
] as const;
type SharedErrorKey = (typeof SHARED_ERRORS)[number];
export type SettingsErrorKey = (typeof OWN_ERRORS)[number] | SharedErrorKey;

const HTML = /<\s*[a-zA-Z/!]/;
const DAY_MS = 86_400_000;

export function validateSettings(
  form: SettingsForm,
  campaign: Campaign,
  today: string,
): Partial<Record<string, SettingsErrorKey>> {
  const errors: Partial<Record<string, SettingsErrorKey>> = {};
  const name = form.name.trim();
  if (name === '') errors.name = 'name_required';
  else if (name.length > 200) errors.name = 'name_too_long';

  const cents = parseUsdInput(form.budget);
  if (cents === null) errors.budget = 'budget_invalid';
  else if (cents < MIN_BUDGET_CENTS) errors.budget = 'budget_too_low';
  else if (cents > MAX_BUDGET_CENTS) errors.budget = 'budget_too_high';

  // Une fin inchangée n'est pas revérifiée : elle n'est pas envoyée.
  if (form.endDate !== (campaign.end_date ?? '')) {
    const end = Date.parse(`${form.endDate}T00:00:00Z`);
    const start = Date.parse(`${campaign.start_date ?? ''}T00:00:00Z`);
    if (Number.isNaN(end)) errors.endDate = 'end_invalid';
    else if (form.endDate < today) errors.endDate = 'end_past';
    else if (end <= start) errors.endDate = 'end_before_start';
    else if ((end - start) / DAY_MS + 1 > 365) errors.endDate = 'span_too_long';
  }

  const text = (
    field: 'primaryText' | 'headline' | 'description',
    required: SharedErrorKey | null,
    tooLong: SharedErrorKey,
  ): void => {
    const value = form[field];
    if (required !== null && value.trim() === '') errors[field] = required;
    else if (codePointLength(value) > LIMITS[field]) errors[field] = tooLong;
    else if (HTML.test(value)) errors[field] = 'html';
  };
  text('primaryText', 'primary_required', 'primary_too_long');
  text('headline', 'headline_required', 'headline_too_long');
  text('description', null, 'description_too_long');

  form.cities.forEach((city, index) => {
    if (city.name.trim() === '' || HTML.test(city.name))
      errors[`city.${String(index)}.name`] = 'city_name';
    const radius = /^\d{1,3}$/.test(city.radius) ? Number(city.radius) : -1;
    if (radius < 1 || radius > 80) errors[`city.${String(index)}.radius`] = 'city_radius';
  });
  if (form.cities.length + (campaign.geo.countries ?? []).length === 0)
    errors.zone = 'zone_required';
  return errors;
}

/** Seulement ce qui a changé ; `null` : rien à envoyer. */
export function buildSettingsUpdate(
  form: SettingsForm,
  campaign: Campaign,
): SettingsUpdateBody | null {
  const before = settingsFormOf(campaign);
  const body: SettingsUpdateBody = { version: campaign.version };
  if (form.name.trim() !== before.name) body.name = form.name.trim();
  const cents = parseUsdInput(form.budget);
  if (cents !== null && cents !== campaign.daily_budget_usd_cents)
    body.daily_budget_usd_cents = cents;
  if (form.endDate !== before.endDate) body.end_date = form.endDate;
  const cities = form.cities.map((c) => ({ name: c.name.trim(), radius: c.radius }));
  if (JSON.stringify(cities) !== JSON.stringify(before.cities))
    body.geo = {
      countries: campaign.geo.countries ?? [],
      cities: cities.map((c) => ({ name: c.name, radius_km: Number(c.radius) })),
    };
  const copy: NonNullable<SettingsUpdateBody['copy']> = {};
  if (form.primaryText !== before.primaryText) copy.primary_text = form.primaryText;
  if (form.headline !== before.headline) copy.headline = form.headline;
  if (form.description !== before.description) copy.description = form.description;
  if (Object.keys(copy).length > 0) body.copy = copy;
  if (form.photo !== null) body.visual_source_id = form.photo;
  return Object.keys(body).length > 1 ? body : null;
}

/** Ce que la personne doit confirmer avant l'envoi. */
export function confirmationsOf(
  body: SettingsUpdateBody,
  campaign: Campaign,
): { spend: boolean; review: boolean } {
  return {
    spend:
      (body.daily_budget_usd_cents ?? 0) > (campaign.daily_budget_usd_cents ?? 0) ||
      (body.end_date !== undefined && body.end_date > (campaign.end_date ?? '')),
    review:
      body.geo !== undefined || body.copy !== undefined || body.visual_source_id !== undefined,
  };
}

const FIELDS = ['name', 'budget', 'end_date', 'geo', 'copy', 'visual'] as const;
export type AppliedField = (typeof FIELDS)[number];

/** Garde les seuls champs connus d'une liste venue du serveur. */
export function appliedFieldsOf(listed: readonly unknown[]): AppliedField[] {
  return FIELDS.filter((field) => listed.includes(field));
}

export type UpdateFailureKind =
  | 'changed_elsewhere'
  | 'in_progress'
  | 'multiple_ads'
  | 'not_modifiable'
  | 'photo_expired'
  | 'refused_value'
  | 'other';

export interface UpdateFailure {
  kind: UpdateFailureKind;
  /** Ce que Meta avait déjà accepté avant l'échec. */
  applied: AppliedField[];
  /** Meta n'a pas répondu et la relecture n'a pas tranché. */
  uncertain: boolean;
}

export function updateFailureOf(error: unknown): UpdateFailure {
  // Coupure entre ce navigateur et Pubeka : on ne sait pas si la demande est arrivée.
  if (!(error instanceof ApiError)) return { kind: 'other', applied: [], uncertain: true };
  const meta = error.problem?.meta ?? {};
  const listed: unknown[] = Array.isArray(meta.applied) ? meta.applied : [];
  return {
    kind: kindOf(error.code, meta.reason),
    applied: appliedFieldsOf(listed),
    uncertain: meta.uncertain === true,
  };
}

function kindOf(code: string, reason: unknown): UpdateFailureKind {
  if (code === 'gone') return 'photo_expired';
  if (code === 'validation_failed' || code === 'budget_too_low') return 'refused_value';
  if (code !== 'conflict') return 'other';
  if (reason === 'modification_in_progress') return 'in_progress';
  if (reason === 'multiple_ads') return 'multiple_ads';
  if (reason === 'not_modifiable') return 'not_modifiable';
  return reason === 'stale_version' ? 'changed_elsewhere' : 'other';
}
