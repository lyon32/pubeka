// Visuels et campagnes (S23, migration 0029) : rattacher un visuel à une campagne sous verrou, choisir un visuel, lister les visuels.
import type { DbClient, ServiceClient } from './client';
import { toAppError, unwrap } from './errors';
import type { Tables } from './database.types';

export type UseVisualOutcome =
  | 'done'
  | 'noop'
  | 'stale_version'
  | 'campaign_not_found'
  | 'campaign_not_editable'
  | 'visual_not_found'
  | 'gone';
export type VisualGoneReason = 'deleted' | 'reserved' | 'expired';

export interface UseVisualResult {
  outcome: UseVisualOutcome;
  /** Seulement avec `gone`. */
  reason: VisualGoneReason | null;
  /** L'ancien visuel libéré (7 jours neufs), si plus aucune campagne ni publicité ne l'utilise. */
  releasedVisualId: string | null;
  /** Version de la campagne après l'écriture ; nulle si rien n'a été écrit. */
  version: number | null;
}

const OUTCOMES: readonly string[] = [
  'done',
  'noop',
  'stale_version',
  'campaign_not_found',
  'campaign_not_editable',
  'visual_not_found',
  'gone',
];
/** Le type généré ignore que la base rend parfois null. */
function orNull(value: string | null | undefined): string | null {
  return value ?? null;
}
const REASONS: readonly string[] = ['deleted', 'reserved', 'expired'];

function isOutcome(v: string): v is UseVisualOutcome {
  return OUTCOMES.includes(v);
}
function isReason(v: string): v is VisualGoneReason {
  return REASONS.includes(v);
}

/**
 * Rattache `visualId` à une campagne brouillon (nul = revenir à la photo) sous le verrou de la campagne puis des visuels.
 * Idempotent : même visuel = `noop`. Refus (jamais une exception) : `campaign_not_found`, `campaign_not_editable`,
 * `visual_not_found` (inconnu ou autre espace), `gone` (supprimé, réservé par le ménage ou échu), `stale_version` (la campagne
 * n'est plus à `expectedVersion`, contrôlé sous le verrou : rien n'est écrit). Choisir un visuel efface la
 * photo choisie (`visual_source_id`) : les deux sont exclusifs.
 */
export async function useVisualInCampaign(
  svc: ServiceClient,
  args: {
    workspaceId: string;
    campaignId: string;
    visualId: string | null;
    now: string;
    expectedVersion?: number;
  },
): Promise<UseVisualResult> {
  const rows = unwrap(
    await svc.rpc('use_visual_in_campaign', {
      p_workspace: args.workspaceId,
      p_campaign: args.campaignId,
      // Le type généré n'accepte pas le null : la fonction SQL le prend (retour à la photo).
      p_visual: args.visualId ?? (null as unknown as string),
      p_now: args.now,
      ...(args.expectedVersion === undefined ? {} : { p_expected_version: args.expectedVersion }),
    }),
  );
  const row = rows[0];
  if (row === undefined || !isOutcome(row.outcome)) {
    throw toAppError({ message: 'Réponse inattendue de use_visual_in_campaign' });
  }
  return {
    outcome: row.outcome,
    reason: typeof row.reason === 'string' && isReason(row.reason) ? row.reason : null,
    releasedVisualId: orNull(row.released_visual_id),
    version: typeof row.version === 'number' ? row.version : null,
  };
}

export type ReplaceVisualOutcome = 'done' | 'noop' | 'campaign_not_found' | 'source_not_found';

export interface ReplaceVisualResult {
  outcome: ReplaceVisualOutcome;
  /** Visuels libérés (7 jours neufs) ; vide si une autre campagne ou publicité les utilise encore. */
  releasedVisualIds: string[];
  /** Version de la campagne après l'écriture ; nulle si rien n'est écrit. */
  version: number | null;
}

const REPLACE_OUTCOMES: readonly string[] = [
  'done',
  'noop',
  'campaign_not_found',
  'source_not_found',
];
function isReplaceOutcome(v: string): v is ReplaceVisualOutcome {
  return REPLACE_OUTCOMES.includes(v);
}

/**
 * Campagne DÉJÀ publiée dont le client remplace le visuel IA par une photo de l'analyse : sous le verrou de la campagne et en une
 * transaction, pose la photo, met `campaigns.visual_id` et `ads.visual_id` à null et libère les anciens visuels qui ne servent plus
 * (7 jours neufs). À appeler APRÈS l'accord de Meta. Rejouable sans effet (`noop`). Refus : `campaign_not_found`, `source_not_found`
 * (inconnue, autre espace ou pas une image).
 */
export async function replaceVisualWithPhoto(
  svc: ServiceClient,
  args: { workspaceId: string; campaignId: string; sourceId: string; now: string },
): Promise<ReplaceVisualResult> {
  const rows = unwrap(
    await svc.rpc('replace_visual_with_photo', {
      p_workspace: args.workspaceId,
      p_campaign: args.campaignId,
      p_source: args.sourceId,
      p_now: args.now,
    }),
  );
  const row = rows[0];
  if (row === undefined || !isReplaceOutcome(row.outcome)) {
    throw toAppError({ message: 'Réponse inattendue de replace_visual_with_photo' });
  }
  return {
    outcome: row.outcome,
    releasedVisualIds: row.released_visual_ids,
    version: typeof row.version === 'number' ? row.version : null,
  };
}

export type VisualRow = Tables<'visuals'>;

export type SetChosenResult =
  | { outcome: 'done'; visual: VisualRow }
  /** Introuvable, autre espace, rôle insuffisant ou espace en lecture seule : la RLS ne les distingue pas. */
  | { outcome: 'not_found' }
  /** Fichiers supprimés, réservés par le ménage ou échus : la base refuse (SQLSTATE 55000). */
  | { outcome: 'gone' };

/** Marque ou démarque un visuel « choisi » avec le client de l'utilisateur (RLS : propriétaire ou éditeur). */
export async function setVisualChosen(
  db: DbClient,
  workspaceId: string,
  visualId: string,
  chosen: boolean,
): Promise<SetChosenResult> {
  const res = await db
    .from('visuals')
    .update({ chosen })
    .eq('id', visualId)
    .eq('workspace_id', workspaceId)
    .select('*')
    .maybeSingle();
  if (res.error !== null) {
    if (res.error.code === '55000') return { outcome: 'gone' };
    throw toAppError(res.error);
  }
  return res.data === null ? { outcome: 'not_found' } : { outcome: 'done', visual: res.data };
}

export interface VisualCursor {
  createdAt: string;
  id: string;
}
export interface ListVisualsFilter {
  chosen?: boolean;
  used?: boolean;
  kind?: 'image' | 'video';
  /** Visuels non utilisés dont les fichiers échoient au plus tard à cet instant (ISO). */
  expiringBefore?: string;
  /** Par défaut, les visuels aux fichiers supprimés ou réservés par le ménage sont masqués. */
  includeGone?: boolean;
}
export interface VisualPage {
  items: VisualRow[];
  nextCursor: VisualCursor | null;
}

const CURSOR_DATE = /^\d{4}-\d{2}-\d{2}[T ][0-9:.]+(Z|[+-]\d{2}(:?\d{2})?)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Visuels d'un espace, du plus récent au plus ancien, curseur stable (created_at, id). Client utilisateur (RLS : tout membre).
 * `limit` : 1 à 100 (24 par défaut). Curseur invalide : `validation_failed`.
 */
export async function listVisuals(
  db: DbClient,
  args: {
    workspaceId: string;
    limit?: number;
    cursor?: VisualCursor | null;
    filter?: ListVisualsFilter;
  },
): Promise<VisualPage> {
  const limit = Math.min(Math.max(Math.trunc(args.limit ?? 24), 1), 100);
  const f = args.filter ?? {};
  let query = db
    .from('visuals')
    .select('*')
    .eq('workspace_id', args.workspaceId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit + 1);
  if (f.chosen !== undefined) query = query.eq('chosen', f.chosen);
  if (f.used !== undefined) query = query.eq('used_in_campaign', f.used);
  if (f.kind !== undefined) query = query.eq('kind', f.kind);
  if (f.includeGone !== true) {
    query = query.is('files_deleted_at', null).is('files_purge_claimed_at', null);
  }
  if (f.expiringBefore !== undefined) {
    query = query
      .eq('used_in_campaign', false)
      .not('files_expire_at', 'is', null)
      .lte('files_expire_at', f.expiringBefore);
  }
  if (args.cursor !== undefined && args.cursor !== null) {
    const { createdAt, id } = args.cursor;
    if (!CURSOR_DATE.test(createdAt) || !UUID.test(id)) {
      throw toAppError({ message: 'Curseur invalide', code: '22023' });
    }
    query = query.or(`created_at.lt.${createdAt},and(created_at.eq.${createdAt},id.lt.${id})`);
  }
  const rows = unwrap(await query);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      rows.length > limit && last !== undefined
        ? { createdAt: last.created_at, id: last.id }
        : null,
  };
}
