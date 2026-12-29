// Montant d'un paiement (S25, TR-SEC-05) : calculé ici, depuis la base, jamais depuis le navigateur ni un webhook. La base le recalcule
// et le compare une seconde fois (`reserve_checkout`, `amount_mismatch`). Tout est en entiers de francs CFA.
import { creditsAmountXaf, upgradeQuote } from '@pubeka/billing';
import { AppError } from '@pubeka/contracts';
import { billingSettings, unwrap } from '@pubeka/db';
import { z } from 'zod';
import type { PlanCode, ServiceCtx } from '../context';
import { listPlans } from '../public/public-info';

const planCode = z.enum(['starter', 'pro', 'business']);

/** Ce que le navigateur peut dire : l'objet du paiement et la formule ou la quantité. Jamais un prix ni des frais. */
export const checkoutRequestSchema = z.discriminatedUnion('purpose', [
  z.strictObject({
    purpose: z.literal('subscription'),
    plan_code: planCode,
    // Choix du propriétaire quand la formule visée permet moins de Pages ou de membres (jamais décidé par le serveur).
    keep_page_ids: z.array(z.uuid()).min(1).max(10).optional(),
    keep_member_ids: z.array(z.uuid()).max(100).optional(),
  }),
  z.strictObject({ purpose: z.literal('upgrade'), plan_code: planCode }),
  z.strictObject({
    purpose: z.literal('credits'),
    credits_qty: z.number().int().min(1).max(1000),
  }),
]);
export type CheckoutRequest = z.infer<typeof checkoutRequestSchema>;

export interface CheckoutAmount {
  purpose: CheckoutRequest['purpose'];
  planCode: PlanCode | null;
  creditsQty: number | null;
  amountXaf: number;
  /** Montée seulement : fin de l'abonnement en cours, que la session de paiement ne dépasse jamais. */
  periodEnd: string | null;
}

function invalid(field: string, code: string, message: string): AppError {
  return new AppError('validation_failed', { errors: [{ field, code, message }] });
}

export function refusedCheckout(reason: string): AppError {
  return new AppError('conflict', { meta: { reason } });
}

export async function checkoutAmount(
  ctx: ServiceCtx & { workspace: { id: string } },
  request: CheckoutRequest,
): Promise<CheckoutAmount> {
  if (request.purpose === 'credits') {
    const settings = await billingSettings(ctx.svc);
    return {
      purpose: 'credits',
      planCode: null,
      creditsQty: request.credits_qty,
      amountXaf: creditsAmountXaf(request.credits_qty, settings.creditPriceXaf),
      periodEnd: null,
    };
  }
  if (request.purpose === 'subscription') {
    const plans = await listPlans(ctx);
    const target = plans.find((p) => p.code === request.plan_code);
    if (target === undefined) throw invalid('plan_code', 'unknown_plan', 'Formule inconnue');
    return {
      purpose: 'subscription',
      planCode: target.code,
      creditsQty: null,
      amountXaf: target.price_xaf,
      periodEnd: null,
    };
  }
  // Montée : seulement depuis une formule PAYÉE en cours (l'essai n'en est pas une), vers une formule plus chère.
  const rows = unwrap(
    await ctx.svc
      .from('subscriptions')
      .select('plan_code, status, period_start, period_end')
      .eq('workspace_id', ctx.workspace.id)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(1),
  );
  const sub = rows[0];
  const now = ctx.now().getTime();
  const inProgress =
    sub !== undefined &&
    (sub.status === 'active' || sub.status === 'canceled') &&
    new Date(sub.period_start).getTime() <= now &&
    now < new Date(sub.period_end).getTime();
  if (!inProgress) throw refusedCheckout('no_subscription');
  const plans = await listPlans(ctx);
  const target = plans.find((p) => p.code === request.plan_code);
  if (target === undefined) throw invalid('plan_code', 'unknown_plan', 'Formule inconnue');
  const current = plans.find((p) => p.code === sub.plan_code);
  if (current === undefined) throw new AppError('internal_error');
  if (target.price_xaf <= current.price_xaf) throw refusedCheckout('not_higher_plan');
  const quote = upgradeQuote(current, target, { period_end: sub.period_end });
  return {
    purpose: 'upgrade',
    planCode: target.code,
    creditsQty: null,
    amountXaf: quote.amount_xaf,
    periodEnd: new Date(sub.period_end).toISOString(),
  };
}
