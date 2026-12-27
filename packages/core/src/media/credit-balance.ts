// GET /workspaces/{ws}/credits/balance : le solde total, visible de tout membre (le détail par catégorie reste au propriétaire).
// S24 : les crédits du mois sont réglés (expirés puis attribués) avant la lecture, sinon un crédit échu serait encore compté.
import { creditBalances, settleWorkspaceCredits } from '@pubeka/db';
import type { MemberCtx } from '../context';

export async function getCreditBalance(ctx: MemberCtx): Promise<{ credits: number }> {
  await settleWorkspaceCredits(ctx.svc, ctx.workspace.id, ctx.now().toISOString());
  return { credits: (await creditBalances(ctx.svc, ctx.workspace.id)).total };
}
