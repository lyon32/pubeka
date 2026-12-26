// GET /workspaces/{ws}/credits/balance : le solde total, visible de tout membre (le détail par catégorie reste au propriétaire).
import { creditBalances } from '@pubeka/db';
import type { MemberCtx } from '../context';

export async function getCreditBalance(ctx: MemberCtx): Promise<{ credits: number }> {
  return { credits: (await creditBalances(ctx.svc, ctx.workspace.id)).total };
}
