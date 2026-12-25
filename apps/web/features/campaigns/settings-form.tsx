'use client';
// Formulaire de l'onglet « Réglages » (S18b) : nom, budget, date de fin, zone, textes et photo d'une publicité déjà lancée. Objectif,
// Page et date de début ne sont pas ici : ils demandent une copie. Avant l'envoi, une fenêtre dit ce que la modification entraîne
// (dépense en hausse, nouvel examen de Meta) ; le serveur exige ces deux confirmations de son côté.
import { minorUnits } from '@pubeka/shared';
import {
  Button,
  cn,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Field,
  formatLocalMoney,
  formatUsdApprox,
} from '@pubeka/ui';
import { Plus, X } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useId, useState, type ReactNode } from 'react';
import type { Campaign } from '../campaign-wizard/proposal-api';
import {
  codePointLength,
  estimateLocalMinor,
  LIMITS,
  parseUsdInput,
} from '../campaign-wizard/proposal-model';
import { TextAreaField } from '../campaign-wizard/text-area-field';
import type { CampaignAds } from './api';
import { FxAttributionLink, useUiLocale } from './money';
import {
  buildSettingsUpdate,
  confirmationsOf,
  OWN_ERRORS,
  SHARED_ERRORS,
  settingsFormOf,
  validateSettings,
  type SettingsForm as FormValues,
  type SettingsUpdateBody,
} from './settings-model';

export function countryName(code: string, locale: string): string {
  try {
    return new Intl.DisplayNames(locale, { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

export interface SettingsFormProps {
  campaign: Campaign;
  today: string;
  photos: CampaignAds['photos'];
  /** Test A/B : textes et photo diffèrent par publicité, ils ne se modifient pas ici. */
  severalAds: boolean;
  pending: boolean;
  /** Message d'échec, sous les champs. */
  failure: ReactNode;
  onSubmit: (body: SettingsUpdateBody) => void;
  onCancel: () => void;
}

const legend = 'tracking-eyebrow text-muted mb-4 text-xs font-bold uppercase';

export function SettingsForm({
  campaign,
  today,
  photos,
  severalAds,
  pending,
  failure,
  onSubmit,
  onCancel,
}: SettingsFormProps): ReactNode {
  const t = useTranslations('campaigns.settings');
  const wizard = useTranslations('campaign.wizard.proposal');
  const common = useTranslations('common');
  const format = useFormatter();
  const ui = useUiLocale();
  const radio = useId();
  const [form, setForm] = useState<FormValues>(() => settingsFormOf(campaign));
  const [showErrors, setShowErrors] = useState(false);
  const [toConfirm, setToConfirm] = useState<SettingsUpdateBody | null>(null);

  const errors = validateSettings(form, campaign, today);
  const shown = (field: string): string | undefined => {
    const key = errors[field];
    if (!showErrors || key === undefined) return undefined;
    const own = OWN_ERRORS.find((value) => value === key);
    if (own !== undefined) return t(`errors.${own}`);
    const shared = SHARED_ERRORS.find((value) => value === key);
    return shared === undefined ? undefined : wizard(`errors.${shared}`);
  };
  const set = <K extends keyof FormValues>(key: K, value: FormValues[K]): void => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const body = buildSettingsUpdate(form, campaign);
  const fx = campaign.cost.fx ?? null;
  const amount = (cents: number): string => {
    const local = fx === null ? null : estimateLocalMinor(cents, fx);
    return local === null || fx === null
      ? formatUsdApprox(cents, ui)
      : formatLocalMoney(local, fx.quote, minorUnits(fx.quote), ui);
  };
  const cents = parseUsdInput(form.budget);
  const countries = campaign.geo.countries ?? [];
  const day = (iso: string): string =>
    iso === ''
      ? '—'
      : format.dateTime(new Date(`${iso}T00:00:00Z`), { dateStyle: 'medium', timeZone: 'UTC' });

  function submit(): void {
    setShowErrors(true);
    if (Object.keys(errors).length > 0 || body === null) return;
    const needs = confirmationsOf(body, campaign);
    if (needs.spend || needs.review) setToConfirm(body);
    else onSubmit(body);
  }

  const needs = toConfirm === null ? null : confirmationsOf(toConfirm, campaign);
  return (
    <form
      aria-label={t('form_label')}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      className="flex flex-col gap-8"
    >
      <Field
        label={t('name')}
        value={form.name}
        maxLength={200}
        error={shown('name')}
        onChange={(event) => {
          set('name', event.target.value);
        }}
      />

      <fieldset className="grid gap-4 sm:grid-cols-2">
        <legend className={legend}>{t('group_spend')}</legend>
        <div className="flex flex-col gap-1">
          <Field
            label={wizard('form.budget')}
            unit={wizard('form.budget_unit')}
            value={form.budget}
            inputMode="decimal"
            maxLength={10}
            error={shown('budget')}
            hint={wizard('form.budget_hint', { amount: cents === null ? '—' : amount(cents) })}
            onChange={(event) => {
              set('budget', event.target.value);
            }}
          />
          {fx === null ? null : <FxAttributionLink />}
        </div>
        <Field
          label={wizard('form.end_date')}
          type="date"
          value={form.endDate}
          min={today}
          error={shown('endDate')}
          onChange={(event) => {
            set('endDate', event.target.value);
          }}
        />
      </fieldset>

      <fieldset className="flex flex-col gap-3">
        <legend className={legend}>{wizard('form.zone')}</legend>
        {countries.length === 0 ? null : (
          <p className="text-meta text-muted">
            {t('countries', {
              countries: countries.map((code) => countryName(code, ui)).join(', '),
            })}
          </p>
        )}
        {form.cities.map((city, index) => (
          <div key={index} className="grid grid-cols-[1fr_6rem_auto] items-start gap-2">
            <Field
              className="min-w-0"
              label={wizard('form.city_name')}
              value={city.name}
              maxLength={100}
              error={shown(`city.${String(index)}.name`)}
              onChange={(event) => {
                set(
                  'cities',
                  form.cities.map((c, i) => (i === index ? { ...c, name: event.target.value } : c)),
                );
              }}
            />
            <Field
              className="min-w-0"
              label={wizard('form.city_radius')}
              value={city.radius}
              inputMode="numeric"
              maxLength={3}
              error={shown(`city.${String(index)}.radius`)}
              onChange={(event) => {
                set(
                  'cities',
                  form.cities.map((c, i) =>
                    i === index ? { ...c, radius: event.target.value } : c,
                  ),
                );
              }}
            />
            <Button
              type="button"
              variant="quiet"
              size="icon"
              aria-label={wizard('actions.remove_city', { name: city.name })}
              onClick={() => {
                set(
                  'cities',
                  form.cities.filter((_, i) => i !== index),
                );
              }}
            >
              <X aria-hidden="true" />
            </Button>
          </div>
        ))}
        {shown('zone') === undefined ? null : (
          <p role="alert" className="text-meta text-error font-semibold">
            {shown('zone')}
          </p>
        )}
        <Button
          type="button"
          variant="quiet"
          size="sm"
          className="self-start"
          onClick={() => {
            set('cities', [...form.cities, { name: '', radius: '10' }]);
          }}
        >
          <Plus aria-hidden="true" />
          {wizard('actions.add_city')}
        </Button>
      </fieldset>

      {severalAds ? (
        <p className="text-meta text-muted">{t('several_ads')}</p>
      ) : (
        <>
          <fieldset className="flex flex-col gap-5">
            <legend className={legend}>{t('group_texts')}</legend>
            <TextAreaField
              label={wizard('form.primary_text')}
              value={form.primaryText}
              error={shown('primaryText')}
              counter={wizard('form.counter', {
                count: codePointLength(form.primaryText),
                max: LIMITS.primaryText,
              })}
              onChange={(event) => {
                set('primaryText', event.target.value);
              }}
            />
            <Field
              label={wizard('form.headline')}
              value={form.headline}
              error={shown('headline')}
              hint={wizard('form.counter', {
                count: codePointLength(form.headline),
                max: LIMITS.headline,
              })}
              onChange={(event) => {
                set('headline', event.target.value);
              }}
            />
            <Field
              label={wizard('form.description')}
              value={form.description}
              error={shown('description')}
              hint={wizard('form.counter', {
                count: codePointLength(form.description),
                max: LIMITS.description,
              })}
              onChange={(event) => {
                set('description', event.target.value);
              }}
            />
          </fieldset>

          {photos.length < 2 ? null : (
            <fieldset>
              <legend className={legend}>{t('photo')}</legend>
              <div className="flex flex-wrap gap-3">
                {photos.map((photo, index) => {
                  const checked =
                    form.photo === null ? photo.current : form.photo === photo.source_id;
                  return (
                    <label
                      key={photo.source_id}
                      className={cn(
                        'has-focus-visible:outline-focus relative w-24 cursor-pointer rounded-md border-2 p-1 has-focus-visible:outline-2 has-focus-visible:outline-offset-2',
                        checked ? 'border-ink' : 'border-line',
                      )}
                    >
                      <input
                        type="radio"
                        name={radio}
                        className="sr-only"
                        checked={checked}
                        onChange={() => {
                          set('photo', photo.current ? null : photo.source_id);
                        }}
                      />
                      {/* eslint-disable-next-line @next/next/no-img-element -- adresse signée temporaire du stockage, pas une image du site */}
                      <img
                        src={photo.url}
                        alt={t('photo_alt', { number: index + 1 })}
                        className="aspect-[4/5] w-full rounded-sm object-cover"
                      />
                      <span className="text-muted block pt-1 text-center text-xs font-semibold">
                        {photo.current
                          ? t('photo_current')
                          : checked
                            ? t('photo_chosen')
                            : t('photo_number', { number: index + 1 })}
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          )}
        </>
      )}

      <div className="flex flex-col gap-3">
        <div aria-live="polite">{failure}</div>
        <div className="flex flex-col gap-3 sm:flex-row">
          <Button type="submit" className="w-full sm:w-auto" disabled={pending || body === null}>
            {pending ? t('saving') : t('save')}
          </Button>
          <Button
            type="button"
            variant="quiet"
            className="w-full sm:w-auto"
            disabled={pending}
            onClick={onCancel}
          >
            {t('cancel')}
          </Button>
        </div>
      </div>

      <Dialog
        open={toConfirm !== null}
        onOpenChange={(open) => {
          if (!open) setToConfirm(null);
        }}
      >
        <DialogContent closeLabel={common('close')}>
          <DialogTitle>{t('confirm_title')}</DialogTitle>
          <DialogDescription>{t('confirm_intro')}</DialogDescription>
          <ul className="mt-4 flex list-disc flex-col gap-2 pl-5 text-sm">
            {needs?.spend === true ? (
              <li>
                {t('confirm_spend', {
                  before: amount(campaign.daily_budget_usd_cents ?? 0),
                  after: amount(
                    toConfirm?.daily_budget_usd_cents ?? campaign.daily_budget_usd_cents ?? 0,
                  ),
                  end: day(toConfirm?.end_date ?? campaign.end_date ?? ''),
                })}
              </li>
            ) : null}
            {needs?.review === true ? (
              <li>
                {t(campaign.status === 'paused' ? 'confirm_review_paused' : 'confirm_review')}
              </li>
            ) : null}
          </ul>
          <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <DialogClose asChild>
              <Button type="button" variant="quiet">
                {t('cancel')}
              </Button>
            </DialogClose>
            <Button
              type="button"
              onClick={() => {
                if (toConfirm === null || needs === null) return;
                setToConfirm(null);
                onSubmit({
                  ...toConfirm,
                  ...(needs.spend ? { confirm_spend: true } : {}),
                  ...(needs.review ? { confirm_review: true } : {}),
                });
              }}
            >
              {t('confirm_send')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </form>
  );
}
