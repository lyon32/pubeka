// Connexion Meta (APPFLOW §6.1, API_SPEC §14) : démarrer, recevoir le retour de Facebook, lister,
// déconnecter. Droits : propriétaire seulement pour connecter et déconnecter (SECURITY_NOTES §2.3) ;
// tous les membres voient les connexions, jamais le jeton.
import { AppError, type ErrorCode } from '@pubeka/contracts';
import { check, one, unwrap } from '@pubeka/db';
import { LIVE_STATUSES } from '../campaigns/lock/pause-workspace';
import type { PlatformAdAccount, PlatformPage } from '@pubeka/platforms';
import type { Ctx, MemberCtx, MemberRole, WorkspaceAccess } from '../context';
import { loadWorkspaceAccess } from '../workspaces/access';
import { assertRole, assertWritable } from '../workspaces/guards';
import type { MetaDeps } from './deps';
import { consumeOAuthState, createOAuthState, readOAuthState, type ReturnTo } from './oauth-state';
import { pagePlanOf } from './plan';
import { canConcludeAccountsGone, canConcludePagesLost, readGrants, syncMetaAssets } from './sync';
import { sealToken } from './token';
import {
  effectiveStatus,
  toConnectionView,
  type ConnectionRow,
  type MetaConnectionView,
} from './view';

/** Erreurs renvoyées par le connecteur quand Meta refuse ou ne répond pas. */
const META_FAILURES: readonly ErrorCode[] = [
  'meta_error',
  'meta_token_expired',
  'meta_payment_method_missing',
];

const CONNECTION_COLUMNS = 'id, token_type, status, expires_at, business_id, last_health_check';

export interface StartConnectInput {
  return_to?: ReturnTo | undefined;
}

/** `POST {ws}/meta/connect` : l'adresse de la fenêtre Facebook, avec un `state` signé. */
export function startMetaConnect(
  ctx: MemberCtx,
  input: StartConnectInput,
  deps: MetaDeps,
): { authorize_url: string } {
  assertRole(ctx, ['owner']);
  assertWritable(ctx);
  const state = createOAuthState(deps.state, {
    userId: ctx.user.id,
    workspaceId: ctx.workspace.id,
    nonce: deps.newNonce(),
    returnTo: input.return_to ?? 'settings',
    now: ctx.now(),
  });
  return { authorize_url: deps.connector.authorizeUrl(state, deps.redirectUri) };
}

export type CallbackFailure = 'denied' | 'state' | 'forbidden' | 'meta';

export interface CallbackInput {
  /** Absent quand Meta refuse avant l'écran d'accord : la connexion est alors refusée telle quelle. */
  state?: string | undefined;
  code?: string | undefined;
  /** Présent quand l'utilisateur a refusé ou fermé la fenêtre (`error=access_denied`). */
  error?: string | undefined;
  /** Meta a renvoyé un `error_code` (ex. fonction indisponible), sans `state`. */
  metaRefused?: boolean | undefined;
}

const RETURN_PATH: Record<ReturnTo, string> = {
  onboarding: '/bienvenue/meta',
  settings: '/reglages/comptes-meta',
};

function destination(returnTo: ReturnTo, failure: CallbackFailure | null): string {
  const base = RETURN_PATH[returnTo];
  return failure === null ? `${base}?meta=connected` : `${base}?meta=error&reason=${failure}`;
}

async function callerMembership(
  ctx: Ctx,
  workspaceId: string,
): Promise<{ role: MemberRole; access: WorkspaceAccess } | null> {
  const member = unwrap<{ role: MemberRole } | null>(
    await ctx.db
      .from('workspace_members')
      .select('role')
      .eq('workspace_id', workspaceId)
      .eq('profile_id', ctx.user.id)
      .maybeSingle(),
  );
  if (member === null) return null;
  const access = await loadWorkspaceAccess(ctx.db, ctx.svc, workspaceId, ctx.now());
  return access === null ? null : { role: member.role, access };
}

/**
 * `GET /meta/callback` : vérifie le `state`, échange le code, chiffre et enregistre le jeton, puis
 * les comptes publicitaires et les Pages. Renvoie toujours une adresse de redirection : un refus
 * ou un échec devient « La connexion n'a pas abouti » (APPFLOW §6.1), pas une page d'erreur.
 */
export async function completeMetaConnect(
  ctx: Ctx,
  input: CallbackInput,
  deps: MetaDeps,
): Promise<{ location: string }> {
  const fallback: ReturnTo = 'settings';
  if (input.state === undefined) {
    // Sans `state` : aucun échange, aucune écriture. Refus de Meta → message « Meta », sinon `state`.
    const refused = input.metaRefused === true && input.code === undefined;
    return { location: destination(fallback, refused ? 'meta' : 'state') };
  }
  const payload = readOAuthState(deps.state, input.state, ctx.now());
  // Le `state` doit avoir été créé pour CETTE session : un état signé pour un autre utilisateur
  // (lien envoyé à la victime) est refusé.
  if (payload?.u !== ctx.user.id) {
    return { location: destination(fallback, 'state') };
  }
  const back = payload.r;
  // Usage unique : un `state` rejoué est refusé, même signé et non expiré.
  if (!(await consumeOAuthState(ctx.svc, payload.n))) {
    return { location: destination(back, 'state') };
  }
  const membership = await callerMembership(ctx, payload.w);
  // Propriétaire et espace modifiable, comme pour `POST meta/connect` (lecture seule : refusé).
  if (membership?.role !== 'owner' || membership.access !== 'active') {
    return { location: destination(back, 'forbidden') };
  }
  if (input.error !== undefined || input.code === undefined || input.code === '') {
    return { location: destination(back, 'denied') };
  }

  try {
    const token = await deps.connector.exchangeCode(input.code, deps.redirectUri);
    const [accounts, pages, grants] = await Promise.all([
      deps.connector.listAdAccounts(token),
      deps.connector.listPages(token),
      readGrants(deps.connector, token),
    ]);
    const { sealed, keyId } = sealToken(deps, token.accessToken);
    const connectionId = unwrap(
      await ctx.svc.rpc('upsert_meta_connection', {
        ws: payload.w,
        p_token_type: 'user',
        p_sealed: sealed,
        p_key_id: keyId,
        ...(token.expiresAt === null ? {} : { p_expires_at: token.expiresAt.toISOString() }),
      }),
    );
    await recordAssets(ctx, payload.w, connectionId, accounts, pages, grants);
    return { location: destination(back, null) };
  } catch (error) {
    // Erreur de Meta (code refusé, jeton rejeté, panne) : message neutre à l'écran ; la cause
    // est dans `AppError.cause` pour les journaux.
    if (error instanceof AppError && META_FAILURES.includes(error.code)) {
      return { location: destination(back, 'meta') };
    }
    throw error;
  }
}

async function recordAssets(
  ctx: Ctx,
  workspaceId: string,
  connectionId: string,
  accounts: readonly PlatformAdAccount[],
  pages: readonly PlatformPage[],
  grants: readonly string[] | null,
): Promise<void> {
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
}

/** `GET {ws}/meta/connections` : sans jeton, avec l'état « bientôt expiré » calculé. */
export async function listMetaConnections(ctx: MemberCtx): Promise<MetaConnectionView[]> {
  const rows = unwrap(
    await ctx.db
      .from('meta_connections')
      .select(CONNECTION_COLUMNS)
      .eq('workspace_id', ctx.workspace.id)
      .order('created_at', { ascending: true }),
  );
  return rows.map((row) => toConnectionView(row, ctx.now()));
}

/** Une connexion de cet espace ; `not_found` pour une autre (jamais 403, API_SPEC §2.2). */
export async function getMetaConnection(
  ctx: MemberCtx,
  connectionId: string,
): Promise<MetaConnectionView & { expiresAtDate: Date | null }> {
  const row = one<ConnectionRow>(
    await ctx.db
      .from('meta_connections')
      .select(CONNECTION_COLUMNS)
      .eq('workspace_id', ctx.workspace.id)
      .eq('id', connectionId)
      .maybeSingle(),
  );
  return {
    ...toConnectionView(row, ctx.now()),
    expiresAtDate: row.expires_at === null ? null : new Date(row.expires_at),
  };
}

/** Publicités de l'espace publiées par cette connexion (via son compte publicitaire) qui peuvent encore diffuser, ou sont en cours de publication. */
async function liveCampaignsOf(ctx: MemberCtx, connectionId: string): Promise<number> {
  const accounts = unwrap(
    await ctx.svc
      .from('ad_accounts')
      .select('id')
      .eq('workspace_id', ctx.workspace.id)
      .eq('meta_connection_id', connectionId),
  );
  if (accounts.length === 0) return 0;
  const rows = unwrap(
    await ctx.svc
      .from('campaigns')
      .select('status, meta_campaign_id')
      .eq('workspace_id', ctx.workspace.id)
      .in(
        'ad_account_id',
        accounts.map((account) => account.id),
      )
      .in('status', [...LIVE_STATUSES, 'publishing']),
  );
  // Comme la pause d'espace : une campagne en erreur sans identifiant chez Meta n'existe pas chez Meta.
  return rows.filter((row) => row.status !== 'error' || row.meta_campaign_id !== null).length;
}

/**
 * `DELETE {ws}/meta/connections/{id}` : le jeton est effacé (avec la connexion) et les Pages sont désactivées.
 * Décision du 28/12/2026 : c'est le CLIENT qui met ses publicités en pause d'abord (`pause-all`), Pubeka ne le fait pas à sa place. Tant
 * qu'une publicité de cette connexion peut encore diffuser (ou se publie), refus `conflict` / `live_campaigns` avec leur nombre, rien n'est
 * effacé. Connexion déjà expirée ou retirée dans Facebook : Pubeka ne peut plus rien mettre en pause, le refus enfermerait le client : la
 * déconnexion passe et rend `live_campaigns_left` (l'écran renvoie vers le Gestionnaire de publicités de Meta).
 * Garanti : une publicité vue vivante ou en cours de publication au moment du contrôle bloque. Non garanti : une publication acceptée dans
 * l'intervalle entre le contrôle et l'effacement (quelques millisecondes ; sa tâche échoue faute de connexion si elle n'a pas encore
 * appelé Meta).
 */
export async function disconnectMeta(
  ctx: MemberCtx,
  connectionId: string,
): Promise<{ live_campaigns_left: number }> {
  assertRole(ctx, ['owner']);
  assertWritable(ctx);
  const connection = await getMetaConnection(ctx, connectionId);
  const live = await liveCampaignsOf(ctx, connectionId);
  const unusable = connection.status === 'expired' || connection.status === 'revoked';
  if (live > 0 && !unusable) {
    throw new AppError('conflict', { meta: { reason: 'live_campaigns', live_campaigns: live } });
  }
  check(
    await ctx.svc
      .from('meta_connections')
      .delete()
      .eq('workspace_id', ctx.workspace.id)
      .eq('id', connectionId),
  );
  check(
    await ctx.svc
      .from('pages')
      .update({ active: false })
      .eq('workspace_id', ctx.workspace.id)
      .eq('active', true),
  );
  return { live_campaigns_left: live };
}

export { effectiveStatus };
