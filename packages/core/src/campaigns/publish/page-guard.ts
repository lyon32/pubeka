// La Page d'une campagne doit être dans la formule de l'espace (TR-PLA-08, EC-CAMP-03 et EC-CAMP-09). Une Page « active » est
// une Page comptée dans la limite de la formule (1 / 3 / 10) ; une Page non gardée est INACTIVE : elle ne peut plus publier, reprendre
// ni être modifiée, et ses publicités sont mises en pause (décision du 28/12/2026, migration 0035). Aucun délai d'attente : le client
// peut activer une autre Page tout de suite (`PUT /pages/active`).
// Choix manquant : un paiement a réussi alors que l'espace dépasse encore la limite de la formule (`choice_missing`). Tant que le
// propriétaire n'a pas choisi ses Pages et ses membres, rien ne publie : Pubeka ne choisit jamais à sa place.
import { AppError } from '@pubeka/contracts';
import { unwrap, type ServiceClient } from '@pubeka/db';
import { pageLost, pageNoAdsRight, upgradeTarget } from '../../meta/pages';
import { pagePlanOf } from '../../meta/plan';
import { countMembers, memberLimitOf } from '../../workspaces/plan-limits';

const CHOICE_REQUIRED = 'choice_required';

/**
 * Le choix de ce qu'on garde est fait. Seul le dernier paiement de formule qui a rendu `choice_missing` (pas de choix exploitable à la
 * confirmation) bloque, et seulement tant que l'espace dépasse encore la formule : un espace au-dessus de la limite pour une autre raison
 * (don de l'administration…) n'est pas bloqué ici.
 */
async function assertChoiceDone(scope: { svc: ServiceClient; workspaceId: string }): Promise<void> {
  const last = unwrap(
    await scope.svc
      .from('payments')
      .select('pages_outcome, members_outcome')
      .eq('workspace_id', scope.workspaceId)
      .eq('purpose', 'subscription')
      .eq('status', 'succeeded')
      .order('paid_at', { ascending: false })
      .limit(1),
  )[0];
  if (last === undefined) return;
  if (last.pages_outcome === 'choice_missing') {
    const plan = await pagePlanOf(scope.svc, scope.workspaceId);
    const pagesActive = unwrap(
      await scope.svc
        .from('pages')
        .select('id')
        .eq('workspace_id', scope.workspaceId)
        .eq('active', true),
    ).length;
    if (pagesActive > plan.maxPages) {
      throw new AppError('page_limit_reached', {
        meta: { reason: CHOICE_REQUIRED, pages_active: pagesActive, pages_limit: plan.maxPages },
      });
    }
  }
  if (last.members_outcome === 'choice_missing') {
    const members = await countMembers(scope.svc, scope.workspaceId);
    const membersLimit = await memberLimitOf(scope.svc, scope.workspaceId);
    if (members > membersLimit) {
      throw new AppError('member_limit_reached', {
        meta: { reason: CHOICE_REQUIRED, members, members_limit: membersLimit },
      });
    }
  }
}

/**
 * EC-CAMP-03 et EC-CAMP-09 : la Page doit être dans la formule (active), et le choix des Pages et des membres doit être fait.
 * EC-META-03 : une Page perdue chez Meta est refusée d'abord (409 `page_lost`) : elle est aussi inactive, mais ce n'est pas une affaire de formule.
 */
export async function assertPageInPlan(
  scope: { svc: ServiceClient; workspaceId: string },
  page: { active: boolean; lost: boolean } | null,
  pageId: string | null,
): Promise<void> {
  if (pageId === null || page === null) {
    throw new AppError('validation_failed', {
      errors: [
        { field: 'page_id', code: 'required', message: 'Choisis la Page qui publiera cette pub.' },
      ],
    });
  }
  if (page.lost) throw pageLost();
  if (!page.active) {
    const plan = await pagePlanOf(scope.svc, scope.workspaceId);
    const upgradeTo = upgradeTarget(plan.plan);
    throw new AppError('page_limit_reached', {
      meta: {
        pages_limit: plan.maxPages,
        ...(upgradeTo === null ? {} : { upgrade_to: upgradeTo }),
      },
    });
  }
  await assertChoiceDone(scope);
}

/**
 * EC-META-06 : l'utilisateur doit avoir le droit de faire de la publicité avec la Page (`tasks` de Meta). Seul `false` bloque ; inconnu
 * (`null`) ne bloque jamais. Appelé à la publication seulement : une Page active qui perd ce droit n'est ni mise en pause ni désactivée,
 * sa prochaine publication est refusée. Ce n'est pas la Page qui paie la publicité, c'est le compte publicitaire.
 */
export function assertPageCanAdvertise(page: { canAdvertise: boolean | null } | null): void {
  if (page?.canAdvertise === false) throw pageNoAdsRight();
}
