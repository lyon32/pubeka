'use client';
// Panneau « Créer un visuel » (APPFLOW §9.1, prototype-choix-modele.html), réutilisable : page /visuels/nouveau et étape
// Visuel de l'assistant. Une seule action principale : « Générer 3 visuels ». Le coût vient du catalogue ; le serveur
// recalcule et fait foi. Quatre étapes numérotées (vraie suite), puis deux blocs facultatifs repliés ; le récapitulatif
// reste collant à droite (grand écran) ou en barre basse au-dessus de la navigation (téléphone).
import { Button, cn, ModelCard } from '@pubeka/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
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
  AddFile,
  CampaignPhoto,
  FileCard,
  isAcceptedType,
  type FileProblem,
  type PickedFile,
} from './file-drop';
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
  /** Aperçu (adresse signée) de la photo de l'étape Sources de la campagne : montrée comme photo choisie, avec « Remplacer ». */
  campaignPhotoUrl?: string;
  /** Textes préremplis (proposition choisie, réponses du client) : modifiables, jamais inventés ici. */
  initialCopy?: Partial<Record<TextRole, string>>;
  /** « Similaire » / « 3 autres » : le serveur reprend direction, textes et photo du visuel source. */
  similarToVisualId?: string;
  /** Dans l'assistant de campagne : ni fil d'Ariane, ni lien qui fait quitter l'étape. */
  embedded?: boolean;
  /** Appelé avec l'identifiant de la génération créée (202). */
  onDone: (generationId: string) => void;
}

/**
 * Réponses aux questions : le serveur les lit tout de suite comme texte libre (le Designer les reçoit en JSON, les modèles sans
 * Designer les prennent comme description de l'image). On envoie donc toujours la MÊME phrase en anglais, quelle que soit la langue
 * de l'écran ; « peu importe » n'envoie rien.
 */
const QUESTIONS = [
  {
    id: 'style',
    label: 'q_style',
    options: [
      ['clean', 'q_style_clean', 'clean, minimal style'],
      ['bold', 'q_style_bold', 'bold, colorful style'],
      ['premium', 'q_style_premium', 'premium, upscale style'],
    ],
  },
  {
    id: 'mood',
    label: 'q_mood',
    options: [
      ['warm', 'q_mood_warm', 'warm, welcoming mood'],
      ['fresh', 'q_mood_fresh', 'fresh, light mood'],
      ['festive', 'q_mood_festive', 'festive, joyful mood'],
    ],
  },
  {
    id: 'colors',
    label: 'q_colors',
    options: [
      ['brand', 'q_colors_brand', 'use the brand colors'],
      ['warm', 'q_colors_warm', 'warm colors'],
      ['sober', 'q_colors_sober', 'sober, muted colors'],
    ],
  },
  {
    id: 'people',
    label: 'q_people',
    options: [
      ['yes', 'q_people_yes', 'with people in the picture'],
      ['no', 'q_people_no', 'no people in the picture'],
      ['any', 'q_people_any', null],
    ],
  },
] as const;

function pickDefault(models: readonly MediaModel[]): MediaModel | null {
  return models.find((m) => m.recommended === true) ?? models[0] ?? null;
}

const MIB = 1_048_576;
function toProblem(error: unknown): FileProblem {
  if (error instanceof ApiError) {
    if (error.code === 'file_too_large') {
      const max = error.problem?.meta?.max_bytes;
      return {
        kind: 'size',
        mb: typeof max === 'number' ? Math.max(1, Math.floor(max / MIB)) : 10,
      };
    }
    if (error.code === 'unsupported_file_type') return { kind: 'type' };
  }
  return { kind: 'generic' };
}

/** Titre d'étape : le numéro dit une vraie suite (1 à 4), pas une décoration. */
function StepTitle({ n, children }: { n: number; children: ReactNode }): ReactNode {
  return (
    <span className="tracking-eyebrow text-muted flex items-center gap-2.5 text-xs font-bold uppercase">
      <span aria-hidden="true" className="bg-accent border-ink/15 size-2 border" />
      <span aria-hidden="true" className="tabular-nums">
        {n} ·
      </span>
      {children}
    </span>
  );
}

const cardBase =
  'has-[:focus-visible]:outline-focus relative flex min-h-11 cursor-pointer flex-col gap-0.5 rounded-lg border bg-bg p-4 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2';
const cardOn = 'border-focus border-2 p-[15px]';

/** Choix par carte (radio caché mais joignable au clavier) : usage et qualité. */
function Choice({
  name,
  value,
  checked,
  disabled,
  onChange,
  title,
  hint,
  extra,
}: {
  name: string;
  value: string;
  checked: boolean;
  disabled?: boolean;
  onChange: () => void;
  title: string;
  hint: string;
  extra?: string;
}): ReactNode {
  return (
    <label
      className={cn(
        cardBase,
        checked ? cardOn : 'border-field-line hover:border-muted',
        disabled === true ? 'cursor-not-allowed opacity-50' : null,
      )}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="sr-only"
      />
      <span className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <span className="font-bold">{title}</span>
        {extra === undefined ? null : (
          <span className="text-meta text-muted font-semibold tabular-nums">{extra}</span>
        )}
      </span>
      <span className="text-meta text-muted">{hint}</span>
    </label>
  );
}

function Pill({
  name,
  value,
  checked,
  label,
  onChange,
}: {
  name: string;
  value: string;
  checked: boolean;
  label: string;
  onChange: () => void;
}): ReactNode {
  return (
    <label
      className={cn(
        'has-[:focus-visible]:outline-focus rounded-pill flex min-h-11 cursor-pointer items-center border px-4 text-sm font-semibold has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2',
        checked ? 'border-focus bg-panel border-2 px-[15px]' : 'border-field-line',
      )}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={checked}
        onChange={onChange}
        className="sr-only"
      />
      {label}
    </label>
  );
}

/** Bloc facultatif replié : on voit le titre et ce qui est déjà rempli, jamais le formulaire entier. */
function Optional({
  title,
  status,
  defaultOpen,
  children,
}: {
  title: string;
  status: string;
  defaultOpen?: boolean;
  children: ReactNode;
}): ReactNode {
  const t = useTranslations('generation.create');
  return (
    <details open={defaultOpen} className="border-line group bg-bg rounded-lg border">
      <summary className="has-[:focus-visible]:outline-focus focus-visible:outline-focus flex min-h-14 cursor-pointer list-none items-center justify-between gap-3 rounded-lg px-4 focus-visible:outline-2 focus-visible:outline-offset-2 [&::-webkit-details-marker]:hidden">
        <span className="flex min-w-0 flex-col">
          <span className="font-bold">{title}</span>
          <span className="text-meta text-muted">
            {t('optional')} · {status}
          </span>
        </span>
        <span
          aria-hidden="true"
          className="text-muted text-lg leading-none transition-transform group-open:rotate-45 motion-reduce:transition-none"
        >
          +
        </span>
      </summary>
      <div className="border-line flex flex-col gap-4 border-t p-4">{children}</div>
    </details>
  );
}

type ErrKey = 'err_busy' | 'err_photo_gone' | 'err_unavailable' | 'err_limit' | 'err_generic';
function errorKey(error: unknown): ErrKey {
  if (error instanceof ApiError) {
    if (error.status === 429) return 'err_busy';
    if (
      error.code === 'product_photo_gone' ||
      error.problem?.meta?.reason === 'product_photo_gone' ||
      error.problem?.meta?.reason === 'product_photo_missing'
    )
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
  campaignPhotoUrl,
  initialCopy,
  similarToVisualId,
  embedded = false,
  onDone,
}: CreateVisualPanelProps): ReactNode {
  const t = useTranslations('generation.create');
  const [usage, setUsage] = useState<Usage>('product');
  const [chosenModel, setChosenModel] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [level, setLevel] = useState<Level>('standard');
  const [product, setProduct] = useState<PickedFile | null>(null);
  const [refs, setRefs] = useState<PickedFile[]>([]);
  const [photoGone, setPhotoGone] = useState(false);
  const [copy, setCopy] = useState<Partial<Record<TextRole, string>>>(initialCopy ?? {});
  const [answers, setAnswers] = useState<Record<string, string>>({});
  // Solde montré figé pendant l'envoi : la lecture qui suit la réservation ne doit pas retirer le coût une seconde fois.
  const [frozenBalance, setFrozenBalance] = useState<number | null>(null);
  const keeper = useRef(makeKeyKeeper());
  // Garde synchrone : deux appuis avant le prochain affichage ne partent qu'une fois.
  const sending = useRef(false);
  const previews = useRef(new Set<string>());

  const models = useMediaModels(usage);
  const balance = useBalance(workspaceId);
  const create = useCreateGeneration(workspaceId);

  useEffect(() => {
    const urls = previews.current;
    return () => {
      urls.forEach((u) => {
        URL.revokeObjectURL(u);
      });
    };
  }, []);

  const list = models.data ?? [];
  const model = list.find((m) => m.id === chosenModel) ?? pickDefault(list);
  const total = model === null ? null : totalCredits(model, level, VISUAL_COUNT);
  const bal = frozenBalance ?? balance.data;
  const missing = total !== null && bal !== undefined ? creditsMissing(bal, total) : 0;
  const cheaper =
    missing > 0 && bal !== undefined && total !== null
      ? cheaperAffordable(list, level, VISUAL_COUNT, total, bal)
      : null;
  const levelInfo = model?.levels.find((l) => l.level === level);
  const maxRefs = model?.max_references ?? 0;
  // La photo de la campagne est reprise par le serveur : rien à redemander tant que le client n'en choisit pas une autre.
  const campaignPhoto = photoGone ? undefined : campaignPhotoUrl;
  const needsPhoto =
    usage === 'product' &&
    campaignPhoto === undefined &&
    (similarToVisualId === undefined || photoGone);
  const showPhoto = usage === 'product' && (similarToVisualId === undefined || photoGone);
  const shown = showAll ? list : list.slice(0, 3);
  const sendingNow = create.isPending || create.isSuccess;

  const productPath = product?.status === 'done' ? product.path : null;
  const refPaths = refs.flatMap((r) => (r.status === 'done' && r.path !== null ? [r.path] : []));
  const uploading = [product, ...refs].some((f) => f?.status === 'uploading');
  const uploadBroken = [product, ...refs].some((f) => f?.status === 'error');
  const standardTotal = model === null ? null : totalCredits(model, 'standard', VISUAL_COUNT);
  const highTotal = model === null ? null : totalCredits(model, 'high', VISUAL_COUNT);

  if (!canWrite) {
    return (
      <div role="status" className="border-line bg-panel flex flex-col gap-2 rounded-lg border p-5">
        <h1 className="text-lg font-bold">{t('title')}</h1>
        <p className="text-muted">{t('read_only')}</p>
      </div>
    );
  }

  function patch(id: string, change: Partial<PickedFile>): void {
    setProduct((p) => (p?.id === id ? { ...p, ...change } : p));
    setRefs((r) => r.map((x) => (x.id === id ? { ...x, ...change } : x)));
  }

  async function send(id: string, file: File, purpose: 'source' | 'reference'): Promise<void> {
    try {
      const path = await uploadFile(workspaceId, file, purpose);
      patch(id, { status: 'done', path, problem: null });
    } catch (error) {
      patch(id, { status: 'error', problem: toProblem(error) });
    }
  }

  function pick(file: File, purpose: 'source' | 'reference', replaceId?: string): void {
    const id = crypto.randomUUID();
    const previewUrl = URL.createObjectURL(file);
    previews.current.add(previewUrl);
    const problem: FileProblem | null = isAcceptedType(file.type) ? null : { kind: 'type' };
    const item: PickedFile = {
      id,
      file,
      previewUrl,
      status: problem === null ? 'uploading' : 'error',
      path: null,
      problem,
    };
    if (purpose === 'source') setProduct(item);
    else if (replaceId === undefined) setRefs((r) => [...r, item].slice(0, maxRefs));
    else setRefs((r) => r.map((x) => (x.id === replaceId ? item : x)));
    if (problem === null) void send(id, file, purpose);
  }

  function retry(item: PickedFile, purpose: 'source' | 'reference'): void {
    patch(item.id, { status: 'uploading', problem: null });
    void send(item.id, item.file, purpose);
  }

  function submit(): void {
    if (model === null || total === null || create.isPending || sending.current) return;
    sending.current = true;
    setFrozenBalance(balance.data ?? null);
    const filledCopy = Object.fromEntries(
      TEXT_ROLES.flatMap((r) => {
        const v = copy[r]?.trim();
        return v === undefined || v === '' ? [] : [[r, v]];
      }),
    );
    const sentAnswers = QUESTIONS.flatMap((q) => {
      const option = q.options.find(([value]) => value === answers[q.id]);
      const phrase = option?.[2];
      return typeof phrase === 'string' ? [{ question_id: q.id, answer: phrase }] : [];
    });
    const body: GenerationBody = {
      capability: usage === 'product' ? 'c2_reference_to_image' : 'c1_text_to_image',
      model_id: model.id,
      level,
      count: VISUAL_COUNT,
      format: '4:5',
      ...(campaignId === undefined ? {} : { campaign_id: campaignId }),
      ...(usage === 'product' && productPath !== null ? { product_image_path: productPath } : {}),
      ...(usage === 'product' && refPaths.length > 0
        ? { reference_paths: refPaths.slice(0, maxRefs) }
        : {}),
      ...(similarToVisualId === undefined ? {} : { similar_to_visual_id: similarToVisualId }),
      ...(sentAnswers.length > 0 ? { answers: sentAnswers } : {}),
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
        onError: (error) => {
          setFrozenBalance(null);
          if (errorKey(error) === 'err_photo_gone') setPhotoGone(true);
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
    uploadBroken ||
    (needsPhoto && productPath === null) ||
    sendingNow;

  const filledCount = TEXT_ROLES.filter((r) => (copy[r]?.trim() ?? '') !== '').length;
  const answeredCount = QUESTIONS.filter((q) => answers[q.id] !== undefined).length;

  // Le message qui compte le plus maintenant, au même endroit sur téléphone (barre basse) et sur grand écran.
  const note: { text: string; alert: boolean } | null = create.isError
    ? { text: t(errorKey(create.error)), alert: true }
    : missing > 0
      ? { text: t('missing', { missing }), alert: true }
      : uploadBroken
        ? { text: t('upload_fix'), alert: true }
        : needsPhoto && productPath === null && !uploading
          ? { text: t('need_photo'), alert: false }
          : null;

  return (
    <div className="flex flex-col gap-8 pb-24 min-[980px]:pb-0">
      <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="flex flex-col gap-1">
          {embedded ? null : (
            <p className="text-meta text-muted">
              {t('crumb_root')} / <b className="text-ink font-semibold">{t('title')}</b>
            </p>
          )}
          <h1 className="text-2xl leading-tight font-bold tracking-tight min-[980px]:text-[32px]">
            {t('heading')}
          </h1>
        </div>
        {bal === undefined ? (
          // Place réservée : le solde arrive après l'écran, et s'il agrandissait l'en-tête, les cartes descendraient sous le doigt.
          <p
            aria-hidden="true"
            className="border-line rounded-pill invisible flex items-center gap-2 border px-4 py-1.5 text-sm"
          >
            <b className="text-base">&nbsp;</b>
          </p>
        ) : (
          <p className="border-line bg-panel rounded-pill flex items-center gap-2 border px-4 py-1.5 text-sm">
            <span className="text-muted">{t('credits_label')}</span>
            <b className="text-base tabular-nums">{bal}</b>
          </p>
        )}
      </header>

      <div className="grid items-start gap-8 min-[980px]:grid-cols-[minmax(0,1fr)_320px] min-[980px]:gap-8">
        <div className="flex min-w-0 flex-col gap-8">
          <fieldset className="flex flex-col gap-3">
            <legend className="mb-3 p-0">
              <StepTitle n={1}>{t('usage_legend')}</StepTitle>
            </legend>
            <div
              className={cn(
                'grid grid-cols-2 gap-2.5',
                embedded ? 'min-[640px]:grid-cols-3' : 'min-[640px]:grid-cols-4',
              )}
            >
              <Choice
                name="usage"
                value="product"
                checked={usage === 'product'}
                title={t('usage_product')}
                hint={t('usage_product_hint')}
                onChange={() => {
                  setUsage('product');
                }}
              />
              <Choice
                name="usage"
                value="text"
                checked={usage === 'text'}
                title={t('usage_text')}
                hint={t('usage_text_hint')}
                onChange={() => {
                  setUsage('text');
                }}
              />
              {embedded ? null : (
                <Link
                  href="/visuels"
                  className={cn(cardBase, 'border-field-line hover:border-muted no-underline')}
                >
                  <span className="font-bold">{t('usage_edit')}</span>
                  <span className="text-meta text-muted">{t('usage_edit_hint')}</span>
                </Link>
              )}
              <div
                aria-disabled="true"
                className={cn(cardBase, 'border-field-line cursor-not-allowed opacity-55')}
              >
                <span className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                  <span className="font-bold">{t('usage_video')}</span>
                  <span className="rounded-pill border-field-line text-meta text-muted shrink-0 border px-2 leading-5">
                    {t('soon')}
                  </span>
                </span>
                <span className="text-meta text-muted">{t('usage_video_hint')}</span>
              </div>
            </div>
          </fieldset>

          <fieldset className="flex flex-col gap-3">
            <legend className="mb-3 p-0">
              <StepTitle n={2}>{t('models_legend')}</StepTitle>
            </legend>
            {models.isPending ? (
              <p role="status" className="text-muted">
                {t('models_loading')}
              </p>
            ) : models.isError ? (
              <div role="alert" className="flex flex-col items-start gap-2">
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
                    className="w-full sm:w-fit"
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

          {/* La suite attend la liste des modèles : affichée trop tôt, elle descendrait sous le doigt. Masquée, elle garde son contenu. */}
          <div className={models.isPending ? 'hidden' : 'contents'}>
            <fieldset className="flex flex-col gap-3">
              <legend className="mb-3 p-0">
                <StepTitle n={3}>{t('level_legend')}</StepTitle>
              </legend>
              <div className="grid gap-2.5 min-[480px]:grid-cols-2">
                <Choice
                  name="level"
                  value="standard"
                  checked={level === 'standard'}
                  title={t('level_standard')}
                  hint={t('level_standard_hint')}
                  onChange={() => {
                    setLevel('standard');
                  }}
                />
                <Choice
                  name="level"
                  value="high"
                  checked={level === 'high'}
                  title={t('level_high')}
                  hint={
                    highTotal === null && model !== null
                      ? t('level_unavailable')
                      : t('level_high_hint')
                  }
                  disabled={model !== null && highTotal === null}
                  {...(highTotal !== null && standardTotal !== null && highTotal > standardTotal
                    ? { extra: t('level_extra', { credits: highTotal - standardTotal }) }
                    : {})}
                  onChange={() => {
                    setLevel('high');
                  }}
                />
              </div>
            </fieldset>

            {showPhoto ? (
              <fieldset className="flex flex-col gap-3">
                <legend className="mb-3 p-0">
                  <StepTitle n={4}>{t('photo_legend')}</StepTitle>
                </legend>
                {product === null && campaignPhoto !== undefined ? (
                  <CampaignPhoto
                    url={campaignPhoto}
                    onReplace={(file) => {
                      pick(file, 'source');
                    }}
                  />
                ) : product === null ? (
                  <AddFile
                    title={t('photo_add')}
                    hint={t('photo_hint')}
                    onPick={(file) => {
                      pick(file, 'source');
                    }}
                  />
                ) : (
                  <FileCard
                    item={product}
                    onReplace={(file) => {
                      pick(file, 'source');
                    }}
                    onRetry={() => {
                      retry(product, 'source');
                    }}
                    onRemove={() => {
                      setProduct(null);
                    }}
                  />
                )}
                {maxRefs > 0 && model !== null ? (
                  <div className="flex flex-col gap-2.5">
                    <p className="text-sm font-semibold">
                      {t('refs_label', { max: maxRefs })}
                      <span className="text-muted ml-2 font-normal tabular-nums">
                        {t('refs_count', { count: refs.length, max: maxRefs })}
                      </span>
                    </p>
                    <p className="text-meta text-muted -mt-1.5">{t('refs_hint')}</p>
                    {refs.map((r) => (
                      <FileCard
                        key={r.id}
                        item={r}
                        onReplace={(file) => {
                          pick(file, 'reference', r.id);
                        }}
                        onRetry={() => {
                          retry(r, 'reference');
                        }}
                        onRemove={() => {
                          setRefs((all) => all.filter((x) => x.id !== r.id));
                        }}
                      />
                    ))}
                    {refs.length < maxRefs ? (
                      <AddFile
                        title={t('ref_add')}
                        hint={t('refs_hint')}
                        className="min-h-20 py-3"
                        onPick={(file) => {
                          pick(file, 'reference');
                        }}
                      />
                    ) : null}
                    <p className="text-meta text-muted">
                      {t('refs_note', { name: model.display_name, max: maxRefs })}
                    </p>
                  </div>
                ) : model !== null ? (
                  <p className="text-meta text-muted">
                    {t('refs_none', { name: model.display_name })}
                  </p>
                ) : null}
                {uploading ? <p className="sr-only">{t('uploading')}</p> : null}
              </fieldset>
            ) : null}

            <div className="flex flex-col gap-3">
              <Optional
                title={t('copy_legend')}
                status={t('filled', { count: filledCount })}
                defaultOpen={filledCount > 0}
              >
                <p className="text-meta text-muted">{t('copy_hint')}</p>
                <div className="grid gap-3 min-[640px]:grid-cols-2">
                  {TEXT_ROLES.map((role) => (
                    <label key={role} className="flex flex-col gap-1">
                      <span className="text-sm font-semibold">{t(`copy_${role}`)}</span>
                      <input
                        type="text"
                        maxLength={120}
                        value={copy[role] ?? ''}
                        onChange={(e: ChangeEvent<HTMLInputElement>) => {
                          setCopy((c) => ({ ...c, [role]: e.target.value }));
                        }}
                        className="border-field-line bg-panel text-ink focus-visible:outline-focus min-h-11 w-full min-w-0 rounded-md border px-3 focus-visible:outline-2"
                      />
                    </label>
                  ))}
                </div>
              </Optional>

              <Optional
                title={t('questions_legend')}
                status={t('answered', { count: answeredCount })}
              >
                <p className="text-meta text-muted">{t('questions_hint')}</p>
                {QUESTIONS.map((q) => (
                  <div
                    key={q.id}
                    role="radiogroup"
                    aria-label={t(q.label)}
                    className="flex flex-col gap-2"
                  >
                    <p className="text-sm font-semibold">{t(q.label)}</p>
                    <div className="flex flex-wrap gap-2">
                      {q.options.map(([o, key]) => (
                        <Pill
                          key={o}
                          name={`q-${q.id}`}
                          value={o}
                          label={t(key)}
                          checked={answers[q.id] === o}
                          onChange={() => {
                            setAnswers((a) => ({ ...a, [q.id]: o }));
                          }}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </Optional>
            </div>
          </div>
        </div>

        <aside
          aria-label={t('summary_title')}
          className="bg-graphite border-line fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-20 border-t min-[980px]:sticky min-[980px]:inset-x-auto min-[980px]:top-6 min-[980px]:bottom-auto min-[980px]:z-auto min-[980px]:flex min-[980px]:flex-col min-[980px]:gap-3 min-[980px]:border-0 min-[980px]:bg-transparent"
        >
          <div className="flex items-center gap-3 px-4 py-3 min-[980px]:grid min-[980px]:gap-1.5 min-[980px]:p-0">
            <div className="text-craie min-[980px]:bg-graphite min-[980px]:border-line flex min-w-0 flex-1 flex-col gap-3 min-[980px]:flex-none min-[980px]:rounded-t-lg min-[980px]:rounded-b-sm min-[980px]:border min-[980px]:p-5">
              <p className="text-ardoise tracking-eyebrow hidden text-[11px] font-bold uppercase min-[980px]:block">
                {t('summary_title')}
              </p>
              {model !== null && total !== null ? (
                <dl className="hidden grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm min-[980px]:grid">
                  <dt className="text-ardoise">{t('summary_model')}</dt>
                  <dd className="text-right font-semibold">{model.display_name}</dd>
                  <dt className="text-ardoise">{t('summary_level')}</dt>
                  <dd className="text-right font-semibold">{t(`level_${level}`)}</dd>
                  <dt className="text-ardoise">{t('summary_count')}</dt>
                  <dd className="text-right font-semibold">
                    {t('summary_count_value', { count: VISUAL_COUNT })}
                  </dd>
                  {levelInfo?.est_seconds === undefined ? null : (
                    <>
                      <dt className="text-ardoise">{t('summary_duration')}</dt>
                      <dd className="text-right font-semibold tabular-nums">
                        {t('summary_duration_value', { seconds: levelInfo.est_seconds })}
                      </dd>
                    </>
                  )}
                </dl>
              ) : null}
              <div className="min-[980px]:border-ardoise/40 flex flex-col min-[980px]:border-t min-[980px]:pt-3">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-ardoise hidden text-sm min-[980px]:inline">
                    {t('summary_cost')}
                  </span>
                  <b className="text-lime text-lg tabular-nums min-[980px]:text-base">
                    {total === null ? '—' : t('summary_cost_value', { credits: total })}
                  </b>
                </div>
                {total !== null && bal !== undefined && missing === 0 ? (
                  <p className="text-ardoise text-meta tabular-nums">
                    <span className="min-[980px]:hidden">
                      {t('summary_after_short', { after: creditsAfter(bal, total) })}
                    </span>
                    <span className="hidden min-[980px]:inline">
                      {t('summary_after')} ·{' '}
                      <b className="text-craie">{creditsAfter(bal, total)}</b>
                    </span>
                  </p>
                ) : null}
              </div>
              {balance.isError && frozenBalance === null ? (
                <div role="alert" className="flex flex-col items-start gap-1">
                  <p className="text-meta">{t('summary_balance_unknown')}</p>
                  <button
                    type="button"
                    className="text-lime min-h-11 text-sm font-semibold underline underline-offset-4"
                    onClick={() => {
                      void balance.refetch();
                    }}
                  >
                    {t('retry')}
                  </button>
                </div>
              ) : null}
              {note === null ? null : (
                <div
                  role={note.alert ? 'alert' : 'status'}
                  // Le panneau est sombre dans les deux thèmes : `text-error` y prend sa teinte pour fond sombre (DESIGN-SYSTEM §2.2).
                  data-theme="dark"
                  className="flex flex-col items-start gap-0.5"
                >
                  <p
                    className={
                      note.alert
                        ? 'text-meta text-error font-semibold'
                        : 'text-meta text-craie font-semibold'
                    }
                  >
                    {note.text}
                  </p>
                  {missing > 0 && cheaper !== null ? (
                    <button
                      type="button"
                      className="text-lime min-h-11 text-left text-sm font-semibold underline underline-offset-4"
                      onClick={() => {
                        setChosenModel(cheaper.id);
                      }}
                    >
                      {t('cheaper')}
                    </button>
                  ) : null}
                </div>
              )}
            </div>
            <Button
              type="button"
              disabled={blocked}
              aria-busy={sendingNow}
              onClick={submit}
              className="shrink-0 px-5 min-[980px]:min-h-14 min-[980px]:w-full min-[980px]:justify-between min-[980px]:rounded-t-sm min-[980px]:rounded-b-lg min-[980px]:px-5 min-[980px]:text-base"
            >
              <span className="flex items-center gap-2">
                {sendingNow ? (
                  <span
                    aria-hidden="true"
                    className="border-on-accent/30 border-t-on-accent size-4 animate-spin rounded-full border-2 motion-reduce:animate-none"
                  />
                ) : null}
                {sendingNow ? t('submitting') : t('submit', { count: VISUAL_COUNT })}
              </span>
              <span aria-hidden="true" className="hidden min-[980px]:inline">
                →
              </span>
            </Button>
          </div>
          {model !== null && total !== null && bal !== undefined && model.card?.for ? (
            <div className="border-line bg-panel hidden rounded-lg border p-4 text-xs min-[980px]:block">
              <p className="font-bold">{t('why_title', { model: model.display_name })}</p>
              <p className="text-muted mt-1">{model.card.for}</p>
              <p className="text-muted mt-1 tabular-nums">
                {t('why_after', { after: creditsAfter(bal, total) })}
              </p>
            </div>
          ) : null}
        </aside>
      </div>
    </div>
  );
}
