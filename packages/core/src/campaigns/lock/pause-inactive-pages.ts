// Pause des publicités des Pages NON GARDÉES (migration 0035, décision du 28/12/2026 : remplace EC-CAMP-03 et EC-CAMP-09 « elle continue chez
// Meta »). Même moteur que le verrouillage (`pauseWorkspaceCampaigns`) : Meta d'abord et CONFIRMÉ, jamais « en pause » sans confirmation,
// jamais de reprise. Deux déclencheurs, la tâche est le filet de sécurité :
//  - tout de suite, après un changement de Page (`PUT /pages/active`, `PATCH /pages/{id}`) : au plus un lot, sans jamais faire échouer la route ;
//  - la tâche planifiée `campaign.lock-pause` : toute publicité vivante dont la Page est inactive, qu'un paiement (baisse de formule) ou une
//    coupure du serveur ait laissée de côté. L'état se déduit des lignes (campagne vivante + Page inactive) : aucun travail à ne pas perdre.
// EC-META-03 (Page retirée du portefeuille chez Meta) : la Page est déjà inactive chez nous ; ses publicités vivantes reçoivent AUSSI la pause
// (essai sans danger : un échec chez Meta ne marque rien et suit le recul des échecs).
import { AppError } from '@pubeka/contracts';
import { unwrap } from '@pubeka/db';
import type { PlatformToken } from '@pubeka/platforms';
import { createLogger } from '@pubeka/shared';
import type { ServiceCtx } from '../../context';
import { ACTION_BATCH } from './lock-actions';
import type { LockPauseReport } from './lock-pause-sweep';
import { pauseWorkspaceCampaigns, type LockPauseDeps, type PauseBudget } from './pause-workspace';

const logger = createLogger({ base: { module: 'pause-inactive-pages' } });

/** Espaces examinés au plus par passage de la tâche. */
export const INACTIVE_PAGES_WORKSPACES_PER_PASS = 50;
/** Campagnes mises en pause au plus par passage (chacune coûte un ordre et une relecture chez Meta : EC-META-10). */
export const INACTIVE_PAGES_CAMPAIGNS_PER_PASS = 100;

export interface InactivePagesPause {
  paused: number;
  /** Il en reste (Meta en échec, limite de débit, lot plein, ou erreur interne) : la tâche planifiée les reprend. */
  pending: boolean;
}

/** Tout de suite après un changement de Page. Ne lève jamais : la Page a déjà changé, la tâche rattrape le reste. */
export async function pauseInactivePageCampaigns(
  ctx: ServiceCtx,
  deps: LockPauseDeps,
  workspaceId: string,
): Promise<InactivePagesPause> {
  try {
    const report = await pauseWorkspaceCampaigns(ctx, deps, workspaceId, {
      source: 'user',
      reason: null,
      pages: 'inactive',
      budget: { left: ACTION_BATCH },
    });
    return {
      paused: report.paused,
      pending: report.failed.length > 0 || report.budget_exhausted || report.rate_limited,
    };
  } catch (error) {
    logger.error('Pause des Pages non gardées non faite, la tâche planifiée la reprendra', {
      workspaceId,
      err: error,
    });
    return { paused: 0, pending: true };
  }
}

/** Espaces ayant une publicité vivante sur une Page inactive (hors recul des échecs). */
async function workspacesToPause(ctx: ServiceCtx, limit: number): Promise<string[]> {
  const now = ctx.now().toISOString();
  const rows = unwrap<{ workspace_id: string }[]>(
    await ctx.svc
      .from('campaigns')
      .select('workspace_id, pages!inner(active)')
      .in('status', ['in_review', 'active', 'error'])
      .not('meta_campaign_id', 'is', null)
      .eq('pages.active', false)
      .or(`lock_pause_retry_at.is.null,lock_pause_retry_at.lte.${now}`)
      .limit(500),
  );
  return [...new Set(rows.map((row) => row.workspace_id))].slice(0, limit);
}

/** Passe de la tâche planifiée : met en pause les publicités vivantes des Pages inactives, tous espaces. Rejouable sans double effet. */
export async function pauseInactivePageWorkspaces(
  ctx: ServiceCtx,
  deps: LockPauseDeps,
  options: { campaignBudget?: number } = {},
): Promise<LockPauseReport> {
  const listed = await workspacesToPause(ctx, INACTIVE_PAGES_WORKSPACES_PER_PASS);
  const report: LockPauseReport = {
    workspaces: listed.length,
    not_locked: 0,
    paused: 0,
    failed: [],
    rate_limited: false,
    budget_exhausted: false,
  };
  const budget: PauseBudget = {
    left: options.campaignBudget ?? INACTIVE_PAGES_CAMPAIGNS_PER_PASS,
  };
  const tokens = new Map<string, Promise<PlatformToken>>();
  for (const workspaceId of listed) {
    if (budget.left <= 0) {
      report.budget_exhausted = true;
      break;
    }
    try {
      const one = await pauseWorkspaceCampaigns(
        ctx,
        deps,
        workspaceId,
        { source: 'poll', reason: null, pages: 'inactive', budget },
        tokens,
      );
      report.paused += one.paused;
      for (const failed of one.failed) report.failed.push({ ...failed, workspace_id: workspaceId });
      if (one.budget_exhausted) report.budget_exhausted = true;
      if (one.rate_limited) report.rate_limited = true;
      if (one.app_limited) break;
    } catch (error) {
      const code = error instanceof AppError ? error.code : 'internal_error';
      report.failed.push({ campaign_id: '', name: '', code, workspace_id: workspaceId });
      logger.error('Espace non traité', { workspaceId, code, err: error });
    }
  }
  return report;
}
