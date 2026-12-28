// Choix avant de payer une formule plus petite (migration 0035, décision du 28/12/2026) : si l'espace a plus de Pages actives, ou plus de
// membres, que la formule VISÉE n'en permet, le propriétaire choisit ce qu'il garde. Pubeka ne choisit jamais à sa place : sans choix, la
// demande de paiement est refusée avant toute réservation (402, `meta` = de quoi afficher le choix).
import { AppError } from '@pubeka/contracts';
import { unwrap } from '@pubeka/db';
import type { MemberCtx, PlanCode } from '../context';
import { countMembers, limitsFor, planLimits } from '../workspaces/plan-limits';

export const CHOICE_REQUIRED = 'choice_required';

export async function assertChoiceGiven(
  ctx: MemberCtx,
  request: {
    plan_code: PlanCode;
    keep_page_ids?: readonly string[] | undefined;
    keep_member_ids?: readonly string[] | undefined;
  },
): Promise<void> {
  const target = limitsFor(await planLimits(ctx.svc), request.plan_code);
  const pagesActive = unwrap(
    await ctx.svc
      .from('pages')
      .select('id')
      .eq('workspace_id', ctx.workspace.id)
      .eq('active', true),
  ).length;
  const members = await countMembers(ctx.svc, ctx.workspace.id);
  const pagesMissing = pagesActive > target.max_pages && request.keep_page_ids === undefined;
  const membersMissing = members > target.max_members && request.keep_member_ids === undefined;
  if (!pagesMissing && !membersMissing) return;
  throw new AppError(pagesMissing ? 'page_limit_reached' : 'member_limit_reached', {
    meta: {
      reason: CHOICE_REQUIRED,
      pages_active: pagesActive,
      pages_limit: target.max_pages,
      members,
      members_limit: target.max_members,
      pages_choice_required: pagesMissing,
      members_choice_required: membersMissing,
    },
  });
}
