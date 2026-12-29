// Bilan de santé du compte (F1, APPFLOW §6.3) : une liste verte ou rouge ; Pubeka détecte et
// guide, il ne crée rien à la place du client. « Revérifier » relit aussi les comptes publicitaires
// et les Pages chez Meta, puis contrôle le compte et la Page actifs.
import { AppError } from '@pubeka/contracts';
import { check, unwrap, type ServiceClient } from '@pubeka/db';
import type { HealthCheckItem, LinkState, PageLinks } from '@pubeka/platforms';
import type { MemberCtx } from '../context';
import { assertRole, assertWritable } from '../workspaces/guards';
import { getMetaConnection } from './connections';
import type { MetaDeps } from './deps';
import { pagePlanOf } from './plan';
import { canConcludeAccountsGone, canConcludePagesLost, readGrants, syncMetaAssets } from './sync';
import { loadToken } from './token';
import { healthToJson, type HealthCheckView, type HealthItem, type HealthKey } from './view';

/** Guides pas à pas (panneau « Comment faire ») : un identifiant par élément. */
export const GUIDE_SLUGS: Record<HealthKey, string> = {
  business_portfolio: 'business-portfolio',
  ad_account: 'ad-account',
  payment_method: 'payment-method',
  page: 'facebook-page',
  instagram: 'instagram',
  whatsapp: 'whatsapp-business',
  pixel: 'pixel',
  permissions: 'permissions',
};

const INSTAGRAM_ID = /^[0-9]{5,25}$/;
/** Format de `pages.whatsapp_number` (E.164, contrôle de la base). */
const E164 = /^\+[1-9][0-9]{6,14}$/;
/** Pages actives relues au plus : la formule la plus haute en permet 10. */
const MAX_REFRESHED_PAGES = 10;

/** Lignes qui dépendent du compte publicitaire : sans compte choisi, elles ne sont ni vertes ni rouges, elles attendent. */
const ACCOUNT_KEYS: readonly HealthKey[] = [
  'business_portfolio',
  'ad_account',
  'payment_method',
  'pixel',
];

function item(key: HealthKey, ok: boolean, awaitingChoice = false, unknown = false): HealthItem {
  // Meta n'a rien dit : ni vert ni rouge, et aucun guide (il n'y a rien à corriger, seulement à revérifier).
  if (unknown) {
    return {
      key,
      ok: false,
      ...(key === 'ad_account' ? { required: true } : {}),
      ...(key === 'whatsapp' ? { recommended: true } : {}),
      unknown: true,
    };
  }
  if (awaitingChoice) {
    return {
      key,
      ok: false,
      ...(key === 'ad_account' ? { required: true } : {}),
      awaiting_choice: true,
    };
  }
  return {
    key,
    ok,
    // Seul le compte publicitaire bloque la suite ; WhatsApp est « fortement recommandé ».
    ...(key === 'ad_account' ? { required: true } : {}),
    ...(key === 'whatsapp' ? { recommended: true } : {}),
    ...(ok ? {} : { guide_slug: GUIDE_SLUGS[key] }),
  };
}

function okOf(items: readonly HealthCheckItem[], key: HealthCheckItem['key']): boolean {
  return items.find((i) => i.key === key)?.status === 'ok';
}

function unknownOf(items: readonly HealthCheckItem[], key: HealthCheckItem['key']): boolean {
  return items.find((i) => i.key === key)?.status === 'unknown';
}

/** Éléments du bilan à partir de ce que Meta a répondu (et de ce qui manque avant de pouvoir demander). */
export function buildHealthItems(args: {
  hasAdAccount: boolean;
  hasPage: boolean;
  checks: readonly HealthCheckItem[] | null;
  /** Plusieurs comptes et aucun choisi : les lignes liées au compte attendent le choix. */
  needsAccountChoice?: boolean;
}): HealthItem[] {
  const { checks } = args;
  const waiting = (key: HealthKey): boolean =>
    args.needsAccountChoice === true && ACCOUNT_KEYS.includes(key);
  const adAccountOk = args.hasAdAccount && (checks === null ? false : okOf(checks, 'ad_account'));
  // Une ligne « inconnue » : Meta n'a pas répondu à cette lecture ; jamais confondue avec « manquant ».
  const unknown = (key: HealthCheckItem['key']): boolean =>
    checks !== null && unknownOf(checks, key);
  // Le portefeuille suit ce que Meta dit du compte (`business`). Un compte personnel, sans portefeuille, est utilisable : ce n'est pas
  // une erreur. Sans lecture du connecteur, la ligne suit le compte.
  const portfolio = checks?.find((i) => i.key === 'business_portfolio');
  const portfolioOk = portfolio === undefined ? adAccountOk : portfolio.status === 'ok';
  const portfolioItem = item(
    'business_portfolio',
    portfolioOk,
    waiting('business_portfolio'),
    portfolio !== undefined && portfolio.status === 'unknown',
  );
  const items: HealthItem[] = [
    portfolioOk && portfolio?.detail?.personal === true && !waiting('business_portfolio')
      ? { ...portfolioItem, note: 'personal_account' }
      : portfolioItem,
    item('ad_account', adAccountOk, waiting('ad_account')),
    item(
      'payment_method',
      checks !== null && okOf(checks, 'payment_method'),
      waiting('payment_method'),
      unknown('payment_method'),
    ),
    item('page', args.hasPage && (checks === null ? true : okOf(checks, 'page'))),
    item('instagram', checks !== null && okOf(checks, 'instagram'), false, unknown('instagram')),
    item('whatsapp', checks !== null && okOf(checks, 'whatsapp'), false, unknown('whatsapp')),
    item('pixel', checks !== null && okOf(checks, 'pixel'), waiting('pixel')),
  ];
  if (checks !== null) items.push(item('permissions', okOf(checks, 'permissions')));
  return items;
}

type LinkColumns = Partial<{
  instagram_account_id: string | null;
  whatsapp_linked: boolean;
  whatsapp_number: string | null;
  whatsapp_checked_at: string;
}>;

/** Les liens lus chez Meta d'après les lignes du bilan (la Page contrôlée). */
function linksOfChecks(checks: readonly HealthCheckItem[], pageId: string): PageLinks {
  const instagram = checks.find((c) => c.key === 'instagram');
  const whatsapp = checks.find((c) => c.key === 'whatsapp');
  const instagramId = instagram?.detail?.id;
  const number = whatsapp?.detail?.number;
  const state = (status: HealthCheckItem['status'] | undefined) =>
    status === 'ok' ? 'linked' : status === 'missing' ? 'none' : 'unknown';
  const link = <T>(status: HealthCheckItem['status'] | undefined, value: T): LinkState<T> =>
    state(status) === 'linked'
      ? { state: 'linked', value }
      : state(status) === 'none'
        ? { state: 'none' }
        : { state: 'unknown' };
  return {
    pageId,
    instagram: link(instagram?.status, typeof instagramId === 'string' ? instagramId : ''),
    whatsapp: link(whatsapp?.status, typeof number === 'string' ? number : null),
  };
}

/**
 * Ce qui s'écrit pour une Page. Un lien `unknown` n'écrit RIEN : la valeur précédente reste (jamais « lié » ni « non lié » sur une lecture
 * qui a échoué). Le numéro WhatsApp est une donnée personnelle : écrit en E.164, jamais journalisé ni mis dans une erreur.
 */
export function linkColumns(links: Omit<PageLinks, 'pageId'>, now: Date): LinkColumns {
  const columns: LinkColumns = {};
  if (links.instagram.state === 'none') columns.instagram_account_id = null;
  if (links.instagram.state === 'linked') {
    columns.instagram_account_id = INSTAGRAM_ID.test(links.instagram.value)
      ? links.instagram.value
      : null;
  }
  if (links.whatsapp.state !== 'unknown') {
    columns.whatsapp_linked = links.whatsapp.state === 'linked';
    const digits = links.whatsapp.state === 'linked' ? links.whatsapp.value : null;
    columns.whatsapp_number = digits !== null && E164.test(`+${digits}`) ? `+${digits}` : null;
    columns.whatsapp_checked_at = now.toISOString();
  }
  return columns;
}

async function writeLinks(
  ctx: MemberCtx,
  pageRowId: string,
  links: Omit<PageLinks, 'pageId'>,
): Promise<void> {
  const columns = linkColumns(links, ctx.now());
  if (Object.keys(columns).length === 0) return;
  check(
    await ctx.svc
      .from('pages')
      .update(columns)
      .eq('workspace_id', ctx.workspace.id)
      .eq('id', pageRowId),
  );
}

/**
 * Relit Instagram et WhatsApp des autres Pages actives (10 au plus). Une Page illisible garde ses valeurs ; une panne de Meta ne fait pas
 * échouer le bilan ; seul un jeton refusé remonte (la connexion est à refaire).
 */
async function refreshOtherPages(
  ctx: MemberCtx,
  deps: MetaDeps,
  token: Awaited<ReturnType<typeof loadToken>>,
  others: readonly { id: string; meta_page_id: string }[],
): Promise<void> {
  const targets = others.slice(0, MAX_REFRESHED_PAGES);
  if (targets.length === 0) return;
  let links: PageLinks[];
  try {
    links = await deps.connector.readPagesLinks(
      token,
      targets.map((p) => p.meta_page_id),
    );
  } catch (error) {
    if (error instanceof AppError && error.code === 'meta_token_expired') throw error;
    return;
  }
  for (const target of targets) {
    const found = links.find((l) => l.pageId === target.meta_page_id);
    if (found !== undefined) await writeLinks(ctx, target.id, found);
  }
}

async function markExpired(svc: ServiceClient, workspaceId: string, id: string): Promise<void> {
  check(
    await svc
      .from('meta_connections')
      .update({ status: 'expired' })
      .eq('workspace_id', workspaceId)
      .eq('id', id),
  );
}

/** `POST {ws}/meta/connections/{id}/health-check`. */
export async function runMetaHealthCheck(
  ctx: MemberCtx,
  connectionId: string,
  deps: MetaDeps,
): Promise<HealthCheckView> {
  assertRole(ctx, ['owner']);
  assertWritable(ctx);
  const workspaceId = ctx.workspace.id;
  const connection = await getMetaConnection(ctx, connectionId);
  if (connection.status === 'expired' || connection.status === 'revoked') {
    if (connection.status === 'expired') await markExpired(ctx.svc, workspaceId, connectionId);
    throw new AppError('meta_token_expired');
  }

  const token = await loadToken(ctx.svc, deps, workspaceId, {
    id: connectionId,
    expiresAt: connection.expiresAtDate,
  });

  let checks: HealthCheckItem[] | null = null;
  let hasAdAccount = false;
  let hasPage = false;
  let needsAccountChoice = false;
  let checkedAccount: HealthCheckView['ad_account'] = null;
  let checkedPage: HealthCheckView['page'] = null;
  try {
    const [accounts, pages, grants] = await Promise.all([
      deps.connector.listAdAccounts(token),
      deps.connector.listPages(token),
      readGrants(deps.connector, token),
    ]);
    const plan = await pagePlanOf(ctx.svc, workspaceId);
    await syncMetaAssets(ctx.svc, {
      workspaceId,
      connectionId,
      accounts,
      pages,
      maxPages: plan.maxPages,
      pagesComplete: canConcludePagesLost(grants),
      accountsComplete: canConcludeAccountsGone(grants),
      now: ctx.now(),
    });

    const adRows = unwrap(
      await ctx.svc
        .from('ad_accounts')
        .select('id, meta_ad_account_id, is_active, name')
        .eq('workspace_id', workspaceId)
        .eq('meta_connection_id', connectionId)
        .order('meta_ad_account_id', { ascending: true }),
    );
    const pageRows = unwrap(
      await ctx.svc
        .from('pages')
        .select('id, meta_page_id, active, name')
        .eq('workspace_id', workspaceId)
        .order('meta_page_id', { ascending: true }),
    );
    const listedPages = new Set(pages.map((p) => p.id));
    // Aucun compte choisi : on n'en vérifie aucun, même s'il est le seul (décision du 29/12/2026 : Pubeka ne prend jamais un compte à la
    // place du client après le premier choix) ; le bilan demande de choisir.
    const adAccount = adRows.find((a) => a.is_active);
    needsAccountChoice = adAccount === undefined && adRows.length > 0;
    const page =
      pageRows.find((p) => p.active && listedPages.has(p.meta_page_id)) ??
      pageRows.find((p) => listedPages.has(p.meta_page_id));
    hasAdAccount = adAccount !== undefined;
    hasPage = page !== undefined;
    checkedAccount =
      adAccount === undefined
        ? null
        : { name: adAccount.name, meta_ad_account_id: adAccount.meta_ad_account_id };
    checkedPage = page === undefined ? null : { name: page.name };

    if ((adAccount !== undefined || needsAccountChoice) && page !== undefined) {
      checks = await deps.connector.healthCheck(
        token,
        adAccount === undefined ? null : adAccount.meta_ad_account_id,
        page.meta_page_id,
      );
      // Aucun compte vérifié : aucun « moyen de paiement » n'est écrit pour un compte. Illisible : null (inconnu), jamais « absent ».
      if (adAccount !== undefined) {
        check(
          await ctx.svc
            .from('ad_accounts')
            .update({
              has_payment_method: unknownOf(checks, 'payment_method')
                ? null
                : okOf(checks, 'payment_method'),
            })
            .eq('workspace_id', workspaceId)
            .eq('id', adAccount.id),
        );
      }
      await writeLinks(ctx, page.id, linksOfChecks(checks, page.meta_page_id));
      // Les autres Pages actives gardent elles aussi des informations à jour (le bilan affiché reste celui de la Page contrôlée).
      await refreshOtherPages(
        ctx,
        deps,
        token,
        pageRows.filter((p) => p.active && p.id !== page.id && listedPages.has(p.meta_page_id)),
      );
    }
  } catch (error) {
    if (error instanceof AppError && error.code === 'meta_token_expired') {
      await markExpired(ctx.svc, workspaceId, connectionId);
    }
    throw error;
  }

  const result: HealthCheckView = {
    checked_at: ctx.now().toISOString(),
    items: buildHealthItems({ hasAdAccount, hasPage, checks, needsAccountChoice }),
    ad_account: checkedAccount,
    page: checkedPage,
  };
  check(
    await ctx.svc
      .from('meta_connections')
      .update({ last_health_check: healthToJson(result) })
      .eq('workspace_id', workspaceId)
      .eq('id', connectionId),
  );
  return result;
}
