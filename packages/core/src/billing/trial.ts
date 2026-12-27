// POST /workspaces/{ws}/billing/trial : le propriétaire démarre son essai, une seule fois par compte (S24, EC-PAY-13). La règle vit dans la
// base (verrou sur le profil du propriétaire, `profiles.trial_used`) : cinq démarrages simultanés ne créent qu'un essai. Rejeu pendant
// l'essai : même réponse, sans second effet (aucun crédit de plus).
import { AppError } from '@pubeka/contracts';
import { startTrial } from '@pubeka/db';
import type { MemberCtx } from '../context';
import { assertRole } from '../workspaces/guards';
import { getBilling, type Billing } from './billing-view';

export async function startWorkspaceTrial(ctx: MemberCtx): Promise<Billing> {
  assertRole(ctx, ['owner']);
  const outcome = await startTrial(ctx.svc, {
    workspaceId: ctx.workspace.id,
    userId: ctx.user.id,
    at: ctx.now().toISOString(),
  });
  if (outcome === 'trial_already_used') throw new AppError('trial_already_used');
  // Le propriétaire est vérifié plus haut : `not_owner` ne peut venir que d'un transfert de propriété en cours de requête.
  if (outcome === 'not_owner') throw new AppError('role_insufficient');
  return getBilling(ctx);
}
