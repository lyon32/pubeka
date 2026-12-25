'use client';
// Panneau « Créer un visuel » (APPFLOW §9.1), réutilisable : page /visuels/nouveau et étape Visuel de l'assistant.
// Une seule action principale : « Générer 3 visuels ». Le coût vient du catalogue ; le serveur recalcule et fait foi.
import { Button, buttonVariants, Card, cn, ModelCard } from '@pubeka/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import { uploadFile } from '../campaign-wizard/api';
import { ApiError } from '../../lib/api';
import {
  TEXT_ROLES,
  useBalance,
  useCreateGeneration,
  useMediaModels,
  type GenerationBody,
  type MediaModel,
} from './api';
import {
  cheaperAffordable,
  creditsAfter,
  creditsMissing,
  makeKeyKeeper,
  totalCredits,
  type Level,
} from './model';

export const VISUAL_COUNT = 3;
type Usage = 'product' | 'text';
type TextRole = (typeof TEXT_ROLES)[number];

export interface CreateVisualPanelProps {
  workspaceId: string;
  /** Espace en lecture seule ou rôle lecteur : le panneau explique et ne propose aucune action qui échoue. */
  canWrite: boolean;
  campaignId?: string;
  /** Textes préremplis (proposition choisie, réponses du client) : modifiables, jamais inventés ici. */
  initialCopy?: Partial<Record<TextRole, string>>;
  /** « Similaire » / « 3 autres » : le serveur reprend direction, textes et photo du visuel source. */
  similarToVisualId?: string;
  /** Appelé avec l'identifiant de la génération créée (202). */
  onDone: (generationId: string) => void;
}

const QUESTIONS = [
  {
    id: 'style',
    label: 'q_style',
    options: [
      ['clean', 'q_style_clean'],
      ['bold', 'q_style_bold'],
      ['premium', 'q_style_premium'],
    ],
  },
  {
    id: 'mood',
    label: 'q_mood',
    options: [
      ['warm', 'q_mood_warm'],
      ['fresh', 'q_mood_fresh'],
      ['festive', 'q_mood_festive'],
    ],
  },
  {
    id: 'colors',
    label: 'q_colors',
    options: [
      ['brand', 'q_colors_brand'],
      ['warm', 'q_colors_warm'],
      ['sober', 'q_colors_sober'],
    ],
  },
  {
    id: 'people',
    label: 'q_people',
    options: [
      ['yes', 'q_people_yes'],
      ['no', 'q_people_no'],
      ['any', 'q_people_any'],
    ],
  },
] as const;

function pickDefault(models: readonly MediaModel[]): MediaModel | null {
  return models.find((m) => m.recommended === true) ?? models[0] ?? null;
}

function Radio({
  name,
  value,
  checked,
  label,
  onChange,
  disabled,
  extra,
}: {
  name: string;
  value: string;
  checked: boolean;
  label: string;
  onChange: () => void;
  disabled?: boolean;
  extra?: ReactNode;
}): ReactNode {
  return (
    <label
      className={cn(
        'has-[:focus-visible]:outline-focus flex min-h-11 flex-1 cursor-pointer items-center gap-2 rounded-md border px-3 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2',
        checked ? 'border-focus border-2' : 'border-line',
        disabled ? 'cursor-not-allowed opacity-50' : null,
      )}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="accent-focus size-5 focus-visible:outline-none"
      />
      <span className="text-sm font-semibold">{label}</span>
      {extra}
    </label>
  );
}

type ErrKey = 'err_busy' | 'err_photo_gone' | 'err_unavailable' | 'err_limit' | 'err_generic';
function errorKey(error: unknown): ErrKey {
  if (error instanceof ApiError) {
    if (error.status === 429) return 'err_busy';
    if (error.code === 'product_photo_gone' || error.problem?.meta?.reason === 'product_photo_gone')
      return 'err_photo_gone';
    if (error.status === 503 || error.code === 'provider_unavailable') return 'err_unavailable';
    if (error.code === 'daily_limit_reached') return 'err_limit';
  }
  return 'err_generic';
}

export function CreateVisualPanel({
  workspaceId,
  canWrite,
  campaignId,
  initialCopy,
  similarToVisualId,
  onDone,
}: CreateVisualPanelProps): ReactNode {
  const t = useTranslations('generation.create');
  const [usage, setUsage] = useState<Usage>('product');
  const [chosenModel, setChosenModel] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [level, setLevel] = useState<Level>('standard');
  const [productPath, setProductPath] = useState<string | null>(null);
  const [refPaths, setRefPaths] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState(false);
  const [copy, setCopy] = useState<Partial<Record<TextRole, string>>>(initialCopy ?? {});
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const keeper = useRef(makeKeyKeeper());
  // Garde synchrone : deux appuis avant le prochain affichage ne partent qu'une fois.
  const sending = useRef(false);

  const models = useMediaModels(usage);
  const balance = useBalance(workspaceId);
  const create = useCreateGeneration(workspaceId);

  const list = models.data ?? [];
  const model = list.find((m) => m.id === chosenModel) ?? pickDefault(list);
  const total = model === null ? null : totalCredits(model, level, VISUAL_COUNT);
  const bal = balance.data;
  const missing = total !== null && bal !== undefined ? creditsMissing(bal, total) : 0;
  const cheaper =
    missing > 0 && bal !== undefined && total !== null
      ? cheaperAffordable(list, level, VISUAL_COUNT, total, bal)
      : null;
  const levelInfo = model?.levels.find((l) => l.level === level);
  const maxRefs = model?.max_references ?? 0;
  const needsPhoto = usage === 'product' && similarToVisualId === undefined;
  const shown = showAll ? list : list.slice(0, 3);

  if (!canWrite) {
    return (
      <Card role="status" className="flex flex-col gap-2">
        <h2 className="text-title text-lg font-bold">{t('title')}</h2>
        <p className="text-muted">{t('read_only')}</p>
      </Card>
    );
  }

  async function onFile(event: ChangeEvent<HTMLInputElement>, purpose: 'source' | 'reference') {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file === undefined) return;
    setUploading(true);
    setUploadError(false);
    try {
      const path = await uploadFile(workspaceId, file, purpose);
      if (purpose === 'source') setProductPath(path);
      else setRefPaths((p) => [...p, path].slice(0, maxRefs));
    } catch {
      setUploadError(true);
    } finally {
      setUploading(false);
    }
  }

  function submit(): void {
    if (model === null || total === null || create.isPending || sending.current) return;
    sending.current = true;
    const filledCopy = Object.fromEntries(
      TEXT_ROLES.flatMap((r) => {
        const v = copy[r]?.trim();
        return v === undefined || v === '' ? [] : [[r, v]];
      }),
    );
    const body: GenerationBody = {
      capability: usage === 'product' ? 'c2_reference_to_image' : 'c1_text_to_image',
      model_id: model.id,
      level,
      count: VISUAL_COUNT,
      format: '4:5',
      ...(campaignId === undefined ? {} : { campaign_id: campaignId }),
      ...(usage === 'product' && productPath !== null ? { product_image_path: productPath } : {}),
      ...(refPaths.length > 0 ? { reference_paths: refPaths } : {}),
      ...(similarToVisualId === undefined ? {} : { similar_to_visual_id: similarToVisualId }),
      ...(Object.keys(answers).length > 0
        ? {
            answers: Object.entries(answers).map(([question_id, answer]) => ({
              question_id,
              answer,
            })),
          }
        : {}),
      ...(Object.keys(filledCopy).length > 0 ? { copy: filledCopy } : {}),
    };
    // Une clé par action voulue : un second appui sur le même bouton rend la même génération, jamais une seconde.
    create.mutate(
      { body, key: keeper.current.keyFor(body) },
      {
        onSuccess: (generation) => {
          keeper.current.release();
          onDone(generation.id);
        },
        onSettled: () => {
          sending.current = false;
        },
      },
    );
  }

  const blocked =
    model === null ||
    total === null ||
    bal === undefined ||
    missing > 0 ||
    uploading ||
    (needsPhoto && productPath === null) ||
    create.isPending;

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-title text-2xl font-bold">{t('title')}</h1>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-title mb-2 font-bold">{t('usage_legend')}</legend>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Radio
            name="usage"
            value="product"
            checked={usage === 'product'}
            label={t('usage_product')}
            onChange={() => {
              setUsage('product');
            }}
          />
          <Radio
            name="usage"
            value="text"
            checked={usage === 'text'}
            label={t('usage_text')}
            onChange={() => {
              setUsage('text');
            }}
          />
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Link href="/visuels" className={cn(buttonVariants({ variant: 'quiet' }), 'flex-1')}>
            {t('usage_edit')}
          </Link>
          <button
            type="button"
            disabled
            aria-disabled="true"
            className="border-line text-muted flex min-h-11 flex-1 items-center justify-center gap-2 rounded-md border px-3 text-sm font-semibold opacity-60"
          >
            {t('usage_video')}
            <span className="rounded-pill bg-panel border-line border px-2 py-0.5 text-xs">
              {t('soon')}
            </span>
          </button>
        </div>
      </fieldset>

      <fieldset className="flex flex-col gap-3">
        <legend className="text-title mb-2 font-bold">{t('models_legend')}</legend>
        {models.isPending ? (
          <p role="status" className="text-muted">
            {t('models_loading')}
          </p>
        ) : models.isError ? (
          <div role="alert" className="flex flex-col gap-2">
            <p>{t('models_error')}</p>
            <Button
              type="button"
              variant="quiet"
              onClick={() => {
                void models.refetch();
              }}
            >
              {t('retry')}
            </Button>
          </div>
        ) : list.length === 0 ? (
          <p role="status" className="text-muted">
            {t('models_empty')}
          </p>
        ) : (
          <>
            {shown.map((m) => {
              const cost = totalCredits(m, level, VISUAL_COUNT);
              const lv = m.levels.find((l) => l.level === level);
              return (
                <ModelCard
                  key={m.id}
                  name="model"
                  value={m.id}
                  checked={model?.id === m.id}
                  onChange={() => {
                    setChosenModel(m.id);
                  }}
                  title={m.display_name}
                  provider={m.provider}
                  description={m.card?.for ?? ''}
                  pros={m.card?.pros ?? []}
                  cons={m.card?.cons ?? []}
                  disabled={cost === null}
                  {...(m.recommended === true ? { recommendedLabel: t('recommended') } : {})}
                  costLabel={cost === null ? '—' : t('summary_cost_value', { credits: cost })}
                  {...(lv?.est_seconds === undefined
                    ? {}
                    : {
                        costDetail: t('cost_detail', {
                          count: VISUAL_COUNT,
                          seconds: lv.est_seconds,
                        }),
                      })}
                />
              );
            })}
            {list.length > 3 ? (
              <Button
                type="button"
                variant="quiet"
                aria-expanded={showAll}
                onClick={() => {
                  setShowAll((v) => !v);
                }}
              >
                {showAll ? t('see_fewer') : t('see_all')}
              </Button>
            ) : null}
          </>
        )}
      </fieldset>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-title mb-2 font-bold">{t('level_legend')}</legend>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Radio
            name="level"
            value="standard"
            checked={level === 'standard'}
            label={t('level_standard')}
            onChange={() => {
              setLevel('standard');
            }}
          />
          <Radio
            name="level"
            value="high"
            checked={level === 'high'}
            label={t('level_high')}
            onChange={() => {
              setLevel('high');
            }}
            disabled={model !== null && !model.levels.some((l) => l.level === 'high')}
          />
        </div>
      </fieldset>

      {usage === 'product' ? (
        <fieldset className="flex flex-col gap-3">
          <legend className="text-title mb-2 font-bold">{t('photo_legend')}</legend>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-semibold">{t('photo_label')}</span>
            <span className="text-meta text-muted">{t('photo_hint')}</span>
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              disabled={uploading}
              onChange={(e) => {
                void onFile(e, 'source');
              }}
              className="border-field-line min-h-11 rounded-md border p-2 text-sm"
            />
          </label>
          {productPath !== null ? (
            <p role="status" className="text-meta font-semibold">
              {t('photo_done')}
            </p>
          ) : null}
          {maxRefs > 0 ? (
            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-semibold">{t('refs_label', { max: maxRefs })}</span>
              <span className="text-meta text-muted">
                {t('refs_hint')} · {t('refs_count', { count: refPaths.length, max: maxRefs })}
              </span>
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                disabled={uploading || refPaths.length >= maxRefs}
                onChange={(e) => {
                  void onFile(e, 'reference');
                }}
                className="border-field-line min-h-11 rounded-md border p-2 text-sm"
              />
            </label>
          ) : null}
          {uploading ? (
            <p role="status" className="text-meta text-muted">
              {t('uploading')}
            </p>
          ) : null}
          {uploadError ? (
            <p role="alert" className="text-meta text-error font-semibold">
              {t('upload_failed')}
            </p>
          ) : null}
        </fieldset>
      ) : null}

      <fieldset className="flex flex-col gap-3">
        <legend className="text-title mb-2 font-bold">{t('copy_legend')}</legend>
        <p className="text-meta text-muted">{t('copy_hint')}</p>
        {TEXT_ROLES.map((role) => (
          <label key={role} className="flex flex-col gap-1">
            <span className="text-sm font-semibold">{t(`copy_${role}`)}</span>
            <input
              type="text"
              maxLength={120}
              value={copy[role] ?? ''}
              onChange={(e) => {
                setCopy((c) => ({ ...c, [role]: e.target.value }));
              }}
              className="border-field-line bg-panel text-ink focus-visible:outline-focus min-h-11 rounded-md border px-3 focus-visible:outline-2"
            />
          </label>
        ))}
      </fieldset>

      <fieldset className="flex flex-col gap-4">
        <legend className="text-title mb-2 font-bold">{t('questions_legend')}</legend>
        <p className="text-meta text-muted">{t('questions_hint')}</p>
        {QUESTIONS.map((q) => (
          <div key={q.id} role="radiogroup" aria-label={t(q.label)} className="flex flex-col gap-2">
            <p className="text-sm font-semibold">{t(q.label)}</p>
            <div className="flex flex-col gap-2 sm:flex-row">
              {q.options.map(([o, key]) => {
                const label = t(key);
                return (
                  <Radio
                    key={o}
                    name={`q-${q.id}`}
                    value={o}
                    label={label}
                    checked={answers[q.id] === label}
                    onChange={() => {
                      setAnswers((a) => ({ ...a, [q.id]: label }));
                    }}
                  />
                );
              })}
            </div>
          </div>
        ))}
      </fieldset>

      <section
        aria-labelledby="gen-summary"
        className="bg-panel border-line flex flex-col gap-3 rounded-lg border p-4"
      >
        <h2 id="gen-summary" className="text-title font-bold">
          {t('summary_title')}
        </h2>
        {model !== null && total !== null ? (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted">{t('summary_model')}</dt>
            <dd className="font-semibold">{model.display_name}</dd>
            <dt className="text-muted">{t('summary_level')}</dt>
            <dd className="font-semibold">{t(`level_${level}`)}</dd>
            <dt className="text-muted">{t('summary_count')}</dt>
            <dd className="font-semibold">{t('summary_count_value', { count: VISUAL_COUNT })}</dd>
            {levelInfo?.est_seconds === undefined ? null : (
              <>
                <dt className="text-muted">{t('summary_duration')}</dt>
                <dd className="font-semibold">
                  {t('summary_duration_value', { seconds: levelInfo.est_seconds })}
                </dd>
              </>
            )}
            <dt className="text-muted">{t('summary_cost')}</dt>
            <dd className="font-semibold tabular-nums">
              {t('summary_cost_value', { credits: total })}
            </dd>
            {bal === undefined ? null : (
              <>
                <dt className="text-muted">{t('summary_after')}</dt>
                <dd className="font-semibold tabular-nums">{creditsAfter(bal, total)}</dd>
              </>
            )}
          </dl>
        ) : null}
        {balance.isError ? (
          <div role="alert" className="flex flex-col gap-2">
            <p className="text-meta">{t('summary_balance_unknown')}</p>
            <Button
              type="button"
              variant="quiet"
              onClick={() => {
                void balance.refetch();
              }}
            >
              {t('retry')}
            </Button>
          </div>
        ) : null}
        {missing > 0 ? (
          <div role="alert" className="flex flex-col gap-2">
            <p className="text-error font-semibold">{t('missing', { missing })}</p>
            {cheaper === null ? null : (
              <Button
                type="button"
                variant="quiet"
                onClick={() => {
                  setChosenModel(cheaper.id);
                }}
              >
                {t('cheaper')}
              </Button>
            )}
          </div>
        ) : null}
        {needsPhoto && productPath === null ? (
          <p className="text-meta text-muted">{t('need_photo')}</p>
        ) : null}
        {create.isError ? (
          <p role="alert" className="text-error font-semibold">
            {t(errorKey(create.error))}
          </p>
        ) : null}
        <Button type="button" disabled={blocked} onClick={submit} className="w-full">
          {create.isPending ? t('submitting') : t('submit', { count: VISUAL_COUNT })}
        </Button>
      </section>
    </div>
  );
}
