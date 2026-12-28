'use client';
// Onglet « Réglages » (APPFLOW §11.3) : ce qui a été publié, et sa modification sans recréer la publicité (S18b). Meta est appelé d'abord
// par le serveur : l'écran montre toujours les valeurs enregistrées, dit ce qui a été appliqué quand une partie échoue, et ne renvoie
// jamais tout seul une demande au résultat incertain (EC-META-05). Objectif, Page et date de début : « Dupliquer ».
import { Button, buttonVariants, Card, cn } from '@pubeka/ui';
import Link from 'next/link';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../../lib/api';
import type { Campaign } from '../campaign-wizard/proposal-api';
import { useCampaignAds, useModifyCampaign } from './api';
import { choiceLinkOf, controlFailureOf } from './control-errors';
import { FxAttributionLink, moneyText, useUiLocale } from './money';
import { countryName, SettingsForm } from './settings-form';
import {
  MODIFIABLE_STATUSES,
  sameSettings,
  updateFailureOf,
  type SettingsUpdateBody,
} from './settings-model';

/** Le formulaire est long : le résultat de l'envoi est amené à l'écran et lu par les lecteurs d'écran. */
function showResult(node: HTMLElement | null): void {
  node?.focus();
}

/** Date du jour (AAAA-MM-JJ) dans le fuseau de la personne. */
function localToday(): string {
  const now = new Date();
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${String(now.getFullYear())}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

export function SettingsTab({
  workspaceId,
  campaign,
  canAct,
  writable,
}: {
  workspaceId: string;
  campaign: Campaign;
  canAct: boolean;
  writable: boolean;
}): ReactNode {
  const t = useTranslations('campaigns.settings');
  const update = useModifyCampaign(workspaceId, campaign.id);
  // Campagne telle qu'elle était à l'ouverture du formulaire : ce qui a changé se mesure par rapport à elle.
  const [opened, setOpened] = useState<Campaign | null>(null);
  const ads = useCampaignAds(workspaceId, campaign.id, opened !== null);
  // `Idempotency-Key` de CETTE intention : renouvelée dès que le serveur a répondu.
  const key = useRef<string | null>(null);
  const modifiable = MODIFIABLE_STATUSES.includes(campaign.status);

  const send = (body: SettingsUpdateBody): void => {
    if (opened === null) return;
    key.current ??= crypto.randomUUID();
    update.mutate(
      {
        key: key.current,
        // Le statut a pu bouger sans que les réglages changent : la version récente convient. Sinon, le serveur répondra 409.
        body: {
          ...body,
          version: sameSettings(opened, campaign) ? campaign.version : opened.version,
        },
      },
      {
        onSuccess: () => {
          key.current = null;
          setOpened(null);
        },
        onError: (error) => {
          if (error instanceof ApiError) key.current = null;
          // Une partie est passée, ou on ne sait pas : retour aux valeurs enregistrées, jamais un second envoi à l'aveugle.
          const failure = updateFailureOf(error);
          if (failure.applied.length > 0 || failure.uncertain) setOpened(null);
        },
      },
    );
  };

  const failure = update.isError ? <UpdateFailureCard error={update.error} /> : null;
  if (opened !== null) {
    return (
      <Card>
        {ads.data === undefined && !ads.isError ? (
          <p role="status" className="text-meta text-muted">
            {t('loading')}
          </p>
        ) : (
          <SettingsForm
            campaign={opened}
            today={localToday()}
            photos={ads.data?.photos ?? []}
            severalAds={(ads.data?.data.length ?? 1) > 1}
            pending={update.isPending}
            failure={failure}
            onSubmit={send}
            onCancel={() => {
              update.reset();
              setOpened(null);
            }}
          />
        )}
      </Card>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {failure}
      {update.isSuccess ? (
        <Card
          ref={showResult}
          tabIndex={-1}
          role="status"
          className="flex scroll-mt-24 flex-col gap-1 outline-none"
        >
          <p className="font-semibold">{t('saved_title')}</p>
          <p className="text-meta text-muted">
            {t(campaign.status === 'in_review' ? 'saved_review' : 'saved_body')}
          </p>
        </Card>
      ) : null}
      <SettingsSummary campaign={campaign}>
        {canAct && modifiable ? (
          <Button
            type="button"
            className="w-full self-start sm:w-auto"
            disabled={!writable}
            onClick={() => {
              update.reset();
              setOpened(campaign);
            }}
          >
            {t('edit')}
          </Button>
        ) : null}
        <p className="text-meta text-muted">{t(modifiable ? 'frozen' : 'how_to_change')}</p>
      </SettingsSummary>
    </div>
  );
}

function UpdateFailureCard({ error }: { error: unknown }): ReactNode {
  const t = useTranslations('campaigns.settings');
  const errors = useTranslations('campaigns.errors');
  const failure = updateFailureOf(error);
  const control = controlFailureOf(error);
  const choice = choiceLinkOf(control.kind);
  return (
    <Card
      ref={showResult}
      tabIndex={-1}
      role="alert"
      className="border-error flex scroll-mt-24 flex-col gap-1 outline-none"
    >
      <p className="text-error font-semibold">
        {failure.kind === 'other'
          ? (control.metaTitle ?? errors(control.kind))
          : t(`failure.${failure.kind}`)}
      </p>
      {control.metaMessage === undefined ? null : <p className="text-sm">{control.metaMessage}</p>}
      {failure.applied.length === 0 ? null : (
        <p className="text-sm">
          {t('failure.applied', {
            fields: failure.applied.map((field) => t(`field.${field}`)).join(', '),
          })}
        </p>
      )}
      <p className="text-meta text-muted">
        {failure.uncertain
          ? t('failure.uncertain')
          : failure.applied.length > 0
            ? t('failure.rest_not_applied')
            : errors('nothing_changed')}
      </p>
      {choice === null ? null : (
        <Link
          href={choice.href}
          className={cn(
            buttonVariants({ variant: 'primary' }),
            'mt-2 w-full sm:w-auto sm:self-start',
          )}
        >
          {errors(choice.action)}
        </Link>
      )}
    </Card>
  );
}

function SettingsSummary({
  campaign,
  children,
}: {
  campaign: Campaign;
  children: ReactNode;
}): ReactNode {
  const t = useTranslations('campaigns.settings');
  const format = useFormatter();
  const locale = useLocale();
  const ui = useUiLocale();
  const day = (iso: string): string =>
    format.dateTime(new Date(`${iso}T00:00:00Z`), { dateStyle: 'medium', timeZone: 'UTC' });
  const daily = campaign.cost.daily ?? null;
  const countries = campaign.geo.countries ?? [];
  const cities = campaign.geo.cities ?? [];

  const description = campaign.copy.description ?? '';

  const rows: [string, ReactNode][] = [
    [t('budget'), daily === null ? t('unknown') : t('per_day', { amount: moneyText(daily, ui) })],
    [
      t('dates'),
      campaign.start_date && campaign.end_date
        ? t('from_to', { from: day(campaign.start_date), to: day(campaign.end_date) })
        : t('unknown'),
    ],
    [
      t('zone'),
      countries.length + cities.length === 0
        ? t('unknown')
        : [
            ...countries.map((code) => countryName(code, locale)),
            ...cities.map((city) => `${city.name} (${String(city.radius_km)} km)`),
          ].join(', '),
    ],
    [t('headline'), campaign.copy.headline ?? t('unknown')],
    [t('primary_text'), campaign.copy.primary_text ?? t('unknown')],
    [t('description'), description === '' ? t('none') : description],
  ];

  return (
    <Card className="flex flex-col gap-4">
      <dl className="grid gap-4 sm:grid-cols-[12rem_1fr]">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-meta text-muted">{label}</dt>
            <dd className="font-semibold break-words">{value}</dd>
          </div>
        ))}
      </dl>
      {(daily?.local_minor ?? null) === null ? null : <FxAttributionLink />}
      {children}
    </Card>
  );
}
