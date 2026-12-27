// Tâche planifiée des paiements (S25, `payments.sweep`, toutes les 5 minutes) : à elle seule elle ne laisse perdre aucun paiement, même si
// tous les webhooks se perdent (TR-PAY-05, EC-PAY-02, EC-PAY-12). Dans l'ordre :
//   1. les webhooks reçus mais pas traités (réception durable) ;
//   2. les paiements EN ATTENTE : relus chez SasPay ; sans session après un délai → expirés ; au bout de 24 h (ou de la fin de la session)
//      → ANNULÉS chez SasPay d'abord, puis expirés ; si l'annulation est refusée (déjà payée…), on relit au lieu d'expirer ;
//   3. les paiements FERMÉS (expirés, échoués) récents : de l'argent peut arriver après la fermeture, on relit 72 h (plus espacé après 36 h) ;
//   4. les reçus et alertes « non partis » (jamais marqués) : on les renvoie, avec la même clé d'idempotence.
// Un échec n'arrête pas les autres ; une limite de débit de SasPay (429) arrête les lectures de la passe. Le bilan ne contient que des
// nombres et des codes : jamais un identifiant, un e-mail ni un numéro de téléphone.
import { SaspayError } from '@pubeka/billing';
import { AppError } from '@pubeka/contracts';
import {
  expirePayment,
  finishSaspayWebhook,
  markPaymentChecked,
  paymentsToReview,
  saspayWebhooksToRetry,
  unwrap,
  type PaymentToReview,
} from '@pubeka/db';
import type { ServiceCtx } from '../context';
import { onPaymentConfirmed, providerError } from './on-payment-confirmed';
import type { ReviewDeps } from './payment-deps';
import { deliverPaymentNotice, reasonCode } from './payment-notices';
import {
  CANDIDATE_WINDOW_MS,
  resolveAndReview,
  SUCCESS_EVENT,
  SWEEP_CANDIDATES,
} from './saspay-webhook';

const MINUTE = 60_000;
const HOUR = 3_600_000;
/** Ce qui est plus récent est encore en cours de traitement par la requête qui l'a créé. */
export const MIN_AGE_MS = MINUTE;
/** Une ligne sans session SasPay depuis plus de 10 minutes : le serveur a planté avant `attachCheckout`. */
export const NO_SESSION_DELAY_MS = 10 * MINUTE;
/** Une session de paiement vit 24 h au plus. */
export const SESSION_LIFETIME_MS = 24 * HOUR;
export const CLOSED_SPACING_NEAR_MS = 30 * MINUTE;
export const CLOSED_SPACING_FAR_MS = 3 * HOUR;
/** Au-delà, un paiement fermé est relu moins souvent (la session est expirée depuis longtemps). */
export const CLOSED_NEAR_MS = 36 * HOUR;
/** Un webhook qui ne correspond à aucun paiement après autant de passes est abandonné (journal : un nombre, pas un identifiant). */
export const WEBHOOK_MAX_ATTEMPTS = 50;
/** Lots : au plus ~(40 + 20 + 20) relectures de 1 à 2 appels = bien moins que les 300 requêtes par minute de SasPay. */
export const PENDING_LIMIT = 30;
/** Pages de paiements en attente lues par passe (par identifiant, après le dernier vu) : un paiement qui échoue toujours ne bloque pas les suivants. */
export const PENDING_PAGES = 3;
export const CLOSED_LIMIT = 20;
export const WEBHOOK_LIMIT = 20;
export const NOTICE_LIMIT = 20;

export interface PaymentSweepReport {
  webhooks: number;
  webhooksAbandoned: number;
  reviewed: number;
  settled: number;
  closed: number;
  cancelled: number;
  expiredWithoutSession: number;
  closedReread: number;
  receipts: number;
  alerts: number;
  /** Une limite (de lot ou de débit SasPay) a interrompu la passe : la suivante continue. */
  more: boolean;
  /** Échecs par code d'erreur (jamais un identifiant ni un message). */
  failed: Record<string, number>;
}

function codeOf(error: unknown): string {
  if (error instanceof AppError) {
    const reason = error.opts.meta?.reason;
    return typeof reason === 'string' ? `${error.code}:${reason}` : error.code;
  }
  return 'internal_error';
}

function isRateLimited(error: unknown): boolean {
  return error instanceof AppError && error.opts.meta?.reason === 'rate_limited';
}

interface Run {
  ctx: ServiceCtx;
  deps: ReviewDeps;
  report: PaymentSweepReport;
  /** Faux dès que SasPay a dit « trop de requêtes » : plus aucune lecture pendant cette passe. */
  saspayOpen: boolean;
}

/** Lecture de `saspayOpen` hors du raisonnement de types (il change pendant les boucles). */
const isOpen = (run: Run): boolean => run.saspayOpen;

/** Exécute une opération ; un échec est compté, une limite de débit ferme les lectures. */
async function attempt(run: Run, operation: () => Promise<void>): Promise<void> {
  try {
    await operation();
  } catch (error) {
    const code = codeOf(error);
    run.report.failed[code] = (run.report.failed[code] ?? 0) + 1;
    if (isRateLimited(error)) {
      run.saspayOpen = false;
      run.report.more = true;
    }
  }
}

async function retryWebhooks(run: Run): Promise<void> {
  const { ctx, deps, report } = run;
  const rows = await saspayWebhooksToRetry(ctx.svc, {
    before: new Date(ctx.now().getTime() - 2 * MINUTE).toISOString(),
    limit: WEBHOOK_LIMIT,
  });
  report.more ||= rows.length === WEBHOOK_LIMIT;
  for (const row of rows) {
    if (!isOpen(run)) return;
    await attempt(run, async () => {
      const at = ctx.now().toISOString();
      if (row.event !== SUCCESS_EVENT) {
        await finishSaspayWebhook(ctx.svc, { id: row.id, ok: true, at });
        return;
      }
      try {
        const found = await resolveAndReview(
          ctx,
          deps,
          row.transactionId === null ? {} : { transactionId: row.transactionId },
          SWEEP_CANDIDATES,
        );
        if (found === 'processed') {
          report.webhooks += 1;
          await finishSaspayWebhook(ctx.svc, { id: row.id, ok: true, at });
        } else if (row.attempts + 1 >= WEBHOOK_MAX_ATTEMPTS) {
          report.webhooksAbandoned += 1;
          await finishSaspayWebhook(ctx.svc, { id: row.id, ok: true, at });
        } else {
          await finishSaspayWebhook(ctx.svc, { id: row.id, ok: false, at, error: 'no_candidate' });
        }
      } catch (error) {
        await finishSaspayWebhook(ctx.svc, { id: row.id, ok: false, at, error: codeOf(error) });
        throw error;
      }
    });
  }
}

async function reviewPending(run: Run): Promise<void> {
  const { ctx, report } = run;
  const now = ctx.now();
  const before = new Date(now.getTime() - MIN_AGE_MS).toISOString();
  let after: string | undefined;
  for (let page = 0; page < PENDING_PAGES && isOpen(run); page += 1) {
    const rows = await paymentsToReview(ctx.svc, {
      before,
      limit: PENDING_LIMIT,
      ...(after === undefined ? {} : { after }),
    });
    for (const row of rows) {
      if (!isOpen(run)) return;
      const failedBefore = Object.values(report.failed).reduce((sum, n) => sum + n, 0);
      await attempt(run, () => reviewOne(run, row, now));
      if (Object.values(report.failed).reduce((sum, n) => sum + n, 0) > failedBefore) {
        // Un paiement qui échoue (SasPay ne le connaît pas, panne…) est noté comme relu : il ne repasse pas en tête avant la prochaine minute.
        await markPaymentChecked(ctx.svc, row.paymentId, now.toISOString()).catch(() => false);
      }
    }
    const last = rows[rows.length - 1];
    if (rows.length < PENDING_LIMIT || last === undefined) return;
    after = last.paymentId;
    report.more = page === PENDING_PAGES - 1;
  }
}

async function reviewOne(run: Run, row: PaymentToReview, now: Date): Promise<void> {
  const { ctx, deps, report } = run;
  const age = now.getTime() - Date.parse(row.createdAt);
  if (row.checkoutId === null) {
    // Aucune session n'a jamais été attachée : personne n'a pu payer. On libère la place.
    if (age >= NO_SESSION_DELAY_MS) {
      await expirePayment(ctx.svc, row.paymentId, now.toISOString());
      report.expiredWithoutSession += 1;
    }
    return;
  }
  const due =
    age >= SESSION_LIFETIME_MS ||
    (row.checkoutExpiresAt !== null && Date.parse(row.checkoutExpiresAt) <= now.getTime());
  if (due) {
    // ANNULER chez SasPay d'abord : un client ne doit pas pouvoir payer une session que nous avons fermée.
    let cancelled: boolean;
    try {
      cancelled = (await deps.saspay.cancelCheckout(row.checkoutId)).cancelled;
    } catch (error) {
      // Une session que SasPay ne connaît pas ne peut plus être payée : on ferme la ligne (sinon elle reviendrait à chaque passe).
      if (error instanceof SaspayError && error.kind === 'not_found') cancelled = true;
      else throw providerError(error);
    }
    if (cancelled) {
      await expirePayment(ctx.svc, row.paymentId, now.toISOString());
      report.cancelled += 1;
      return;
    }
    // Refusée : la session n'est plus en attente (payée, expirée, annulée). On relit au lieu d'expirer à l'aveugle.
  }
  const review = await onPaymentConfirmed(ctx, deps, row.paymentId);
  report.reviewed += 1;
  if (review.state === 'settled') report.settled += 1;
  if (review.state === 'closed') report.closed += 1;
}

async function rereadClosed(run: Run): Promise<void> {
  const { ctx, deps, report } = run;
  const now = ctx.now().getTime();
  const band = async (from: number, to: number | null, spacingMs: number) => {
    let query = ctx.svc
      .from('payments')
      .select('id')
      .in('status', ['expired', 'failed'])
      .not('provider_checkout_id', 'is', null)
      .gte('created_at', new Date(now - from).toISOString())
      .or(`last_checked_at.is.null,last_checked_at.lte.${new Date(now - spacingMs).toISOString()}`);
    if (to !== null) query = query.lt('created_at', new Date(now - to).toISOString());
    return unwrap(
      await query
        .order('last_checked_at', { ascending: true, nullsFirst: true })
        .limit(CLOSED_LIMIT),
    );
  };
  const near = await band(CLOSED_NEAR_MS, null, CLOSED_SPACING_NEAR_MS);
  const far = await band(CANDIDATE_WINDOW_MS, CLOSED_NEAR_MS, CLOSED_SPACING_FAR_MS);
  report.more ||= near.length === CLOSED_LIMIT || far.length === CLOSED_LIMIT;
  for (const row of [...near, ...far]) {
    if (!isOpen(run)) return;
    await attempt(run, async () => {
      await onPaymentConfirmed(ctx, deps, row.id);
      report.closedReread += 1;
    });
  }
}

async function resendNotices(run: Run): Promise<void> {
  const { ctx, deps, report } = run;
  const cutoff = new Date(ctx.now().getTime() - MIN_AGE_MS).toISOString();
  const receipts = unwrap(
    await ctx.svc
      .from('payments')
      .select('id, workspace_id')
      .eq('status', 'succeeded')
      .is('receipt_sent_at', null)
      .lte('paid_at', cutoff)
      .order('paid_at', { ascending: true })
      .limit(NOTICE_LIMIT),
  );
  const alerts = unwrap(
    await ctx.svc
      .from('payments')
      .select('id, workspace_id, review_reason')
      .eq('status', 'manual')
      .is('alert_sent_at', null)
      .lte('paid_at', cutoff)
      .order('paid_at', { ascending: true })
      .limit(NOTICE_LIMIT),
  );
  report.more ||= receipts.length === NOTICE_LIMIT || alerts.length === NOTICE_LIMIT;
  for (const row of receipts) {
    await attempt(run, async () => {
      if (
        await deliverPaymentNotice(ctx, deps, {
          kind: 'receipt',
          paymentId: row.id,
          workspaceId: row.workspace_id,
        })
      ) {
        report.receipts += 1;
      }
    });
  }
  for (const row of alerts) {
    await attempt(run, async () => {
      if (
        await deliverPaymentNotice(ctx, deps, {
          kind: 'alert',
          paymentId: row.id,
          workspaceId: row.workspace_id,
          reason: reasonCode(row.review_reason),
        })
      ) {
        report.alerts += 1;
      }
    });
  }
}

export async function sweepPayments(
  ctx: ServiceCtx,
  deps: ReviewDeps,
): Promise<PaymentSweepReport> {
  const run: Run = {
    ctx,
    deps,
    saspayOpen: true,
    report: {
      webhooks: 0,
      webhooksAbandoned: 0,
      reviewed: 0,
      settled: 0,
      closed: 0,
      cancelled: 0,
      expiredWithoutSession: 0,
      closedReread: 0,
      receipts: 0,
      alerts: 0,
      more: false,
      failed: {},
    },
  };
  // Chaque étape est indépendante : une base qui répond mal à l'une n'empêche pas les autres.
  for (const step of [retryWebhooks, reviewPending, rereadClosed, resendNotices]) {
    await attempt(run, () => step(run));
  }
  return run.report;
}
