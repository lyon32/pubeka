// POST /workspaces/{ws}/checkout : une session de paiement SasPay (S25, TR-SEC-05, EC-PAY-01, EC-PAY-02). Le propriétaire dit QUOI payer ;
// le prix est calculé par le serveur et recalculé par la base. SasPay ignore `Idempotency-Key` à la création : « une seule session en
// attente » est garantie par la base (`reserve_checkout`, sous le verrou de l'espace), jamais par un second essai.
//   created  → on crée la session chez SasPay UNE fois, puis on l'attache ; un résultat incertain n'est jamais relancé (502, la personne réessaie).
//   existing → même demande : on rend la session connue ; sans adresse (création interrompue), on en crée une, l'attache décide qui gagne.
//   replace  → une autre demande occupe la place : on relit d'abord (si SasPay dit « payée », on confirme au lieu de remplacer), puis on annule.
import { AppError } from '@pubeka/contracts';
import {
  attachCheckout,
  expirePayment,
  reserveCheckout,
  unwrap,
  type CheckoutReservation,
} from '@pubeka/db';
import type { MemberCtx } from '../context';
import { assertRole } from '../workspaces/guards';
import { pageLost } from '../meta/pages';
import { assertChoiceGiven } from './plan-choice';
import {
  checkoutAmount,
  refusedCheckout,
  type CheckoutAmount,
  type CheckoutRequest,
} from './checkout-amount';
import { onPaymentConfirmed, providerError } from './on-payment-confirmed';
import { PAYMENT_RETURN_PATH, type PaymentDeps } from './payment-deps';

export interface CheckoutView {
  payment_id: string;
  checkout_url: string;
  amount_xaf: number;
  expires_at: string | null;
}

export interface CreateCheckoutResult {
  /** Vrai : une session vient d'être créée (201). Faux : la demande existait déjà (200). */
  created: boolean;
  checkout: CheckoutView;
}

const SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000;

const PLAN_LABEL = { starter: 'Starter', pro: 'Pro', business: 'Business' } as const;

/** Libellé affiché sur la page SasPay et sur leur reçu : aucune donnée personnelle. */
function describe(quote: CheckoutAmount, locale: 'fr' | 'en'): string {
  const plan = quote.planCode === null ? '' : PLAN_LABEL[quote.planCode];
  if (quote.purpose === 'credits') {
    return locale === 'fr'
      ? `Pubeka : ${String(quote.creditsQty)} crédits`
      : `Pubeka: ${String(quote.creditsQty)} credits`;
  }
  if (quote.purpose === 'upgrade') {
    return locale === 'fr' ? `Pubeka : passage à ${plan}` : `Pubeka: upgrade to ${plan}`;
  }
  return locale === 'fr' ? `Pubeka ${plan}, un mois` : `Pubeka ${plan}, one month`;
}

/** SasPay exige un nom : celui du profil, sinon un libellé neutre. */
async function customerName(ctx: MemberCtx): Promise<string> {
  const rows = unwrap(
    await ctx.svc.from('profiles').select('first_name, last_name').eq('id', ctx.user.id).limit(1),
  );
  const name = [rows[0]?.first_name, rows[0]?.last_name]
    .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
    .join(' ');
  return name === '' ? 'Client Pubeka' : name;
}

function viewOf(
  reservation: CheckoutReservation,
  amountXaf: number,
  now: Date,
): CheckoutView | null {
  const { paymentId, checkoutUrl } = reservation;
  if (paymentId === null || checkoutUrl === null) return null;
  if (
    reservation.checkoutExpiresAt !== null &&
    Date.parse(reservation.checkoutExpiresAt) <= now.getTime()
  ) {
    throw refusedCheckout('checkout_expired');
  }
  return {
    payment_id: paymentId,
    checkout_url: checkoutUrl,
    amount_xaf: amountXaf,
    expires_at: reservation.checkoutExpiresAt,
  };
}

/** Refus de la base → code de la liste fermée d'API_SPEC §4 (`meta.reason` précise le motif métier). */
function refusal(reason: string | null): AppError {
  switch (reason) {
    case 'workspace_not_found':
      return new AppError('not_found');
    case 'key_conflict':
      return new AppError('idempotency_key_reused');
    case 'invalid_plan':
      return new AppError('validation_failed', {
        errors: [{ field: 'plan_code', code: 'invalid_plan', message: 'Formule invalide' }],
      });
    case 'invalid_credits':
      return new AppError('validation_failed', {
        errors: [{ field: 'credits_qty', code: 'invalid_credits', message: 'Quantité invalide' }],
      });
    case 'invalid_pages':
      return new AppError('validation_failed', {
        errors: [
          { field: 'keep_page_ids', code: 'invalid_pages', message: 'Pages gardées invalides' },
        ],
      });
    case 'page_lost':
      return pageLost();
    case 'invalid_members':
      return new AppError('validation_failed', {
        errors: [
          {
            field: 'keep_member_ids',
            code: 'invalid_members',
            message: 'Membres gardés invalides',
          },
        ],
      });
    case 'period_in_progress':
    case 'upgrade_period_too_long':
    case 'no_subscription':
    case 'not_higher_plan':
      return refusedCheckout(reason);
    case null:
    default:
      // `amount_mismatch` : le serveur et la base ne calculent pas le même prix, c'est un défaut à corriger, jamais une faute du client.
      return new AppError('internal_error');
  }
}

/** La place est prise par une autre demande : la rendre libre (confirmer si payée, annuler sinon), sans jamais perdre un paiement. */
async function freeReplaced(
  ctx: MemberCtx,
  deps: PaymentDeps,
  old: CheckoutReservation,
): Promise<void> {
  const paymentId = old.paymentId;
  if (paymentId === null) throw new AppError('internal_error');
  const review = await onPaymentConfirmed(ctx, deps, paymentId);
  if (review.state === 'settled' || review.state === 'closed' || review.state === 'not_found')
    return;
  if (review.state === 'inconsistent') {
    throw new AppError('payment_provider_error', { meta: { reason: 'inconsistent' } });
  }
  // Un paiement mobile attend la validation du client : on ne coupe pas sous ses doigts.
  if (review.detail === 'in_progress') throw refusedCheckout('payment_in_progress');
  if (old.checkoutId !== null) {
    let cancelled: boolean;
    try {
      cancelled = (await deps.saspay.cancelCheckout(old.checkoutId)).cancelled;
    } catch (error) {
      throw providerError(error);
    }
    if (!cancelled) {
      // Payée, expirée ou annulée entre la lecture et l'annulation : on relit pour trancher, on ne remplace pas à l'aveugle.
      const again = await onPaymentConfirmed(ctx, deps, paymentId);
      if (again.state === 'settled' || again.state === 'closed') return;
      throw new AppError('payment_provider_error', { meta: { reason: 'uncertain' } });
    }
  }
  await expirePayment(ctx.svc, paymentId, ctx.now().toISOString());
}

export async function createCheckout(
  ctx: MemberCtx,
  deps: PaymentDeps,
  request: CheckoutRequest,
  idempotencyKey: string,
): Promise<CreateCheckoutResult> {
  assertRole(ctx, ['owner']);
  if (ctx.workspace.access === 'suspended') throw new AppError('workspace_suspended');
  const quote = await checkoutAmount(ctx, request);
  // Formule demandée qui permet moins de Pages ou de membres : le choix du propriétaire est exigé AVANT toute réservation.
  if (request.purpose === 'subscription') await assertChoiceGiven(ctx, request);
  const keep = request.purpose === 'subscription' ? request : null;
  const reserve = () =>
    reserveCheckout(ctx.svc, {
      workspaceId: ctx.workspace.id,
      purpose: quote.purpose,
      amountXaf: quote.amountXaf,
      idempotencyKey,
      at: ctx.now().toISOString(),
      ...(quote.planCode === null ? {} : { planCode: quote.planCode }),
      ...(quote.creditsQty === null ? {} : { creditsQty: quote.creditsQty }),
      ...(keep?.keep_page_ids === undefined ? {} : { keepPageIds: keep.keep_page_ids }),
      ...(keep?.keep_member_ids === undefined ? {} : { keepMemberIds: keep.keep_member_ids }),
    });

  let reservation = await reserve();
  if (reservation.outcome === 'replace') {
    await freeReplaced(ctx, deps, reservation);
    reservation = await reserve();
    if (reservation.outcome === 'replace') throw refusedCheckout('payment_in_progress');
  }
  if (reservation.outcome === 'refused') throw refusal(reservation.reason);
  const { paymentId } = reservation;
  if (paymentId === null) throw new AppError('internal_error');

  if (reservation.outcome === 'existing') {
    if (reservation.status !== 'pending') {
      throw new AppError('conflict', {
        meta: { reason: 'payment_not_pending', payment_status: reservation.status },
      });
    }
    const known = viewOf(reservation, quote.amountXaf, ctx.now());
    if (known !== null) return { created: false, checkout: known };
    // Création interrompue ou en cours : sans adresse, personne ne peut payer ; on ouvre la session, l'attache désigne la gagnante.
  }
  return openSession(ctx, deps, paymentId, quote, reserve);
}

async function openSession(
  ctx: MemberCtx,
  deps: PaymentDeps,
  paymentId: string,
  quote: CheckoutAmount,
  reserveAgain: () => Promise<CheckoutReservation>,
): Promise<CreateCheckoutResult> {
  const now = ctx.now();
  // Au plus 24 h, et une montée n'est jamais payable au-delà de la fin de l'abonnement.
  const expiresAt = new Date(
    Math.min(
      now.getTime() + SESSION_LIFETIME_MS,
      quote.periodEnd === null ? Number.POSITIVE_INFINITY : Date.parse(quote.periodEnd),
    ),
  );
  const name = await customerName(ctx);
  let session;
  try {
    // UNE tentative : un résultat incertain (délai, coupure) n'est jamais relancé ici, la personne réessaie.
    session = await deps.saspay.createCheckout({
      amountXaf: quote.amountXaf,
      description: describe(quote, ctx.user.locale),
      customerEmail: ctx.user.email,
      customerName: name,
      returnUrl: `${deps.appUrl}${PAYMENT_RETURN_PATH}?payment=${paymentId}`,
      expiresAt,
      paymentId,
    });
  } catch (error) {
    throw providerError(error);
  }
  const storedExpiry = session.expiresAt ?? expiresAt.toISOString();
  const attached = await attachCheckout(ctx.svc, {
    paymentId,
    checkoutId: session.checkoutId,
    checkoutUrl: session.checkoutUrl,
    expiresAt: storedExpiry,
  });
  if (attached) {
    return {
      created: true,
      checkout: {
        payment_id: paymentId,
        checkout_url: session.checkoutUrl,
        amount_xaf: quote.amountXaf,
        expires_at: storedExpiry,
      },
    };
  }
  // Une autre requête a attaché sa session, ou la demande n'est plus en attente : la nôtre ne sert à personne, on l'annule.
  await deps.saspay.cancelCheckout(session.checkoutId).catch(() => ({ cancelled: false }));
  const current = await reserveAgain();
  const winner =
    current.outcome === 'existing' && current.status === 'pending'
      ? viewOf(current, quote.amountXaf, now)
      : null;
  if (winner === null) {
    throw new AppError('conflict', { meta: { reason: 'payment_not_pending' } });
  }
  return { created: false, checkout: winner };
}
