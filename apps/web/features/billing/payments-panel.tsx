'use client';
// Paiements (S25) : le paiement en attente qu'on peut reprendre (téléphone éteint, onglet fermé, bouton retour), puis l'historique, du plus
// récent au plus ancien, page par page (curseur du serveur). Les frais et le total sont ceux lus chez SasPay (jamais estimés) ; tant que le
// paiement n'est pas confirmé ils sont inconnus et on le dit. Aucune carte identique empilée : une liste, une ligne par paiement.
import { Button, Card, cn, formatXaf } from '@pubeka/ui';
import { useLocale, useTranslations } from 'next-intl';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { useUiLocale } from '../campaigns/money';
import { intentOf, useCheckout, usePayments, type Payment } from './api';
import { checkoutErrorKind, isRetryable, referenceOf, statusTone } from './payment-model';

const DOT = {
  success: 'bg-success',
  warn: 'bg-warn',
  error: 'bg-error',
  neutral: 'border border-muted bg-transparent',
} as const;

/** Libellé de l'objet d'un paiement : la formule d'un mois, la montée, ou les crédits. */
export function useItemLabel(): (payment: Payment) => string {
  const t = useTranslations('billing');
  return (payment) => {
    const plan = payment.plan_code === null ? '' : t(`plan.${payment.plan_code}`);
    if (payment.purpose === 'credits') {
      return t('checkout.item_credits', { count: payment.credits_qty ?? 0 });
    }
    return payment.purpose === 'upgrade'
      ? t('checkout.item_upgrade', { plan })
      : t('checkout.item_subscription', { plan });
  };
}

export function PaymentStatusPill({ status }: { status: Payment['status'] }): ReactNode {
  const t = useTranslations('billing.payments.status');
  return (
    <span className="rounded-pill border-line bg-panel text-meta text-ink inline-flex items-center gap-2 border px-3 py-1 font-semibold">
      <span
        aria-hidden="true"
        className={cn('rounded-pill size-2 shrink-0', DOT[statusTone(status)])}
      />
      {t(status)}
    </span>
  );
}

/** Reprendre un paiement commencé : relancer la même demande rend la session existante (jamais une deuxième). */
export function PendingPayment({
  workspaceId,
  payment,
  canPay,
}: {
  workspaceId: string;
  payment: Payment;
  canPay: boolean;
}): ReactNode {
  const t = useTranslations('billing');
  const common = useTranslations('common');
  const locale = useUiLocale();
  const itemLabel = useItemLabel();
  const checkout = useCheckout(workspaceId);
  const kind = checkout.isError ? checkoutErrorKind(checkout.error) : null;
  const busy = checkout.isPending || checkout.isSuccess;
  return (
    <Card
      role="region"
      aria-labelledby="pending-title"
      className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:p-6"
    >
      <div className="flex max-w-[60ch] flex-col gap-1">
        <h2 id="pending-title" className="text-title font-bold">
          {t('pending.title')}
        </h2>
        <p className="text-muted">
          {t('pending.body', {
            amount: formatXaf(payment.amount_xaf, locale),
            item: itemLabel(payment),
          })}
        </p>
        {kind === null ? null : (
          <p role="alert" className="text-error font-semibold">
            {t(`checkout.error.${kind}`)}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-2 sm:flex-row">
        {canPay && (kind === null || isRetryable(kind) || kind === 'checkout_expired') ? (
          <Button
            type="button"
            disabled={busy}
            onClick={() => {
              if (!busy) checkout.mutate(intentOf(payment));
            }}
            className="w-full sm:w-auto"
          >
            {busy
              ? t('pending.resuming')
              : kind !== null && isRetryable(kind)
                ? common('retry')
                : t('pending.resume')}
          </Button>
        ) : null}
        <Button asChild variant="quiet" className="w-full sm:w-auto">
          <Link href={`/abonnement/verification?payment=${payment.id}`}>{t('pending.status')}</Link>
        </Button>
      </div>
    </Card>
  );
}

function Money({ label, value }: { label: string; value: number | null }): ReactNode {
  const t = useTranslations('billing.payments');
  const locale = useUiLocale();
  return (
    <div className="flex flex-col">
      <dt className="text-meta text-muted">{label}</dt>
      <dd className="font-semibold tabular-nums">
        {value === null ? (
          <span className="text-muted font-normal">{t('unknown_amount')}</span>
        ) : (
          formatXaf(value, locale)
        )}
      </dd>
    </div>
  );
}

function Row({ payment }: { payment: Payment }): ReactNode {
  const t = useTranslations('billing.payments');
  const locale = useLocale();
  const itemLabel = useItemLabel();
  const when = payment.paid_at ?? payment.created_at;
  const day = new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'fr-FR', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(when));
  return (
    <li className="flex flex-col gap-3 py-4">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-col">
          <span className="font-semibold">{itemLabel(payment)}</span>
          <span className="text-meta text-muted">
            <time dateTime={when}>{day}</time> · {t('reference', { ref: referenceOf(payment) })}
          </span>
        </div>
        <PaymentStatusPill status={payment.status} />
      </div>
      <dl className="grid grid-cols-3 gap-x-3">
        <Money label={t('price')} value={payment.amount_xaf} />
        <Money label={t('fees')} value={payment.fees_xaf} />
        <Money label={t('total')} value={payment.debited_xaf} />
      </dl>
    </li>
  );
}

export function PaymentsPanel({ workspaceId }: { workspaceId: string }): ReactNode {
  const t = useTranslations('billing.payments');
  const common = useTranslations('common');
  const payments = usePayments(workspaceId, true);
  const rows = payments.data?.pages.flatMap((page) => page.data) ?? [];

  return (
    <section aria-labelledby="payments-title" className="flex flex-col gap-3">
      <h2 id="payments-title" className="text-xl font-bold">
        {t('title')}
      </h2>
      {payments.isPending ? (
        <p role="status" className="text-muted">
          {common('loading')}
        </p>
      ) : payments.isError && rows.length === 0 ? (
        <div role="alert" className="flex flex-col items-start gap-3">
          <p className="text-error font-semibold">{t('error')}</p>
          <Button
            type="button"
            variant="quiet"
            onClick={() => {
              void payments.refetch();
            }}
          >
            {common('retry')}
          </Button>
        </div>
      ) : rows.length === 0 ? (
        <div className="flex flex-col gap-1">
          <p className="font-bold">{t('empty_title')}</p>
          <p className="text-muted max-w-[60ch]">{t('empty_body')}</p>
        </div>
      ) : (
        <>
          <ul className="divide-line border-line divide-y border-y">
            {rows.map((payment) => (
              <Row key={payment.id} payment={payment} />
            ))}
          </ul>
          {payments.isFetchNextPageError ? (
            <p role="alert" className="text-meta text-error font-semibold">
              {t('error')}
            </p>
          ) : null}
          {payments.hasNextPage ? (
            <Button
              type="button"
              variant="quiet"
              disabled={payments.isFetchingNextPage}
              onClick={() => {
                void payments.fetchNextPage();
              }}
              className="w-full sm:w-auto sm:self-start"
            >
              {payments.isFetchingNextPage ? t('loading_more') : t('more')}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
