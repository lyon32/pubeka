'use client';
// `/abonnement/verification?payment=<id>` (S25, APPFLOW §15.2) : « Paiement en cours de vérification ». L'adresse de retour de SasPay ne prouve
// RIEN : « Paiement confirmé » ne s'affiche que si l'API répond `succeeded`. La page interroge `GET payments/{id}` toutes les 15 s (TanStack
// Query, jamais un fetch dans un effet) jusqu'à un état final, et dit à chaque état ce qui est arrivé et quoi faire. Les changements d'état
// sont annoncés (`aria-live`). Aucun bouton de preuve de paiement : elle arrive en S26.
import { Button, Card, ShortLoader, formatXaf } from '@pubeka/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, type ReactNode } from 'react';
import { ApiError } from '../../lib/api';
import { useUiLocale } from '../campaigns/money';
import { balanceKey } from '../generation/api';
import { billingKey, paymentsKey, useBilling, usePayment, type Payment } from './api';
import { formatLongDate, lastUsableDay } from './billing-model';

/** Après tant de lectures sans état final (environ 2 minutes), on dit que c'est plus long que prévu. */
export const SLOW_AFTER_POLLS = 8;

function Panel({
  title,
  tone = 'ink',
  children,
}: {
  title: string;
  tone?: 'ink' | 'success' | 'warn' | 'error';
  children: ReactNode;
}): ReactNode {
  // Le titre reste en encre (contraste) ; la teinte est portée par une pastille, jamais par la couleur seule : le titre dit l'état.
  const dot = {
    ink: 'hidden',
    success: 'bg-success',
    warn: 'bg-warn',
    error: 'bg-error',
  }[tone];
  return (
    <Card className="flex flex-col items-start gap-4 sm:p-8">
      <div className="flex items-start gap-3">
        <span aria-hidden="true" className={`rounded-pill mt-2.5 size-3 shrink-0 ${dot}`} />
        <h1 className="text-ink text-2xl leading-tight font-bold sm:text-3xl">{title}</h1>
      </div>
      {children}
    </Card>
  );
}

function ToBilling({ label, primary = false }: { label: string; primary?: boolean }): ReactNode {
  return (
    <Button asChild variant={primary ? 'primary' : 'quiet'} className="w-full sm:w-auto">
      <Link href="/abonnement">{label}</Link>
    </Button>
  );
}

/** Ce qui est activé, d'après la formule et la date de fin RELUES dans l'abonnement (jamais déduites de l'adresse de retour). */
function Succeeded({ workspaceId, payment }: { workspaceId: string; payment: Payment }): ReactNode {
  const t = useTranslations('billing');
  const locale = useUiLocale();
  const client = useQueryClient();
  const router = useRouter();
  const billing = useBilling(workspaceId, true);

  // Un paiement vient d'être activé : l'abonnement, le solde et l'historique ont changé, et l'espace n'est peut-être plus verrouillé.
  // (Pas de `fetch` ici : on marque seulement les données périmées et on relit la page du serveur.)
  const done = useRef(false);
  useEffect(() => {
    if (done.current) return;
    done.current = true;
    void client.invalidateQueries({ queryKey: billingKey(workspaceId) });
    void client.invalidateQueries({ queryKey: balanceKey(workspaceId) });
    void client.invalidateQueries({ queryKey: paymentsKey(workspaceId) });
    router.refresh();
  }, [client, router, workspaceId]);

  const fresh = billing.isSuccess && !billing.isFetching ? billing.data : null;
  const plan = payment.plan_code === null ? '' : t(`plan.${payment.plan_code}`);
  const end =
    fresh !== null && fresh.plan === payment.plan_code && fresh.period_end !== null
      ? formatLongDate(lastUsableDay(fresh.period_end), locale)
      : null;

  let what: string;
  if (payment.purpose === 'credits') {
    what = t('verify.succeeded_credits', { count: payment.credits_qty ?? 0 });
  } else if (payment.purpose === 'upgrade') {
    what =
      end === null
        ? t('verify.succeeded_upgrade_nodate', { plan })
        : t('verify.succeeded_upgrade', { plan, date: end });
  } else {
    what =
      end === null
        ? t('verify.succeeded_subscription_nodate', { plan })
        : t('verify.succeeded_subscription', { plan, date: end });
  }
  return (
    <Panel title={t('verify.succeeded_title')} tone="success">
      <p className="max-w-[60ch] text-lg font-semibold">{what}</p>
      {payment.debited_xaf !== null && payment.fees_xaf !== null ? (
        <p className="text-meta text-muted tabular-nums">
          {t('verify.succeeded_total', {
            total: formatXaf(payment.debited_xaf, locale),
            fees: formatXaf(payment.fees_xaf, locale),
          })}
        </p>
      ) : null}
      <WhatChanged payment={payment} />
      <ChoiceMissing payment={payment} />
      <ToBilling
        label={t('verify.to_billing')}
        primary={
          payment.pages_status !== 'choice_missing' && payment.members_status !== 'choice_missing'
        }
      />
    </Panel>
  );
}

/** Ce que la formule plus petite a changé : dit simplement, sans promettre ce que Meta n'a pas encore confirmé. */
function WhatChanged({ payment }: { payment: Payment }): ReactNode {
  const t = useTranslations('billing.verify');
  const pages = payment.pages_status === 'applied';
  const members = payment.members_status === 'applied';
  if (!pages && !members) return null;
  return (
    <ul className="flex max-w-[60ch] list-disc flex-col gap-1 pl-5">
      {pages ? <li>{t('applied_pages')}</li> : null}
      {members ? <li>{t('applied_members')}</li> : null}
    </ul>
  );
}

/** Le paiement est confirmé mais un choix manque : on explique et on mène au bon écran (Pages ou équipe). */
function ChoiceMissing({ payment }: { payment: Payment }): ReactNode {
  const t = useTranslations('billing.verify');
  const pages = payment.pages_status === 'choice_missing';
  const members = payment.members_status === 'choice_missing';
  if (!pages && !members) return null;
  return (
    <div
      role="alert"
      className="border-warn flex max-w-[60ch] flex-col items-start gap-3 rounded-md border border-l-4 p-4"
    >
      <p className="font-semibold">{t('choice_missing_title')}</p>
      <p>
        {t(
          pages && members
            ? 'choice_missing_both'
            : pages
              ? 'choice_missing_pages'
              : 'choice_missing_members',
        )}
      </p>
      <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
        {pages ? (
          <Button asChild className="w-full sm:w-auto">
            <Link href="/reglages/pages">{t('choose_pages')}</Link>
          </Button>
        ) : null}
        {members ? (
          <Button asChild variant={pages ? 'quiet' : 'primary'} className="w-full sm:w-auto">
            <Link href="/reglages/equipe">{t('choose_team')}</Link>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function Outcome({
  workspaceId,
  payment,
  slow,
}: {
  workspaceId: string;
  payment: Payment;
  slow: boolean;
}): ReactNode {
  const t = useTranslations('billing.verify');
  switch (payment.status) {
    case 'pending':
      return (
        <Panel title={t('pending_title')}>
          <ShortLoader label={t('pending_title')} />
          <p className="max-w-[60ch]">{t('pending_body')}</p>
          <p className="text-meta text-muted">{slow ? t('pending_slow') : t('pending_poll')}</p>
          <ToBilling label={t('to_billing')} />
        </Panel>
      );
    case 'succeeded':
      return <Succeeded workspaceId={workspaceId} payment={payment} />;
    case 'failed':
      return (
        <Panel title={t('failed_title')} tone="error">
          <p className="max-w-[60ch]">{t('failed_body')}</p>
          <ToBilling label={t('choose_again')} primary />
        </Panel>
      );
    case 'expired':
      return (
        <Panel title={t('expired_title')} tone="warn">
          <p className="max-w-[60ch]">{t('expired_body')}</p>
          <ToBilling label={t('choose_again')} primary />
        </Panel>
      );
    case 'manual':
      return (
        <Panel title={t('manual_title')} tone="warn">
          <p className="max-w-[60ch]">{t('manual_body')}</p>
          <ToBilling label={t('to_billing')} />
        </Panel>
      );
  }
}

export function PaymentCheck({
  workspaceId,
  role,
  paymentId,
}: {
  workspaceId: string;
  role: 'owner' | 'editor' | 'viewer';
  /** Identifiant déjà contrôlé (UUID) ou null : absent, vide ou mal formé. */
  paymentId: string | null;
}): ReactNode {
  const t = useTranslations('billing');
  const v = useTranslations('billing.verify');
  const isOwner = role === 'owner';
  const query = usePayment(workspaceId, paymentId, isOwner);

  if (!isOwner) {
    return (
      <Panel title={t('owner_only_title')}>
        <p role="status" className="text-muted">
          {t('owner_only_body')}
        </p>
      </Panel>
    );
  }
  if (paymentId === null) {
    return (
      <Panel title={v('missing_title')}>
        <p className="max-w-[60ch]">{v('missing_body')}</p>
        <ToBilling label={v('to_billing')} primary />
      </Panel>
    );
  }

  const error = query.error;
  const notFound = error instanceof ApiError && error.status === 404;
  const forbidden = error instanceof ApiError && error.status === 403;
  const offline = !notFound && !forbidden && (query.isError || query.fetchStatus === 'paused');

  let body: ReactNode;
  if (query.data !== undefined) {
    body = (
      <>
        {query.isRefetchError ? (
          <p role="status" className="text-meta text-warn mb-4 font-semibold">
            {v('offline_banner')}
          </p>
        ) : null}
        <Outcome
          workspaceId={workspaceId}
          payment={query.data}
          slow={query.polls >= SLOW_AFTER_POLLS}
        />
      </>
    );
  } else if (notFound) {
    body = (
      <Panel title={v('not_found_title')}>
        <p className="max-w-[60ch]">{v('not_found_body')}</p>
        <ToBilling label={v('to_billing')} primary />
      </Panel>
    );
  } else if (forbidden) {
    body = (
      <Panel title={t('owner_only_title')}>
        <p className="text-muted">{t('owner_only_body')}</p>
      </Panel>
    );
  } else if (offline) {
    body = (
      <Panel title={v('offline_title')} tone="warn">
        <p className="max-w-[60ch]">{v('offline_body')}</p>
        <Button
          type="button"
          onClick={() => {
            void query.refetch();
          }}
          className="w-full sm:w-auto"
        >
          {v('refresh')}
        </Button>
      </Panel>
    );
  } else {
    body = (
      <Panel title={v('loading')}>
        <ShortLoader label={v('loading')} />
      </Panel>
    );
  }

  return (
    <div
      aria-live="polite"
      aria-busy={query.data === undefined && !offline}
      className="mx-auto w-full max-w-xl"
    >
      {body}
    </div>
  );
}
