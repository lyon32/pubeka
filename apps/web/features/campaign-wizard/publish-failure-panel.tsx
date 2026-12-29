'use client';
// Un échec de publication, tel que l'écran « Publier » le montre (APPFLOW §8.6) : ce qui s'est passé en une phrase, ce que devient la
// campagne et le quota, et l'action proposée. Jamais de code technique, jamais de message brut de Meta : le titre et le message d'une
// erreur connue sont ceux que le serveur a déjà traduits.
import {
  Button,
  buttonVariants,
  Card,
  cn,
  formatLocalMoney,
  formatUsdApprox,
  type UiLocale,
} from '@pubeka/ui';
import { minorUnits } from '@pubeka/shared';
import { AlertTriangle } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import Link from 'next/link';
import type { ReactNode } from 'react';
import type { PublishFailure, PublishFailureKind } from './publish-errors';
import { typographic } from './typography';

export interface FailurePanelProps {
  failure: PublishFailure;
  campaignId: string;
  busy: boolean;
  onGuide: (slug: 'payment-method' | 'ad-account-currency') => void;
  onRetry: () => void;
  onConfirmTotal: (total: { amount_minor: number; currency: string }) => void;
  onBackToProposal: () => void;
  /** Étape Visuel : choisir un autre visuel. */
  onBackToVisual: () => void;
  onSources: () => void;
}

type KeyedKind = Exclude<PublishFailureKind, 'liability' | 'meta_known' | 'unknown' | 'no_answer'>;

const LINKS: Partial<Record<KeyedKind, string>> = {
  reconnect: '/reglages/comptes-meta',
  not_connected: '/reglages/comptes-meta',
  quota: '/abonnement',
  page_limit: '/reglages/pages',
  page_lost: '/reglages/comptes-meta',
  page_no_ads_right: '/reglages/pages',
  choice_pages: '/reglages/pages',
  choice_members: '/reglages/equipe',
  account_currency: '/reglages/comptes-meta',
  read_only: '/abonnement',
};

export function FailurePanel(props: FailurePanelProps): ReactNode {
  const { failure } = props;
  const t = useTranslations('campaign.wizard.publish.errors');
  const billing = useTranslations('billing');
  const locale = useLocale();
  const ui: UiLocale = locale === 'en' ? 'en' : 'fr';

  const heading = (title: string, body: string | null): ReactNode => (
    <>
      <h2 className="text-title flex items-start gap-2 text-lg font-bold">
        <AlertTriangle aria-hidden="true" className="mt-1 size-5 shrink-0" />
        {typographic(title, locale)}
      </h2>
      {body === null ? null : <p className="text-muted">{typographic(body, locale)}</p>}
    </>
  );

  // Meta a répondu avec une erreur connue : sa traduction simple, quota non décompté.
  if (failure.kind === 'meta_known') {
    return (
      <Card role="alert" className="flex flex-col gap-3">
        {heading(
          failure.metaTitle ?? t('meta_known.title_fallback'),
          failure.metaMessage ?? t('meta_known.body_fallback'),
        )}
        <Button
          type="button"
          variant="quiet"
          className="self-start"
          disabled={props.busy}
          onClick={props.onRetry}
        >
          {t('meta_known.action')}
        </Button>
      </Card>
    );
  }
  // Aucune réponse : résultat incertain, l'écran dit de vérifier avant de renvoyer (la même clé retrouve la même publication).
  if (failure.kind === 'no_answer') {
    return (
      <Card role="alert" className="flex flex-col gap-3">
        {heading(t('no_answer.title'), t('no_answer.body'))}
        <Button
          type="button"
          variant="quiet"
          className="w-full sm:w-auto sm:self-start"
          disabled={props.busy}
          onClick={props.onRetry}
        >
          {t('no_answer.action')}
        </Button>
      </Card>
    );
  }
  // Erreur inconnue : message général et ticket proposé.
  if (failure.kind === 'unknown') {
    return (
      <Card role="alert" className="flex flex-col gap-3">
        {failure.uncertain === true
          ? heading(t('uncertain.title'), t('uncertain.body'))
          : heading(t('unknown.title'), t('unknown.body'))}
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button
            type="button"
            variant="quiet"
            className="w-full sm:w-auto"
            disabled={props.busy}
            onClick={props.onRetry}
          >
            {t('unknown.action')}
          </Button>
          <Link
            href="/support"
            prefetch={false}
            className={cn(buttonVariants({ variant: 'quiet' }), 'w-full sm:w-auto')}
          >
            {t('unknown.support')}
          </Link>
        </div>
      </Card>
    );
  }
  if (failure.kind === 'liability') return null;

  const kind: KeyedKind = failure.kind;
  const total = failure.newTotal ?? null;
  const amount =
    total === null
      ? ''
      : `${formatLocalMoney(total.amount_minor, total.currency, minorUnits(total.currency), ui)} · ${formatUsdApprox(total.usd_cents, ui)}`;
  const quota = failure.quota ?? null;
  const quotaCount = quota === null ? null : (quota.limit ?? quota.used);
  const quotaPlanName =
    quota?.upgradeTo === null || quota === null ? '' : billing(`plan.${quota.upgradeTo}`);
  const quotaAction =
    quota === null
      ? null
      : quota.reason === 'trial_not_started'
        ? t('quota.trial_action')
        : quota.upgradeTo === null
          ? null
          : t('quota.action', { plan: quotaPlanName });
  const body =
    kind === 'quota' && quota !== null
      ? quota.reason === 'trial_not_started'
        ? t('quota.trial_body')
        : quota.upgradeTo === null
          ? t('quota.body_none')
          : t('quota.body', { plan: quotaPlanName })
      : kind === 'visual_unusable'
        ? t(`visual_unusable.${failure.defect ?? 'render_missing'}.body`)
        : kind === 'ad_account_changed'
          ? t('ad_account_changed.body', { name: failure.accountName ?? '' })
          : kind === 'total_changed'
            ? total === null
              ? t('total_changed.body_nofx')
              : t('total_changed.body', { amount })
            : t(`${kind}.body`);
  const link = LINKS[kind];

  const title =
    kind === 'quota' && quota !== null
      ? quota.reason === 'trial_not_started'
        ? t('quota.trial_title')
        : quotaCount === null
          ? t('quota.title_nocount')
          : t('quota.title', { count: quotaCount })
      : kind === 'visual_unusable'
        ? t(`visual_unusable.${failure.defect ?? 'render_missing'}.title`)
        : kind === 'currency_unsupported'
          ? t('currency_unsupported.title', { currency: failure.currency ?? '' })
          : t(`${kind}.title`);

  return (
    <Card role="alert" className="flex flex-col gap-3">
      {heading(title, body)}
      {kind === 'fields' && failure.fields !== undefined ? (
        <ul className="text-meta flex list-disc flex-col gap-1 pl-5">
          {failure.fields.map((item) => (
            <li key={`${item.field}-${item.message}`}>{typographic(item.message, locale)}</li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        {kind === 'no_payment_method' ? (
          <Button
            type="button"
            className="w-full sm:w-auto"
            onClick={() => {
              props.onGuide('payment-method');
            }}
          >
            {t('no_payment_method.action')}
          </Button>
        ) : null}
        {kind === 'currency_unsupported' ? (
          <Button
            type="button"
            className="w-full sm:w-auto"
            onClick={() => {
              props.onGuide('ad-account-currency');
            }}
          >
            {t('currency_unsupported.action')}
          </Button>
        ) : null}
        {kind === 'unverified' ? (
          <Link
            href="/support"
            prefetch={false}
            className={cn(buttonVariants({ variant: 'quiet' }), 'w-full sm:w-auto')}
          >
            {t('unverified.action')}
          </Link>
        ) : null}
        {link === undefined ||
        kind === 'publish_disabled' ||
        kind === 'ad_account_changed' ? null : kind === 'quota' ? (
          // Quota : « Voir l'abonnement » sans essai ; « Passer à <formule> » d'après le serveur ; aucune formule proposée sinon.
          quotaAction === null ? null : (
            <Link
              href={link}
              className={cn(buttonVariants({ variant: 'primary' }), 'w-full sm:w-auto')}
            >
              {quotaAction}
            </Link>
          )
        ) : (
          <Link
            href={link}
            className={cn(buttonVariants({ variant: 'primary' }), 'w-full sm:w-auto')}
          >
            {t(`${kind}.action`)}
          </Link>
        )}
        {kind === 'total_changed' && total !== null ? (
          <Button
            type="button"
            className="w-full sm:w-auto"
            disabled={props.busy}
            onClick={() => {
              props.onConfirmTotal({ amount_minor: total.amount_minor, currency: total.currency });
            }}
          >
            {t('total_changed.action')}
          </Button>
        ) : null}
        {kind === 'fields' || kind === 'budget_too_low' ? (
          <Button
            type="button"
            variant="quiet"
            className="w-full sm:w-auto"
            onClick={props.onBackToProposal}
          >
            {t(`${kind}.action`)}
          </Button>
        ) : null}
        {kind === 'visual_expired' ? (
          <Button
            type="button"
            variant="quiet"
            className="w-full sm:w-auto"
            onClick={props.onSources}
          >
            {t('visual_expired.action')}
          </Button>
        ) : null}
        {kind === 'visual_unusable' ||
        kind === 'visual_required' ||
        kind === 'ai_visual_expired' ? (
          <Button type="button" className="w-full sm:w-auto" onClick={props.onBackToVisual}>
            {t(kind === 'visual_unusable' ? 'visual_unusable.action' : `${kind}.action`)}
          </Button>
        ) : null}
        {kind === 'visual_unusable' &&
        failure.defect === 'text_overflow' &&
        failure.visualId !== undefined ? (
          <Link
            href={`/visuels/${failure.visualId}`}
            className={cn(buttonVariants({ variant: 'quiet' }), 'w-full sm:w-auto')}
          >
            {t('visual_unusable.fix')}
          </Link>
        ) : null}
        {kind === 'fx_not_available' || kind === 'rate_limited' ? (
          <Button
            type="button"
            variant="quiet"
            className="w-full sm:w-auto"
            disabled={props.busy}
            onClick={props.onRetry}
          >
            {t(`${kind}.action`)}
          </Button>
        ) : null}
        {kind === 'already_published' || kind === 'in_progress' ? (
          <Link
            href={`/campagnes/${props.campaignId}`}
            className={cn(buttonVariants({ variant: 'quiet' }), 'w-full sm:w-auto')}
          >
            {t(`${kind}.action`)}
          </Link>
        ) : null}
      </div>
    </Card>
  );
}
