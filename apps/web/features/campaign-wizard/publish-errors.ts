// Ce que l'écran « Publier » montre quand la publication n'aboutit pas (APPFLOW §8.6) : un message simple, l'action proposée et ce
// qui est arrivé au brouillon et au quota. Les codes sont ceux de la liste fermée d'API_SPEC §4. Le titre et le message d'une erreur
// connue de Meta sont déjà traduits par le serveur ; une erreur inconnue donne le message général et propose un ticket.
import { z } from 'zod';
import { ApiError, ApiTimeoutError } from '../../lib/api';

export type PublishFailureKind =
  | 'liability'
  | 'no_payment_method'
  | 'reconnect'
  | 'not_connected'
  | 'quota'
  | 'page_limit'
  | 'page_lost'
  | 'page_no_ads_right'
  /** Le choix des Pages (ou des membres) manque après une baisse de formule : publier reste refusé jusqu'au choix. */
  | 'choice_pages'
  | 'choice_members'
  | 'fields'
  | 'budget_too_low'
  | 'visual_expired'
  | 'ai_visual_expired'
  | 'visual_unusable'
  | 'visual_required'
  | 'total_changed'
  | 'ad_account_changed'
  | 'in_progress'
  | 'already_published'
  | 'account_currency'
  | 'fx_not_available'
  | 'rate_limited'
  | 'read_only'
  | 'publish_disabled'
  | 'currency_unsupported'
  | 'unverified'
  | 'meta_known'
  /** Aucune réponse dans le délai : on ne sait pas si la publication est partie ; la même clé sert au renvoi. */
  | 'no_answer'
  | 'unknown';

export interface PublishFailure {
  kind: PublishFailureKind;
  /** Titre et message de Meta, traduits côté serveur (erreurs connues seulement). */
  metaTitle?: string;
  metaMessage?: string;
  /** Nom du compte publicitaire qui paierait maintenant (kind `ad_account_changed`). */
  accountName?: string;
  /** Nouveau total en monnaie locale (kind `total_changed`). */
  newTotal?: { amount_minor: number; currency: string; usd_cents: number } | null;
  /** Champs à corriger (kind `fields`). */
  fields?: { field: string; message: string }[];
  /** Le résultat chez Meta était incertain (la vérification a été faite avant de conclure). */
  uncertain?: boolean;
  /** Monnaie du compte publicitaire refusée par Meta (kind `currency_unsupported`). */
  currency?: string;
  /** Quota refusé (kind `quota`) : essai pas démarré, ou campagnes de la période épuisées, avec la formule à proposer (`upgrade_to`). */
  quota?: QuotaFailure;
  /** Visuel IA refusé (kind `visual_unusable`) : rendu absent, ou texte qui déborde de sa zone. */
  defect?: 'render_missing' | 'text_overflow';
  /** Le visuel IA en cause, pour renvoyer vers son texte à corriger. */
  visualId?: string;
}

export type QuotaPlan = 'starter' | 'pro' | 'business';

export interface QuotaFailure {
  /** `trial_not_started` : ni essai ni formule ; `reached` : les campagnes de la période sont toutes publiées. */
  reason: 'trial_not_started' | 'reached';
  /** Campagnes de la période et leur limite, lues dans `meta` (jamais déduites). */
  used: number | null;
  limit: number | null;
  /** Formule à proposer d'après le serveur ; `null` : aucune. */
  upgradeTo: QuotaPlan | null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function quotaPlan(value: unknown): QuotaPlan | null {
  return value === 'starter' || value === 'pro' || value === 'business' ? value : null;
}

function quotaOf(meta: Record<string, unknown>): QuotaFailure {
  return {
    reason: meta.reason === 'trial_not_started' ? 'trial_not_started' : 'reached',
    used: count(meta.campaigns_used),
    limit: count(meta.campaigns_limit),
    upgradeTo: quotaPlan(meta.upgrade_to),
  };
}

/** « nom (act_…) » ; nom absent : l'identifiant seul (jamais de guillemets vides). */
export function accountLabel(name: string | null, metaId: string): string {
  const trimmed = name?.trim() ?? '';
  return trimmed === '' ? metaId : `${trimmed} (${metaId})`;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

const NewTotalSchema = z.object({
  amount_minor: z.number(),
  currency: z.string(),
  usd_cents: z.number(),
});

function newTotalOf(value: unknown): PublishFailure['newTotal'] {
  if (value === null) return null;
  const parsed = NewTotalSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

interface FieldIssue {
  field: string;
  message: string;
}

/** Un code de la liste fermée (avec le `meta` du serveur) en un cas d'écran. */
function failureOf(
  code: string,
  meta: Record<string, unknown>,
  issues: readonly FieldIssue[],
): PublishFailure {
  const metaTitle = text(meta.title);
  const metaMessage = text(meta.message);
  switch (code) {
    case 'validation_failed': {
      // Monnaie du compte refusée par Meta : un cas dédié (message et guide), pas une liste de champs.
      if (meta.reason === 'ad_account_currency_unsupported')
        return { kind: 'currency_unsupported', currency: text(meta.currency) ?? '' };
      // Visuel IA inutilisable : son propre message (le serveur écrit en français, l'écran traduit).
      if (meta.reason === 'visual_unusable') {
        const visualId = text(meta.visual_id);
        return {
          kind: 'visual_unusable',
          defect: meta.defect === 'text_overflow' ? 'text_overflow' : 'render_missing',
          ...(visualId === undefined ? {} : { visualId }),
        };
      }
      // Aucune image : ce n'est pas toujours « ajoute une photo » (un visuel choisi a pu disparaître).
      if (meta.reason === 'visual_required') return { kind: 'visual_required' };
      const fields = issues.map((e) => ({ field: e.field, message: e.message }));
      return fields.some((f) => f.field === 'accept_liability')
        ? { kind: 'liability' }
        : { kind: 'fields', fields };
    }
    case 'meta_payment_method_missing':
      return {
        kind: 'no_payment_method',
        ...(metaTitle ? { metaTitle } : {}),
        ...(metaMessage ? { metaMessage } : {}),
      };
    case 'meta_token_expired':
      return { kind: 'reconnect' };
    case 'meta_not_connected':
      return { kind: 'not_connected' };
    case 'campaign_quota_reached':
      return { kind: 'quota', quota: quotaOf(meta) };
    case 'page_limit_reached':
      // Choix manquant : aller choisir ses Pages ; sinon la Page de la campagne n'est pas active dans la formule.
      return { kind: meta.reason === 'choice_required' ? 'choice_pages' : 'page_limit' };
    case 'member_limit_reached':
      return { kind: meta.reason === 'choice_required' ? 'choice_members' : 'unknown' };
    case 'budget_too_low':
      return { kind: 'budget_too_low' };
    case 'gone':
      return text(meta.visual_id) === undefined
        ? { kind: 'visual_expired' }
        : { kind: 'ai_visual_expired' };
    case 'already_published':
      return { kind: 'already_published' };
    case 'rate_limited':
      return { kind: 'rate_limited' };
    case 'workspace_read_only':
    case 'workspace_suspended':
    case 'workspace_locked':
      return { kind: 'read_only' };
    case 'conflict': {
      if (meta.reason === 'page_lost') return { kind: 'page_lost' };
      if (meta.reason === 'page_no_ads_right') return { kind: 'page_no_ads_right' };
      if (meta.reason === 'fx_changed')
        return { kind: 'total_changed', newTotal: newTotalOf(meta.new_total) ?? null };
      if (meta.reason === 'ad_account_changed') {
        const account = meta.new_ad_account;
        const read = (key: string): string | undefined =>
          typeof account === 'object' && account !== null && key in account
            ? text((account as Record<string, unknown>)[key])
            : undefined;
        return {
          kind: 'ad_account_changed',
          accountName: accountLabel(read('name') ?? null, read('meta_ad_account_id') ?? ''),
        };
      }
      if (meta.reason === 'publication_in_progress') return { kind: 'in_progress' };
      if (meta.reason === 'fx_not_available') return { kind: 'fx_not_available' };
      if (meta.reason === 'account_currency_unknown') return { kind: 'account_currency' };
      return { kind: 'unknown' };
    }
    case 'provider_unavailable':
      // Interrupteur de sécurité (PUBEKA_META_PUBLISH) : seule cette raison donne ce message ; sinon, le message général.
      return meta.reason === 'publish_disabled'
        ? { kind: 'publish_disabled' }
        : { kind: 'unknown' };
    case 'meta_error':
      // Erreur connue de Meta : sa traduction simple ; sinon le message général avec un ticket proposé.
      return metaTitle || metaMessage
        ? {
            kind: 'meta_known',
            ...(metaTitle ? { metaTitle } : {}),
            ...(metaMessage ? { metaMessage } : {}),
          }
        : { kind: 'unknown' };
    default:
      return { kind: 'unknown' };
  }
}

/** Une erreur de la route `publish` en un cas d'écran. */
export function failureFrom(error: unknown): PublishFailure {
  if (error instanceof ApiTimeoutError) return { kind: 'no_answer' };
  if (!(error instanceof ApiError)) return { kind: 'unknown' };
  return failureOf(error.code, error.problem?.meta ?? {}, error.problem?.errors ?? []);
}

/** L'échec définitif enregistré par la tâche sur la campagne (`publication_error`), en un cas d'écran. */
export function failureFromRecord(record: {
  code: string;
  title?: string | undefined;
  message?: string | undefined;
  uncertain?: boolean | undefined;
  reason?: string | undefined;
}): PublishFailure {
  // Plus de 24 h sans issue : Pubeka n'a pas pu vérifier chez Meta (jamais un état indéfini).
  if (record.reason === 'reconcile_timeout') return { kind: 'unverified', uncertain: true };
  const base = failureOf(
    record.code,
    {
      ...(record.reason?.startsWith('visual_') === true ||
      record.reason === 'page_lost' ||
      record.reason === 'page_no_ads_right'
        ? { reason: record.reason }
        : {}),
      ...(record.title === undefined ? {} : { title: record.title }),
      ...(record.message === undefined ? {} : { message: record.message }),
    },
    [],
  );
  return record.uncertain === true ? { ...base, uncertain: true } : base;
}
