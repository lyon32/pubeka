'use client';
// `/abonnement` (S24, APPFLOW §15). Une seule action principale : [Commencer mon essai] tant qu'il n'a pas été pris ; ensuite l'écran se lit.
// Les routes de facturation sont réservées au propriétaire : un éditeur ou un lecteur voit une explication et AUCUN appel n'est fait.
// Paiements (S25) : seul le propriétaire paie ; [Payer], [Passer à …] et [Acheter des crédits] ouvrent le récapitulatif (`CheckoutDialog`), un
// paiement commencé se reprend en haut de page, l'historique est en bas. Espace suspendu : on lit, on ne paie pas ; verrouillé : on peut payer.
import { Button, Card } from '@pubeka/ui';
import { useTranslations } from 'next-intl';
import { useRef, useState, type ReactNode } from 'react';
import { useBilling, usePayments } from './api';
import { billingState, type WorkspaceStatus } from './billing-model';
import { CheckoutDialog, type CheckoutRequest } from './checkout-dialog';
import { CreditsPanel } from './credits-panel';
import { LedgerPanel } from './ledger-panel';
import { LimitsPanel } from './limits-panel';
import { PaymentsPanel, PendingPayment } from './payments-panel';
import { PlansPanel } from './plans-panel';
import { StatusPanel } from './status-panel';

export interface BillingPageProps {
  workspaceId: string;
  role: 'owner' | 'editor' | 'viewer';
  workspaceStatus: WorkspaceStatus;
  /** Heure du serveur au rendu (jamais celle de l'appareil) ; sert à savoir si l'essai est fini. */
  serverNow?: string | undefined;
}

function Header(): ReactNode {
  const t = useTranslations('billing');
  return (
    <header className="flex flex-col gap-1">
      <h1 className="text-2xl font-bold sm:text-3xl">{t('title')}</h1>
      <p className="text-muted">{t('body')}</p>
    </header>
  );
}

function Skeleton(): ReactNode {
  const t = useTranslations('billing');
  return (
    <div aria-busy="true" className="flex flex-col gap-6">
      <p role="status" className="sr-only">
        {t('loading')}
      </p>
      <div aria-hidden="true" className="grid gap-6 min-[980px]:grid-cols-[1.15fr_1fr]">
        <div className="bg-panel border-line h-56 rounded-lg border motion-safe:animate-pulse" />
        <div className="bg-panel border-line h-56 rounded-lg border motion-safe:animate-pulse" />
      </div>
    </div>
  );
}

export function BillingPage({
  workspaceId,
  role,
  workspaceStatus,
  serverNow,
}: BillingPageProps): ReactNode {
  const t = useTranslations('billing');
  const common = useTranslations('common');
  const isOwner = role === 'owner';
  const billing = useBilling(workspaceId, isOwner);
  const payments = usePayments(workspaceId, isOwner);
  const [request, setRequest] = useState<CheckoutRequest | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const openCheckout = (next: CheckoutRequest, from: HTMLElement): void => {
    opener.current = from;
    setRequest(next);
  };
  const pending = payments.data?.pages
    .flatMap((page) => page.data)
    .find((p) => p.status === 'pending');

  if (!isOwner) {
    return (
      <div className="flex flex-col gap-6">
        <Header />
        <Card role="status" className="flex max-w-xl flex-col gap-2 sm:p-8">
          <h2 className="text-title font-bold">{t('owner_only_title')}</h2>
          <p className="text-muted">{t('owner_only_body')}</p>
        </Card>
      </div>
    );
  }

  if (billing.isPending) {
    return (
      <div className="flex flex-col gap-6">
        <Header />
        <Skeleton />
      </div>
    );
  }

  if (billing.isError) {
    return (
      <div className="flex flex-col gap-6">
        <Header />
        <Card role="alert" className="flex max-w-xl flex-col items-start gap-3 sm:p-8">
          <h2 className="text-title font-bold">{t('load_error_title')}</h2>
          <p className="text-muted">{t('load_error_body')}</p>
          <Button
            type="button"
            variant="quiet"
            onClick={() => {
              void billing.refetch();
            }}
          >
            {common('retry')}
          </Button>
        </Card>
      </div>
    );
  }

  const data = billing.data;
  const now = serverNow === undefined ? new Date() : new Date(serverNow);
  const state = billingState(data, workspaceStatus, now);
  // Un espace suspendu par l'administration ne paie pas : l'écran se lit seulement.
  const canPay = state !== 'suspended';

  return (
    <div className="flex flex-col gap-8">
      <Header />
      {pending === undefined ? null : (
        <PendingPayment workspaceId={workspaceId} payment={pending} canPay={canPay} />
      )}
      <div className="grid items-start gap-6 min-[980px]:grid-cols-[1.15fr_1fr]">
        <div className="flex flex-col gap-6">
          <StatusPanel
            workspaceId={workspaceId}
            billing={data}
            state={state}
            workspaceStatus={workspaceStatus}
          />
          <LimitsPanel quotas={data.quotas} />
        </div>
        <CreditsPanel billing={data} canBuy={canPay} onBuy={openCheckout} />
      </div>
      <PlansPanel billing={data} state={state} canPay={canPay} onPay={openCheckout} />
      <PaymentsPanel workspaceId={workspaceId} />
      <LedgerPanel workspaceId={workspaceId} />
      <CheckoutDialog
        workspaceId={workspaceId}
        billing={data}
        state={state}
        request={request}
        onClose={() => {
          setRequest(null);
        }}
        returnFocusTo={() => opener.current}
      />
    </div>
  );
}
