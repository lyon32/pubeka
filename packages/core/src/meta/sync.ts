// Enregistre chez Pubeka ce que Meta a renvoyé : comptes publicitaires et Pages (APPFLOW §6.2).
// Relançable sans double effet (upsert par identifiant Meta). Ce que le client a choisi (Page
// active, compte actif, langue et ton des pubs) n'est jamais écrasé par une relecture.
import { check, unwrap, type ServiceClient } from '@pubeka/db';
import type {
  PlatformAdAccount,
  PlatformConnector,
  PlatformPage,
  PlatformToken,
} from '@pubeka/platforms';

const AD_ACCOUNT_ID = /^act_[0-9]{5,25}$/;
const PAGE_ID = /^[0-9]{5,25}$/;

export interface SyncInput {
  workspaceId: string;
  connectionId: string;
  accounts: readonly PlatformAdAccount[];
  pages: readonly PlatformPage[];
  /** Limite de Pages de la formule : sert à activer d'office l'unique Page d'un espace qui n'en connaissait aucune. */
  maxPages: number;
  /**
   * La liste des Pages est COMPLÈTE (le connecteur suit toute la pagination ou échoue). Seule une liste complète permet de dire qu'une
   * Page est perdue ; jamais sur une erreur, un jeton expiré ou une liste partielle (EC-META-03).
   */
  pagesComplete: boolean;
  /** Idem pour les comptes publicitaires : sans cela, aucun compte connu n'est supprimé ni désactivé (il bloquerait la publication). */
  accountsComplete: boolean;
  now: Date;
}

/**
 * Une liste de Pages ne prouve une perte que si la personne a accordé `pages_show_list` : sans elle, `me/accounts` peut rendre une liste
 * vide SANS erreur. Une Page non cochée à la reconnexion (accès granulaire) est, elle, rendue en moins avec l'autorisation accordée :
 * inutilisable jusqu'à une reconnexion, donc perdue. Autorisations inconnues (lecture en échec) : aucune décision.
 * Documentation : https://developers.facebook.com/docs/graph-api/reference/user/accounts/ et .../reference/debug_token/ (`scopes`,
 * `granular_scopes`).
 */
export function canConcludePagesLost(granted: readonly string[] | null): boolean {
  return granted?.includes('pages_show_list') === true;
}

/** Même règle pour les comptes publicitaires : `me/adaccounts` demande `ads_read` ou `ads_management`. */
export function canConcludeAccountsGone(granted: readonly string[] | null): boolean {
  return granted !== null && (granted.includes('ads_read') || granted.includes('ads_management'));
}

/** Autorisations accordées au jeton, ou `null` si Meta ne les donne pas : jamais une raison de conclure à une perte. */
export async function readGrants(
  connector: Pick<PlatformConnector, 'listGrantedPermissions'>,
  token: PlatformToken,
): Promise<string[] | null> {
  try {
    return await connector.listGrantedPermissions(token);
  } catch {
    return null;
  }
}

/** Un seul compte ou une seule Page : on la choisit pour le client (il pourra changer). Pour un compte : la première fois seulement. */
function onlyOne<T>(items: readonly T[]): T | undefined {
  return items.length === 1 ? items[0] : undefined;
}

async function removeStaleAccounts(
  svc: ServiceClient,
  input: SyncInput,
  listed: readonly PlatformAdAccount[],
): Promise<void> {
  const { workspaceId, connectionId } = input;
  // Comptes qui ne sont plus renvoyés par Meta (liste complète et concluante seulement) : supprimés s'ils ne servent à aucune campagne,
  // sinon seulement désactivés (l'historique des campagnes est conservé).
  const known = unwrap(
    await svc
      .from('ad_accounts')
      .select('id, meta_ad_account_id')
      .eq('workspace_id', workspaceId)
      .eq('meta_connection_id', connectionId),
  );
  const listedIds = new Set(listed.map((a) => a.id));
  const stale = known.filter((a) => !listedIds.has(a.meta_ad_account_id)).map((a) => a.id);
  if (stale.length > 0) {
    const used = new Set(
      unwrap(
        await svc
          .from('campaigns')
          .select('ad_account_id')
          .eq('workspace_id', workspaceId)
          .in('ad_account_id', stale),
      ).map((c) => c.ad_account_id),
    );
    const removable = stale.filter((id) => !used.has(id));
    const kept = stale.filter((id) => used.has(id));
    if (removable.length > 0) {
      check(
        await svc.from('ad_accounts').delete().eq('workspace_id', workspaceId).in('id', removable),
      );
    }
    if (kept.length > 0) {
      check(
        await svc
          .from('ad_accounts')
          .update({ is_active: false })
          .eq('workspace_id', workspaceId)
          .in('id', kept),
      );
    }
  }
}

async function syncAdAccounts(svc: ServiceClient, input: SyncInput): Promise<void> {
  const { workspaceId, connectionId } = input;
  const listed = input.accounts.filter((a) => AD_ACCOUNT_ID.test(a.id));
  // « Première fois » : cette synchronisation est la première à rendre un compte à cet espace. Le marqueur est posé d'un seul geste
  // (`where ad_account_known_at is null`) : deux synchronisations en même temps ne peuvent pas toutes deux se croire les premières. Il
  // survit à la suppression d'un compte disparu (sans lui, l'espace semblerait neuf et un compte seul serait choisi en silence).
  let firstTime = false;
  if (listed.length > 0) {
    check(
      await svc.from('ad_accounts').upsert(
        listed.map((a) => ({
          workspace_id: workspaceId,
          meta_connection_id: connectionId,
          meta_ad_account_id: a.id,
          name: a.name.slice(0, 200),
          currency: a.currency !== null && /^[A-Z]{3}$/.test(a.currency) ? a.currency : null,
        })),
        { onConflict: 'workspace_id,meta_ad_account_id' },
      ),
    );
    firstTime =
      unwrap(
        await svc
          .from('workspaces')
          .update({ ad_account_known_at: input.now.toISOString() })
          .eq('id', workspaceId)
          .is('ad_account_known_at', null)
          .select('id'),
      ).length > 0;
  }

  if (input.accountsComplete) await removeStaleAccounts(svc, input, listed);

  const active = unwrap(
    await svc
      .from('ad_accounts')
      .select('id')
      .eq('workspace_id', workspaceId)
      .eq('is_active', true),
  );
  // Choisi d'office SEULEMENT la première fois et seulement s'il n'y a qu'un compte utilisable. Ensuite, un compte actif qui disparaît
  // laisse l'espace sans compte actif : le client choisit lui-même (décision du 29/12/2026), Pubeka n'en prend jamais un autre.
  if (firstTime && active.length === 0) {
    const usable = listed.filter((a) => a.usable);
    const choice = onlyOne(usable);
    const row =
      choice === undefined
        ? undefined
        : unwrap<{ id: string } | null>(
            await svc
              .from('ad_accounts')
              .select('id')
              .eq('workspace_id', workspaceId)
              .eq('meta_ad_account_id', choice.id)
              .maybeSingle(),
          );
    if (row !== undefined && row !== null) {
      check(await svc.rpc('set_active_ad_account', { ws: workspaceId, p_id: row.id }));
    }
  }
}

async function syncPages(svc: ServiceClient, input: SyncInput): Promise<void> {
  const { workspaceId } = input;
  const listed = input.pages.filter((p) => PAGE_ID.test(p.id));
  // Activation d'office : seulement au tout premier choix, quand l'espace ne connaissait AUCUNE Page (même perdue) avant cette
  // synchronisation. Une Page déjà connue (retrouvée, désactivée par le client ou par sa formule) n'est jamais activée par une synchronisation.
  const canAutoActivate = onlyOne(listed) !== undefined && input.maxPages >= 1;
  const firstEver = canAutoActivate
    ? unwrap(await svc.from('pages').select('id').eq('workspace_id', workspaceId)).length === 0
    : false;
  if (listed.length > 0) {
    check(
      await svc.from('pages').upsert(
        listed.map((p) => ({
          workspace_id: workspaceId,
          meta_page_id: p.id,
          name: p.name.slice(0, 200),
          // Droit de publicité tel que Meta le dit ; `tasks` absent = inconnu (null), jamais « sans droit ».
          can_advertise: p.canAdvertise ?? null,
        })),
        { onConflict: 'workspace_id,meta_page_id' },
      ),
    );
  }

  // Page retirée du portefeuille ou droits perdus (EC-META-03), liste complète : marquée perdue (affichée, grisée, jamais choisie) et
  // désactivée (elle libère sa place ; ses pubs sont mises en pause par la tâche). Campagnes conservées. Retrouvée : redevient normale.
  const rows = unwrap(
    await svc
      .from('pages')
      .select('id, meta_page_id, active, lost_at')
      .eq('workspace_id', workspaceId),
  );
  const listedIds = new Set(listed.map((p) => p.id));
  const missing = input.pagesComplete ? rows.filter((p) => !listedIds.has(p.meta_page_id)) : [];
  const newlyLost = missing.filter((p) => typeof p.lost_at !== 'string').map((p) => p.id);
  if (newlyLost.length > 0) {
    check(
      await svc
        .from('pages')
        .update({ active: false, lost_at: input.now.toISOString() })
        .eq('workspace_id', workspaceId)
        .in('id', newlyLost),
    );
  }
  const back = input.pagesComplete
    ? rows
        .filter((p) => typeof p.lost_at === 'string' && listedIds.has(p.meta_page_id))
        .map((p) => p.id)
    : [];
  if (back.length > 0) {
    check(
      await svc
        .from('pages')
        .update({ lost_at: null })
        .eq('workspace_id', workspaceId)
        .in('id', back),
    );
  }

  const stillActive = rows.some((p) => p.active && !newlyLost.includes(p.id));
  const only = onlyOne(listed);
  if (firstEver && !stillActive && only !== undefined) {
    const row = rows.find((p) => p.meta_page_id === only.id);
    if (row !== undefined) {
      check(
        await svc.rpc('set_page_active', {
          ws: workspaceId,
          p_page: row.id,
          want: true,
          max_pages: input.maxPages,
        }),
      );
    }
  }
}

export async function syncMetaAssets(svc: ServiceClient, input: SyncInput): Promise<void> {
  await syncAdAccounts(svc, input);
  await syncPages(svc, input);
}
