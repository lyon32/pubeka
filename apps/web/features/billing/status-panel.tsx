'use client';
// Ta formule : l'état en mots simples, la période, la fin de grâce, et l'unique action de l'écran quand elle existe : [Commencer mon essai].
// Un essai déjà utilisé n'a plus de bouton d'essai : on renvoie vers les formules, plus bas sur la même page.
import { Button, Card } from '@pubeka/ui';
import { useLocale, useTranslations } from 'next-intl';
import { useContext } from 'react';
import type { ReactNode } from 'react';
import { ApiError } from '../../lib/api';
import { formatDeadline } from '../shell/access-banner';
import { SessionContext } from '../shell/session-context';
import { useUiLocale } from '../campaigns/money';
import { useStartTrial, type Billing } from './api';
import {
  canStartTrial,
  formatLongDate,
  formatShortDate,
  lastUsableDay,
  type BillingState,
  type WorkspaceStatus,
} from './billing-model';

export function StatusPanel({
  workspaceId,
  billing,
  state,
  workspaceStatus,
}: {
  workspaceId: string;
  billing: Billing;
  state: BillingState;
  workspaceStatus: WorkspaceStatus;
}): ReactNode {
  const t = useTranslations('billing');
  const locale = useUiLocale();
  const start = useStartTrial(workspaceId);

  // « Avant le » appelle l'échéance elle-même, dans le fuseau de la session, comme le bandeau de la coque (même fonction).
  // Les autres dates de fin disent le dernier jour utilisable.
  const timezone = useContext(SessionContext)?.timezone;
  const graceDeadline = formatDeadline(
    billing.grace_until ?? billing.period_end ?? '',
    useLocale(),
    timezone,
  );
  const dateOfState =
    state === 'grace' ? graceDeadline : formatLongDate(lastUsableDay(billing.period_end), locale);
  const showTrial = canStartTrial(billing, workspaceStatus);
  const used = start.error instanceof ApiError && start.error.code === 'trial_already_used';
  // Rien n'a démarré et l'essai a déjà servi : plus de bouton d'essai, le chemin est la liste des formules.
  const trialGone = state === 'none' && !billing.trial.available;
  const showPeriod = billing.period_start !== null && billing.period_end !== null;

  return (
    <Card className="flex flex-col gap-4 sm:p-8">
      {billing.plan === null || billing.plan === 'trial' ? null : (
        <div className="flex flex-col gap-1">
          <p className="text-meta text-muted font-semibold">{t('current.label')}</p>
          <p className="text-ink text-lg font-bold">{t(`plan.${billing.plan}`)}</p>
        </div>
      )}
      <div className="flex flex-col gap-2">
        <h2 className="text-2xl leading-tight font-bold">{t(`state.${state}.title`)}</h2>
        {trialGone || used ? null : (
          <p className="text-muted max-w-[60ch]">
            {t(`state.${state}.body`, { date: dateOfState })}
          </p>
        )}
        {state === 'none' && showTrial ? (
          <p className="text-meta text-muted">
            {t('trial.summary', {
              campaigns: billing.trial.campaigns,
              visuals: billing.trial.visuals,
              days: billing.trial.days,
            })}
          </p>
        ) : null}
      </div>
      {showPeriod ? (
        <dl className="text-meta flex flex-col gap-1">
          <div className="flex flex-wrap gap-x-2">
            <dt className="sr-only">{t('current.label')}</dt>
            <dd className="text-ink font-semibold tabular-nums">
              {t('current.period', {
                start: formatShortDate(billing.period_start, locale),
                end: formatShortDate(lastUsableDay(billing.period_end), locale),
              })}
            </dd>
          </div>
          {billing.grace_until === null || state !== 'grace' ? null : (
            <div className="flex flex-wrap gap-x-2">
              <dd className="text-warn font-semibold tabular-nums">
                {t('current.grace_until', {
                  date: graceDeadline,
                })}
              </dd>
            </div>
          )}
        </dl>
      ) : null}
      {showTrial && !used ? (
        <div className="flex flex-col gap-2">
          {start.isError ? (
            <p role="alert" className="text-meta text-error font-semibold">
              {t('trial.error')}
            </p>
          ) : null}
          <Button
            type="button"
            disabled={start.isPending}
            onClick={() => {
              if (!start.isPending) start.mutate();
            }}
            className="w-full sm:w-auto sm:self-start"
          >
            {start.isPending ? t('trial.starting') : t('trial.start')}
          </Button>
        </div>
      ) : null}
      {trialGone || used ? <TrialUsed /> : null}
    </Card>
  );
}

function TrialUsed(): ReactNode {
  const t = useTranslations('billing.trial');
  return (
    <div role="status" className="border-line flex flex-col gap-1 border-t pt-4">
      <p className="font-bold">{t('used_title')}</p>
      <p className="text-meta text-muted">{t('used_body')}</p>
      <a
        href="#formules"
        className="text-ink mt-1 inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
      >
        {t('choose')}
      </a>
    </div>
  );
}
