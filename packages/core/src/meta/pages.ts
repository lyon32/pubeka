// Pages Facebook de l'espace (APPFLOW §6.2, SECURITY_NOTES §2.3) : liste, activation dans la limite
// de la formule (1 / 3 / 10), langue et ton des pubs. Plus de verrou de période (28/12/2026) : le client change de Page quand il veut,
// jamais plus de Pages actives que la formule ; les publicités des Pages quittées sont mises en pause.
// Activer ou désactiver : propriétaire. Langue et ton des pubs : propriétaire ou éditeur.
import { AppError } from '@pubeka/contracts';
import { check, one, unwrap } from '@pubeka/db';
import { pauseInactivePageCampaigns } from '../campaigns/lock/pause-inactive-pages';
import type { LockPauseDeps } from '../campaigns/lock/pause-workspace';
import type { MemberCtx, PlanCode } from '../context';
import { assertRole, assertWritable } from '../workspaces/guards';
import { pagePlanOf } from './plan';

export interface PageView {
  id: string;
  meta_page_id: string;
  name: string;
  active: boolean;
  instagram_linked: boolean;
  whatsapp_linked: boolean;
  ad_language: 'fr' | 'en';
  ad_address: 'vous' | 'tu';
  /** Perdue chez Meta (droits perdus, retirée du portefeuille) : affichée, grisée, jamais choisie ni activée. */
  lost: boolean;
  /** Droit de faire de la publicité avec cette Page, tel que Meta l'a dit ; `null` : inconnu (rien n'est bloqué). */
  can_advertise: boolean | null;
  /** Le lien WhatsApp a déjà été lu chez Meta : sinon `whatsapp_linked` n'est pas une réponse de Meta (« impossible de vérifier »). */
  whatsapp_known: boolean;
  /** Hors de la formule : non active, pas perdue ET limite de la formule atteinte (s'il reste une place, la Page est seulement inactive). */
  out_of_plan: boolean;
}

export interface PagesView {
  data: PageView[];
  quotas: { pages_active: number; pages_limit: number };
}

export interface PageUpdateInput {
  active?: boolean | undefined;
  ad_language?: 'fr' | 'en' | undefined;
  ad_address?: 'vous' | 'tu' | undefined;
}

interface PageRow {
  id: string;
  meta_page_id: string;
  name: string | null;
  active: boolean;
  instagram_account_id: string | null;
  whatsapp_linked: boolean;
  ad_language: string;
  ad_address: string;
  lost_at: string | null;
  can_advertise: boolean | null;
  whatsapp_checked_at: string | null;
}

const PAGE_COLUMNS =
  'id, meta_page_id, name, active, instagram_account_id, whatsapp_linked, ad_language, ad_address, lost_at, can_advertise, whatsapp_checked_at';

/** Formule supérieure à proposer quand la limite est atteinte ; `null` pour la plus haute. */
export function upgradeTarget(plan: PlanCode): PlanCode | null {
  return plan === 'starter' ? 'pro' : plan === 'pro' ? 'business' : null;
}

function toView(row: PageRow, limitReached: boolean): PageView {
  const lost = typeof row.lost_at === 'string';
  return {
    id: row.id,
    meta_page_id: row.meta_page_id,
    name: row.name ?? row.meta_page_id,
    active: row.active,
    instagram_linked: row.instagram_account_id !== null,
    whatsapp_linked: row.whatsapp_linked,
    ad_language: row.ad_language === 'en' ? 'en' : 'fr',
    ad_address: row.ad_address === 'tu' ? 'tu' : 'vous',
    lost,
    can_advertise: row.can_advertise ?? null,
    whatsapp_known: (row.whatsapp_checked_at ?? null) !== null,
    out_of_plan: !row.active && !lost && limitReached,
  };
}

/** Une Page perdue chez Meta ne se choisit ni ne s'active nulle part (EC-META-03) : 409 `conflict`, `meta.reason: page_lost`. */
export function pageLost(): AppError {
  return new AppError('conflict', { meta: { reason: 'page_lost' } });
}

/** Une Page sans droit de publicité ne s'active pas et ne publie pas (EC-META-06) : 409 `conflict`, `meta.reason: page_no_ads_right`. */
export function pageNoAdsRight(): AppError {
  return new AppError('conflict', { meta: { reason: 'page_no_ads_right' } });
}

/** `GET {ws}/pages` : tout membre voit les Pages (jamais le jeton de Page). */
export async function listPages(ctx: MemberCtx): Promise<PagesView> {
  const rows = unwrap(
    await ctx.db
      .from('pages')
      .select(PAGE_COLUMNS)
      .eq('workspace_id', ctx.workspace.id)
      .order('name', { ascending: true }),
  );
  const plan = await pagePlanOf(ctx.svc, ctx.workspace.id);
  const quotas = quotasOf(rows, plan.maxPages);
  const limitReached = quotas.pages_active >= quotas.pages_limit;
  return { data: rows.map((row) => toView(row, limitReached)), quotas };
}

function quotasOf(rows: readonly PageRow[], maxPages: number): PagesView['quotas'] {
  return { pages_active: rows.filter((r) => r.active).length, pages_limit: maxPages };
}

/** `maxPages` donné : `out_of_plan` est calculé comme dans la liste (une Page inactive et non perdue, limite atteinte). */
async function readPage(ctx: MemberCtx, pageId: string, maxPages?: number) {
  const row = one<PageRow>(
    await ctx.db
      .from('pages')
      .select(PAGE_COLUMNS)
      .eq('workspace_id', ctx.workspace.id)
      .eq('id', pageId)
      .maybeSingle(),
  );
  let limitReached = false;
  if (maxPages !== undefined && !row.active && typeof row.lost_at !== 'string') {
    const active = unwrap(
      await ctx.db
        .from('pages')
        .select('id')
        .eq('workspace_id', ctx.workspace.id)
        .eq('active', true),
    );
    limitReached = active.length >= maxPages;
  }
  return toView(row, limitReached);
}

function pageLimitReached(plan: { plan: PlanCode; maxPages: number }): AppError {
  const upgradeTo = upgradeTarget(plan.plan);
  return new AppError('page_limit_reached', {
    meta: {
      pages_limit: plan.maxPages,
      ...(upgradeTo === null ? {} : { upgrade_to: upgradeTo }),
    },
  });
}

/**
 * `PATCH {ws}/pages/{pageId}` : activer ou désactiver, langue et ton des pubs. Désactiver met en pause les publicités vivantes de la Page
 * (`deps` ; au mieux, jamais bloquant : la tâche planifiée rattrape).
 */
export async function updatePage(
  ctx: MemberCtx,
  pageId: string,
  patch: PageUpdateInput,
  deps?: LockPauseDeps,
): Promise<PageView> {
  assertRole(ctx, patch.active === undefined ? ['owner', 'editor'] : ['owner']);
  assertWritable(ctx);
  const plan = await pagePlanOf(ctx.svc, ctx.workspace.id);
  // 404 pour une Page d'un autre espace, avant toute écriture.
  const current = await readPage(ctx, pageId);
  // Sans droit de publicité (Meta), une Page ne s'active pas. Perdue : c'est `page_lost` qui répond (plus bas). Déjà active : rien à refuser.
  if (
    patch.active === true &&
    !current.active &&
    !current.lost &&
    current.can_advertise === false
  ) {
    throw pageNoAdsRight();
  }

  // L'activation d'abord : si elle est refusée (limite), rien d'autre n'a changé. Aucun verrou de période (28/12/2026).
  if (patch.active !== undefined) {
    const outcome = unwrap(
      await ctx.svc.rpc('set_page_active', {
        ws: ctx.workspace.id,
        p_page: pageId,
        want: patch.active,
        max_pages: plan.maxPages,
      }),
    );
    if (outcome === 'limit') throw pageLimitReached(plan);
    if (outcome === 'lost') throw pageLost();
  }

  const settings = {
    ...(patch.ad_language === undefined ? {} : { ad_language: patch.ad_language }),
    ...(patch.ad_address === undefined ? {} : { ad_address: patch.ad_address }),
  };
  if (Object.keys(settings).length > 0) {
    check(
      await ctx.db
        .from('pages')
        .update(settings)
        .eq('workspace_id', ctx.workspace.id)
        .eq('id', pageId),
    );
  }
  if (patch.active === false && deps !== undefined) {
    await pauseInactivePageCampaigns(ctx, deps, ctx.workspace.id);
  }
  return readPage(ctx, pageId, plan.maxPages);
}

export interface PagesReplacedView extends PagesView {
  deactivated_page_ids: string[];
  pause: { paused: number; pending: boolean };
}

/**
 * `PUT {ws}/pages/active` : remplace d'un coup les Pages actives (propriétaire, espace modifiable). Atomique (`replace_active_pages`) :
 * jamais plus de Pages actives que la formule. Les publicités vivantes des Pages quittées sont ensuite mises en pause chez Meta.
 * Rejouable : la même liste ne change rien.
 */
export async function replaceActivePages(
  ctx: MemberCtx,
  pageIds: readonly string[],
  deps: LockPauseDeps,
): Promise<PagesReplacedView> {
  assertRole(ctx, ['owner']);
  assertWritable(ctx);
  const plan = await pagePlanOf(ctx.svc, ctx.workspace.id);
  if (new Set(pageIds).size > plan.maxPages) throw pageLimitReached(plan);
  // Une Page sans droit de publicité ne s'ajoute pas aux Pages actives (EC-META-06) ; une Page déjà active qui l'a perdu peut y rester.
  const rights = unwrap(
    await ctx.svc
      .from('pages')
      .select('id, active, lost_at, can_advertise')
      .eq('workspace_id', ctx.workspace.id)
      .in('id', [...pageIds]),
  );
  if (rights.some((r) => r.can_advertise === false && !r.active && r.lost_at === null)) {
    throw pageNoAdsRight();
  }
  const replaced = await ctx.svc.rpc('replace_active_pages', {
    ws: ctx.workspace.id,
    p_page_ids: [...pageIds],
    p_max_pages: plan.maxPages,
  });
  if (replaced.error?.code === 'PL001') throw pageLost();
  const deactivated = unwrap(replaced).map((row) => row.deactivated_page_id);
  const pause = await pauseInactivePageCampaigns(ctx, deps, ctx.workspace.id);
  return { ...(await listPages(ctx)), deactivated_page_ids: deactivated, pause };
}
