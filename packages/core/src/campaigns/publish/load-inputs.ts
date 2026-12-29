// Lecture, côté SERVEUR, de tout ce dont la publication dépend : Page, compte publicitaire, connexion Meta, fiche du commerce
// et visuel. Rien ne vient du navigateur (SECURITY_NOTES §3.2) ; chaque lecture est filtrée par `workspace_id`, même quand
// la RLS le fait déjà. Utilisé par la route (avant de dépenser quoi que ce soit) et par la tâche (juste avant d'appeler Meta).
import { AppError } from '@pubeka/contracts';
import type { DbClient } from '@pubeka/db';
import { effectiveStatus, type ConnectionStatus } from '../../meta/view';
import { readRenderPaths, readVisualSpec } from '../../visuals/visual-spec';
import { visualFilesEnd } from '../../visuals/visual-view';
import type { CampaignRow } from '../campaign-view';

export interface PageInfo {
  id: string;
  metaPageId: string;
  name: string | null;
  active: boolean;
  /** Perdue chez Meta (EC-META-03) : ne publie, ne reprend et ne se modifie plus. */
  lost: boolean;
  instagramAccountId: string | null;
  whatsappLinked: boolean;
  /** Date de la dernière lecture RÉUSSIE du lien WhatsApp ; `null` : jamais lu (`whatsappLinked` vaut alors le défaut, pas une réponse de Meta). */
  whatsappCheckedAt: string | null;
  whatsappNumber: string | null;
  /** Droit de faire de la publicité avec la Page : `false` bloque la publication ; `null` (inconnu) ne bloque jamais. */
  canAdvertise: boolean | null;
  pixelIds: string[];
}

export interface AdAccountInfo {
  id: string;
  name: string | null;
  metaAdAccountId: string;
  currency: string | null;
  hasPaymentMethod: boolean | null;
  connectionId: string;
}

export interface ConnectionInfo {
  id: string;
  status: ConnectionStatus;
  expiresAt: Date | null;
}

/** Pourquoi un visuel IA ne se publie pas tel quel : rendu 4:5 absent, ou texte qui déborde de sa zone. */
export type VisualDefect = 'render_missing' | 'text_overflow';

export interface VisualInfo {
  /** Photo de l'analyse ; nul pour un visuel IA. */
  sourceId: string | null;
  /** Visuel IA choisi (S23) ; nul pour une photo. */
  visualId: string | null;
  bucket: 'sources' | 'visuals';
  filePath: string;
  expiresAt: Date | null;
  defect: VisualDefect | null;
}

/** Refus clair, avant toute dépense, d'un visuel IA inutilisable. `null` : rien à reprocher. */
export function unusableVisualError(visual: VisualInfo): AppError | null {
  if (visual.defect === null) return null;
  const message =
    visual.defect === 'render_missing'
      ? 'Le visuel choisi n’a pas d’image prête au format de la pub. Refais-le ou choisis-en un autre.'
      : 'Le texte du visuel choisi déborde de sa zone. Raccourcis-le ou choisis un autre visuel.';
  return new AppError('validation_failed', {
    errors: [{ field: 'visual', code: 'invalid_value', message }],
    meta: { reason: 'visual_unusable', defect: visual.defect, visual_id: visual.visualId },
  });
}

export interface BusinessInfo {
  website: string | null;
}

export interface PublishInputs {
  page: PageInfo | null;
  adAccount: AdAccountInfo | null;
  connection: ConnectionInfo | null;
  business: BusinessInfo;
  visual: VisualInfo | null;
  /** Sources de l'analyse : les photos parmi lesquelles choisir. */
  sourceIds: string[];
}

function db(error: unknown): AppError {
  return new AppError('internal_error', { cause: error });
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function connectionStatusOf(value: string): ConnectionStatus {
  return value === 'expired' || value === 'revoked' || value === 'expiring' ? value : 'ok';
}

async function loadPage(
  reader: DbClient,
  workspaceId: string,
  pageId: string | null,
): Promise<PageInfo | null> {
  if (pageId === null) return null;
  const found = await reader
    .from('pages')
    .select(
      'id, meta_page_id, name, active, lost_at, instagram_account_id, whatsapp_linked, whatsapp_checked_at, whatsapp_number, can_advertise, pixel_ids',
    )
    .eq('workspace_id', workspaceId)
    .eq('id', pageId)
    .maybeSingle();
  if (found.error !== null) throw db(found.error);
  const row = found.data;
  if (row === null) return null;
  return {
    id: row.id,
    metaPageId: row.meta_page_id,
    name: row.name,
    active: row.active,
    lost: typeof row.lost_at === 'string',
    instagramAccountId: row.instagram_account_id,
    whatsappLinked: row.whatsapp_linked,
    whatsappCheckedAt: row.whatsapp_checked_at ?? null,
    whatsappNumber: row.whatsapp_number,
    canAdvertise: row.can_advertise ?? null,
    pixelIds: row.pixel_ids,
  };
}

async function loadAdAccount(
  reader: DbClient,
  workspaceId: string,
  adAccountId: string | null,
): Promise<AdAccountInfo | null> {
  if (adAccountId === null) return null;
  const found = await reader
    .from('ad_accounts')
    .select('id, name, meta_ad_account_id, currency, has_payment_method, meta_connection_id')
    .eq('workspace_id', workspaceId)
    .eq('id', adAccountId)
    .maybeSingle();
  if (found.error !== null) throw db(found.error);
  const row = found.data;
  if (row === null) return null;
  return {
    id: row.id,
    name: row.name,
    metaAdAccountId: row.meta_ad_account_id,
    currency: str(row.currency),
    hasPaymentMethod: row.has_payment_method,
    connectionId: row.meta_connection_id,
  };
}

async function loadConnection(
  reader: DbClient,
  workspaceId: string,
  connectionId: string,
  now: Date,
): Promise<ConnectionInfo | null> {
  const found = await reader
    .from('meta_connections')
    .select('id, status, expires_at')
    .eq('workspace_id', workspaceId)
    .eq('id', connectionId)
    .maybeSingle();
  if (found.error !== null) throw db(found.error);
  const row = found.data;
  if (row === null) return null;
  return {
    id: row.id,
    status: effectiveStatus(connectionStatusOf(row.status), row.expires_at, now),
    expiresAt: row.expires_at === null ? null : new Date(row.expires_at),
  };
}

/** Adresse du site de la fiche du commerce (`contacts.website`), la destination d'une pub vers un site. */
async function loadBusiness(
  reader: DbClient,
  workspaceId: string,
  analysisId: string | null,
): Promise<{ business: BusinessInfo; sourceIds: string[] }> {
  const empty = { business: { website: null }, sourceIds: [] };
  if (analysisId === null) return empty;
  const analysis = await reader
    .from('analyses')
    .select('business_profile_id, source_ids')
    .eq('workspace_id', workspaceId)
    .eq('id', analysisId)
    .maybeSingle();
  if (analysis.error !== null) throw db(analysis.error);
  if (analysis.data === null) return empty;
  const sourceIds = analysis.data.source_ids;
  if (analysis.data.business_profile_id === null) return { business: { website: null }, sourceIds };
  const profile = await reader
    .from('business_profiles')
    .select('profile')
    .eq('workspace_id', workspaceId)
    .eq('id', analysis.data.business_profile_id)
    .maybeSingle();
  if (profile.error !== null) throw db(profile.error);
  const raw: unknown = profile.data?.profile;
  const contacts: unknown =
    typeof raw === 'object' && raw !== null && 'contacts' in raw ? raw.contacts : null;
  const website: unknown =
    typeof contacts === 'object' && contacts !== null && 'website' in contacts
      ? contacts.website
      : null;
  return { business: { website: str(website) }, sourceIds };
}

/**
 * Visuel de la pub : le visuel IA choisi à l'étape « Visuel » (`visual_id`, S23), sinon une PHOTO téléversée à l'étape Sources de
 * l'analyse (déjà ré-encodée, sans EXIF, S14) : celle choisie après le lancement (`visual_source_id`, S18b) ou la première.
 */
async function loadVisual(
  reader: DbClient,
  workspaceId: string,
  sourceIds: string[],
  chosen: { sourceId: string | null; visualId: string | null },
): Promise<VisualInfo | null> {
  // Un visuel IA choisi est l'image publiée, ou rien : jamais un repli silencieux sur la photo.
  if (chosen.visualId !== null) return loadChosenVisual(reader, workspaceId, chosen.visualId);
  return pickPhoto(await loadPhotos(reader, workspaceId, sourceIds), chosen.sourceId);
}

/** La photo choisie après le lancement (S18b), sinon la première : LA règle de l'aperçu, de la publication et de la génération. */
function pickPhoto(photos: VisualInfo[], chosenId: string | null): VisualInfo | null {
  return photos.find((photo) => photo.sourceId === chosenId) ?? photos[0] ?? null;
}

/**
 * Photo source d'une campagne (même sélection que la publication), pour la génération « à partir de ta photo ». `null` : campagne
 * absente de CET espace. `path: null` : aucune photo présente et non échue. Le chemin reste côté serveur.
 */
export async function loadCampaignPhoto(
  reader: DbClient,
  workspaceId: string,
  campaignId: string,
  now: Date,
): Promise<{ path: string | null } | null> {
  const found = await reader
    .from('campaigns')
    .select('analysis_id, visual_source_id')
    .eq('workspace_id', workspaceId)
    .eq('id', campaignId)
    .maybeSingle();
  if (found.error !== null) throw db(found.error);
  if (found.data === null) return null;
  const { sourceIds } = await loadBusiness(reader, workspaceId, found.data.analysis_id);
  const photo = pickPhoto(
    await loadPhotos(reader, workspaceId, sourceIds),
    found.data.visual_source_id,
  );
  const end = photo?.expiresAt ?? null;
  const expired = end !== null && end.getTime() <= now.getTime();
  return { path: photo === null || expired ? null : photo.filePath };
}

/** Le visuel IA choisi : son rendu 4:5 (texte compris) du compartiment `visuals`, jamais la scène sans texte. */
async function loadChosenVisual(
  reader: DbClient,
  workspaceId: string,
  visualId: string,
): Promise<VisualInfo | null> {
  const found = await reader
    .from('visuals')
    .select(
      'id, spec, render_paths, files_expire_at, files_deleted_at, files_purge_claimed_at, used_in_campaign',
    )
    .eq('workspace_id', workspaceId)
    .eq('id', visualId)
    .maybeSingle();
  if (found.error !== null) throw db(found.error);
  const row = found.data;
  if (row === null) return null;
  const path = readRenderPaths(row.render_paths)['4:5'];
  const spec = readVisualSpec(row.spec);
  // La règle du ménage, la même que partout : un visuel utilisé n'est jamais échu ; supprimé ou réservé, toujours.
  const end = visualFilesEnd({
    filesDeleted: row.files_deleted_at !== null,
    purgeClaimed: row.files_purge_claimed_at !== null,
    usedInCampaign: row.used_in_campaign,
    filesExpireAt: row.files_expire_at,
  });
  return {
    sourceId: null,
    visualId: row.id,
    bucket: 'visuals',
    filePath: path ?? '',
    expiresAt: end,
    defect:
      path === undefined
        ? 'render_missing'
        : spec.version === 1 && spec.overflow.length > 0
          ? 'text_overflow'
          : null,
  };
}

/** Les photos de l'analyse encore présentes, de la plus ancienne à la plus récente. */
export async function loadPhotos(
  reader: DbClient,
  workspaceId: string,
  sourceIds: string[],
): Promise<VisualInfo[]> {
  if (sourceIds.length === 0) return [];
  const sources = await reader
    .from('sources')
    .select('id, file_path, expires_at, created_at')
    .eq('workspace_id', workspaceId)
    .in('id', sourceIds)
    .eq('type', 'image')
    .eq('status', 'ok')
    .order('created_at', { ascending: true });
  if (sources.error !== null) throw db(sources.error);
  return sources.data.flatMap((source) => {
    const path = str(source.file_path);
    if (path === null) return [];
    return [
      {
        sourceId: source.id,
        visualId: null,
        bucket: 'sources' as const,
        filePath: path,
        expiresAt: source.expires_at === null ? null : new Date(source.expires_at),
        defect: null,
      },
    ];
  });
}

/** Compte publicitaire ACTIF de l'espace (celui que la personne a choisi dans les Réglages), `null` s'il n'y en a pas. */
export async function activeAdAccountId(
  reader: DbClient,
  workspaceId: string,
): Promise<string | null> {
  const active = await reader
    .from('ad_accounts')
    .select('id')
    .eq('workspace_id', workspaceId)
    .eq('is_active', true)
    .maybeSingle();
  if (active.error !== null) throw db(active.error);
  return active.data?.id ?? null;
}

/**
 * Compte publicitaire qui PAIE une campagne (décision du 29/12/2026) : une campagne `draft` ou `error` SANS identifiant Meta suit
 * TOUJOURS le compte actif de l'espace, même si elle en portait un autre et quel que soit le nombre de tentatives passées ; sans
 * compte actif (plusieurs comptes, aucun choisi) elle n'en a aucun.
 *
 * EC-META-05 : tout objet est créé EN PAUSE et n'est activé qu'après l'enregistrement de `meta_campaign_id` ; l'identifiant n'est
 * effacé qu'après suppression réussie ou campagne absente. `meta_campaign_id` nul ⇒ rien ne peut diffuser ni dépenser (limite connue :
 * un objet EN PAUSE oublié dans l'ancien compte). Dès que l'identifiant existe, ou en `publishing`, la campagne GARDE son compte : la
 * reprise la cherche dans ce compte. Statut ou champs inconnus : la ligne fait foi.
 */
export async function resolveAdAccountId(
  reader: DbClient,
  workspaceId: string,
  row: Pick<CampaignRow, 'ad_account_id'> & { status?: string; meta_campaign_id?: string | null },
): Promise<string | null> {
  const noMetaObject =
    (row.status === 'draft' || row.status === 'error') && row.meta_campaign_id === null;
  if (!noMetaObject) return row.ad_account_id;
  return activeAdAccountId(reader, workspaceId);
}

export async function loadPublishInputs(
  reader: DbClient,
  workspaceId: string,
  row: Pick<
    CampaignRow,
    'page_id' | 'ad_account_id' | 'analysis_id' | 'visual_source_id' | 'visual_id'
  > & {
    status?: string;
    meta_campaign_id?: string | null;
  },
  now: Date,
): Promise<PublishInputs> {
  const adAccountId = await resolveAdAccountId(reader, workspaceId, row);
  const [page, adAccount, businessAndSources] = await Promise.all([
    loadPage(reader, workspaceId, row.page_id),
    loadAdAccount(reader, workspaceId, adAccountId),
    loadBusiness(reader, workspaceId, row.analysis_id),
  ]);
  const connection =
    adAccount === null
      ? null
      : await loadConnection(reader, workspaceId, adAccount.connectionId, now);
  const visual = await loadVisual(reader, workspaceId, businessAndSources.sourceIds, {
    sourceId: row.visual_source_id ?? null,
    visualId: row.visual_id ?? null,
  });
  return {
    page,
    adAccount,
    connection,
    business: businessAndSources.business,
    visual,
    sourceIds: businessAndSources.sourceIds,
  };
}
