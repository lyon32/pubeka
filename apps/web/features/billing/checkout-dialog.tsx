'use client';
// Récapitulatif avant paiement (S25, APPFLOW §15.2) : ce que le propriétaire paie, le prix « + frais de paiement SasPay » SANS montant de frais
// (ils dépendent de l'opérateur choisi sur la page SasPay), puis [Payer]. Une montée dit sa date de fin et ses crédits d'après `plan.upgrade`
// (calculé par le serveur) ; jamais pendant l'essai ni abonnement terminé (`upgradeOffer`). Le prix n'est JAMAIS envoyé : le serveur le calcule.
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  Field,
  cn,
  formatXaf,
} from '@pubeka/ui';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useUiLocale } from '../campaigns/money';
import { useCheckout, usePlanChoice, type Billing, type BillingPlan, type PlanCode } from './api';
import { formatLongDate, lastUsableDay, upgradeOffer, type BillingState } from './billing-model';
import { KeepChoice } from './keep-choice';
import {
  EMPTY_SELECTION,
  keepNeeds,
  keepPayload,
  keepReady,
  type KeepSelection,
} from './keep-model';
import {
  CREDIT_PRESETS,
  checkoutErrorKind,
  isRetryable,
  parseCreditsQty,
  type CheckoutErrorKind,
} from './payment-model';

export type CheckoutRequest =
  { purpose: 'subscription' | 'upgrade'; planCode: PlanCode } | { purpose: 'credits' };

/** Ces erreurs se règlent en changeant quelque chose : le bouton [Payer] disparaît, il reste [Fermer]. */
const DEAD_ENDS: readonly CheckoutErrorKind[] = [
  'period_in_progress',
  'upgrade_period_too_long',
  'no_subscription',
  'not_higher_plan',
  'payment_not_pending',
  'conflict',
  'forbidden',
  'suspended',
];

function QuantityPicker({
  text,
  onChange,
  unitPrice,
}: {
  text: string;
  onChange: (text: string) => void;
  unitPrice: string;
}): ReactNode {
  const t = useTranslations('billing.checkout');
  const qty = parseCreditsQty(text);
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="font-semibold">{t('qty_label')}</legend>
      <div className="flex flex-wrap gap-2">
        {CREDIT_PRESETS.map((n) => (
          <button
            key={n}
            type="button"
            aria-pressed={qty === n}
            onClick={() => {
              onChange(String(n));
            }}
            className={cn(
              'min-h-11 min-w-14 rounded-md border px-4 font-bold tabular-nums transition-colors motion-reduce:transition-none',
              qty === n ? 'bg-ink text-bg border-ink' : 'border-field-line text-ink hover:bg-panel',
            )}
          >
            {n}
          </button>
        ))}
      </div>
      <Field
        label={t('qty_custom')}
        inputMode="numeric"
        autoComplete="off"
        value={text}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        hint={t('qty_hint')}
        error={text.trim() !== '' && qty === null ? t('qty_invalid') : undefined}
      />
      <p className="text-meta text-muted">{t('qty_unit', { price: unitPrice })}</p>
    </fieldset>
  );
}

function UpgradeFacts({ plan }: { plan: BillingPlan }): ReactNode {
  const t = useTranslations('billing');
  const locale = useUiLocale();
  const offer = plan.upgrade;
  if (offer === null) return null;
  const name = t(`plan.${plan.code}`);
  return (
    <div className="border-line bg-bg flex flex-col gap-2 rounded-md border p-4">
      <p className="font-semibold">
        {t('checkout.upgrade_ends', {
          plan: name,
          date: formatLongDate(lastUsableDay(offer.period_end), locale),
        })}
      </p>
      <p className="text-muted">
        {t('checkout.credits_left', { count: offer.credits_now })}{' '}
        {t('checkout.credits_gain', {
          plan: name,
          extra: offer.extra_credits,
          total: offer.credits_after,
        })}{' '}
        {t('checkout.credits_next', { plan: name, count: offer.next_month_credits })}
      </p>
    </div>
  );
}

function CheckoutBody({
  workspaceId,
  billing,
  state,
  request,
  onClose,
}: {
  workspaceId: string;
  billing: Billing;
  state: BillingState;
  request: CheckoutRequest;
  onClose: () => void;
}): ReactNode {
  const t = useTranslations('billing');
  const common = useTranslations('common');
  const locale = useUiLocale();
  const checkout = useCheckout(workspaceId);
  const [qtyText, setQtyText] = useState('5');
  const [picked, setSelection] = useState<KeepSelection>(EMPTY_SELECTION);
  const errorRef = useRef<HTMLParagraphElement>(null);

  const plan =
    request.purpose === 'credits'
      ? null
      : (billing.plans.find((candidate) => candidate.code === request.planCode) ?? null);
  const offer = plan === null ? null : upgradeOffer(plan, state);
  const qty = request.purpose === 'credits' ? parseCreditsQty(qtyText) : null;

  // Montant affiché : celui du serveur (formule, montée) ; pour des crédits, quantité × prix d'un crédit (le serveur le recalcule).
  let amountXaf: number | null = null;
  let item = '';
  if (request.purpose === 'credits') {
    amountXaf = qty === null ? null : qty * billing.credit_price.xaf;
    item = qty === null ? '' : t('checkout.item_credits', { count: qty });
  } else if (plan !== null) {
    const planName = t(`plan.${plan.code}`);
    if (request.purpose === 'upgrade') {
      amountXaf = offer === null ? null : offer.amount.xaf;
      item = t('checkout.item_upgrade', { plan: planName });
    } else {
      amountXaf = plan.price.xaf;
      item = t('checkout.item_subscription', { plan: planName });
    }
  }
  const unavailable = request.purpose === 'upgrade' && offer === null;

  // Formule plus petite : le choix se fait AVANT de payer (d'après les chiffres déjà chargés), jamais en découvrant une erreur.
  const baseNeeds =
    request.purpose === 'subscription' && plan !== null ? keepNeeds(plan, billing.quotas) : null;
  const planChoice = usePlanChoice(
    workspaceId,
    baseNeeds !== null && (baseNeeds.pages || baseNeeds.members),
  );
  // Une Page perdue chez Meta ne compte pas et ne se garde pas : la liste relue (après un refus `page_lost`, ou à l'ouverture) recalcule
  // le nombre à garder ; si le choix n'est plus nécessaire, il disparaît. Aucune copie d'état : tout est dérivé de la liste du serveur.
  const lostIds = new Set(
    (planChoice.data?.pages ?? []).filter((page) => page.lost).map((page) => page.id),
  );
  const livePages = (planChoice.data?.pages ?? []).filter((page) => !page.lost).length;
  const needs =
    baseNeeds !== null && planChoice.data !== undefined && lostIds.size > 0
      ? { ...baseNeeds, pagesActive: livePages, pages: livePages > baseNeeds.pagesLimit }
      : baseNeeds;
  const choosing = needs !== null && (needs.pages || needs.members);
  const selection: KeepSelection =
    lostIds.size === 0
      ? picked
      : { ...picked, pageIds: picked.pageIds.filter((id) => !lostIds.has(id)) };
  const choiceDone =
    needs === null || !choosing || (keepReady(needs, selection) && planChoice.isSuccess);

  const kind = checkout.isError ? checkoutErrorKind(checkout.error) : null;
  const deadEnd = kind !== null && DEAD_ENDS.includes(kind);
  const busy = checkout.isPending || checkout.isSuccess;
  const ready = amountXaf !== null && !unavailable && choiceDone;

  // Le refus est annoncé tout de suite : il prend le focus (dans la fenêtre) et se fait voir, même au bas d'une fenêtre qui défile.
  useEffect(() => {
    if (kind !== 'page_lost') return;
    errorRef.current?.focus();
    errorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [kind]);

  const pay = (): void => {
    if (busy || !ready) return;
    checkout.mutate(
      request.purpose === 'credits'
        ? { purpose: 'credits', creditsQty: qty ?? undefined }
        : {
            purpose: request.purpose,
            planCode: request.planCode,
            ...(needs !== null && choosing ? keepPayload(needs, selection) : {}),
          },
      {
        onError: (error) => {
          // Le choix ne tient plus : les listes sont relues, et la personne choisit de nouveau.
          if (checkoutErrorKind(error) === 'choice_invalid') setSelection(EMPTY_SELECTION);
        },
      },
    );
  };

  return (
    <div className="flex max-h-[calc(100dvh-5rem)] flex-col gap-5 overflow-y-auto pr-2">
      <div>
        <DialogTitle>{t('checkout.title')}</DialogTitle>
      </div>
      {request.purpose === 'credits' ? (
        <QuantityPicker
          text={qtyText}
          onChange={setQtyText}
          unitPrice={formatXaf(billing.credit_price.xaf, locale)}
        />
      ) : null}
      {needs !== null && choosing && plan !== null ? (
        <KeepChoice
          workspaceId={workspaceId}
          planName={t(`plan.${plan.code}`)}
          needs={needs}
          selection={selection}
          onChange={(next) => {
            setSelection((current) => ({ ...current, ...next }));
          }}
        />
      ) : null}
      <dl className="border-line divide-line divide-y border-y">
        <div className="flex items-baseline justify-between gap-4 py-3">
          <dt className="text-muted">{t('checkout.you_pay')}</dt>
          <dd className="text-right font-semibold">{item || '—'}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-4 py-3">
          <dt className="text-muted">{t('checkout.price')}</dt>
          <dd className="flex flex-col items-end text-right tabular-nums">
            <span className="text-2xl font-bold">
              {amountXaf === null ? '—' : formatXaf(amountXaf, locale)}
            </span>
            <span className="text-meta text-muted">{t('checkout.fees')}</span>
          </dd>
        </div>
      </dl>
      {request.purpose === 'upgrade' && plan !== null && offer !== null ? (
        <UpgradeFacts plan={plan} />
      ) : null}
      <p className="text-meta text-muted">
        {request.purpose === 'credits' ? t('checkout.note_credits') : t('checkout.note_plan')}
      </p>
      {kind === null ? null : (
        <p
          ref={errorRef}
          tabIndex={-1}
          role="alert"
          className="text-error font-semibold outline-none"
        >
          {t(`checkout.error.${kind}`)}
        </p>
      )}
      {choosing && !choiceDone && kind === null ? (
        <p className="text-meta text-muted">{t('keep.pay_hint')}</p>
      ) : null}
      <div role="status" className="sr-only">
        {checkout.isPending ? t('checkout.paying') : ''}
      </div>
      <div className="bg-panel sticky bottom-0 flex flex-col gap-3 pt-2 sm:flex-row-reverse">
        {deadEnd || unavailable ? null : (
          <Button
            type="button"
            disabled={busy || !ready}
            onClick={pay}
            className="w-full sm:w-auto"
          >
            {busy
              ? t('checkout.paying')
              : kind !== null && isRetryable(kind)
                ? common('retry')
                : t('checkout.pay')}
          </Button>
        )}
        <DialogClose asChild>
          <Button type="button" variant="quiet" onClick={onClose} className="w-full sm:w-auto">
            {deadEnd || unavailable ? common('close') : t('checkout.cancel')}
          </Button>
        </DialogClose>
      </div>
    </div>
  );
}

export function CheckoutDialog({
  workspaceId,
  billing,
  state,
  request,
  onClose,
  returnFocusTo,
}: {
  workspaceId: string;
  billing: Billing;
  state: BillingState;
  /** Ce que l'on veut payer ; `null` : fermé. */
  request: CheckoutRequest | null;
  onClose: () => void;
  /** Le bouton qui a ouvert la fenêtre : il retrouve le focus à la fermeture (clavier et lecteur d'écran). */
  returnFocusTo: () => HTMLElement | null;
}): ReactNode {
  const t = useTranslations('billing.checkout');
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        closeLabel={t('close')}
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => {
          const target = returnFocusTo();
          if (target !== null) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        {request === null ? null : (
          <CheckoutBody
            workspaceId={workspaceId}
            billing={billing}
            state={state}
            request={request}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
