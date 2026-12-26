'use client';
// Détail d'un visuel (APPFLOW §9.4, §10) : formats, textes par champs (0 crédit), avant / après, consigne libre,
// modification de scène avec coût AVANT dépense. Un visuel d'avant les calques (v0) ou supprimé ne se modifie pas.
import { Button, buttonVariants, cn } from '@pubeka/ui';
import { useFormatter, useTranslations } from 'next-intl';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../../lib/api';
import {
  FORMATS,
  TEXT_ROLES,
  useBalance,
  useCreateFormat,
  useEditVisual,
  useMediaModels,
  useVisual,
  type EditBody,
  type EditResult,
  type Visual,
} from './api';
import {
  creditsMissing,
  isEditable,
  makeKeyKeeper,
  textEdits,
  totalCredits,
  type TextEdit,
} from './model';

interface Compare {
  beforeUrl: string | null;
  beforeTexts: Record<string, string>;
}

const textsOf = (v: Visual): Record<string, string> =>
  Object.fromEntries(v.layers.flatMap((l) => (l.text === undefined ? [] : [[l.role, l.text]])));
const urlOf = (v: Visual): string | null => v.formats['4:5'] ?? Object.values(v.formats)[0] ?? null;

function Editor({ workspaceId, visual }: { workspaceId: string; visual: Visual }): ReactNode {
  const t = useTranslations('generation.detail');
  const router = useRouter();
  const edit = useEditVisual(workspaceId, visual.id);
  const keeper = useRef(makeKeyKeeper());
  const [values, setValues] = useState<Record<string, string>>({});
  const [ask, setAsk] = useState('');
  const [compare, setCompare] = useState<Compare | null>(null);
  const [sceneModel, setSceneModel] = useState<string | null>(null);
  const [instruction, setInstruction] = useState<string | null>(null);
  const models = useMediaModels('edit');
  const balance = useBalance(workspaceId);
  const roleName = (role: string): string =>
    (TEXT_ROLES as readonly string[]).includes(role)
      ? t(`role_${role as (typeof TEXT_ROLES)[number]}`)
      : role;
  const textLayers = visual.layers.filter((l) => l.text !== undefined);
  const result: EditResult | undefined =
    edit.data !== undefined && 'type' in edit.data ? edit.data : undefined;
  const overflow = result?.type === 'layers' && !result.saved ? result.overflow : [];
  const stale =
    edit.error instanceof ApiError && edit.error.problem?.meta?.reason === 'stale_version';
  // Le visuel est l'image d'une pub déjà publiée : 409 `conflict`, `meta.reason = visual_published`.
  const published =
    edit.error instanceof ApiError &&
    edit.error.status === 409 &&
    edit.error.problem?.meta?.reason === 'visual_published';
  const sceneModels = models.data ?? [];
  const model = sceneModels.find((m) => m.id === sceneModel) ?? sceneModels[0] ?? null;
  const cost = model === null ? null : totalCredits(model, 'standard', 1);
  const missing =
    cost !== null && balance.data !== undefined ? creditsMissing(balance.data, cost) : 0;

  function send(body: EditBody, after?: (r: EditResult) => void): void {
    const before: Compare = { beforeUrl: urlOf(visual), beforeTexts: textsOf(visual) };
    edit.mutate(
      { body, key: keeper.current.keyFor(body) },
      {
        onSuccess: (r) => {
          keeper.current.release();
          if (!('type' in r)) {
            router.push(`/visuels/attente/${r.id}?de=${visual.id}`);
            return;
          }
          if (r.type === 'layers' && r.saved) setCompare(before);
          if (r.type === 'scene') setInstruction('instruction' in body ? body.instruction : null);
          after?.(r);
        },
      },
    );
  }

  const pendingKind =
    edit.isPending && 'layers' in edit.variables.body ? 'layers' : edit.isPending ? 'ask' : null;
  const edits = textEdits(visual.layers, values);
  const undoBody: TextEdit[] =
    compare === null ? [] : textEdits(visual.layers, compare.beforeTexts);

  return (
    <div className="flex flex-col gap-6">
      {compare !== null ? (
        <section aria-label={`${t('before')} / ${t('after')}`} className="flex flex-col gap-3">
          <div className="grid grid-cols-2 gap-3">
            {[
              [t('before'), compare.beforeUrl],
              [t('after'), urlOf(visual)],
            ].map(([label, url]) => (
              <figure key={label} className="flex flex-col gap-1">
                <div className="bg-panel border-line aspect-[4/5] overflow-hidden rounded-lg border">
                  {url ? (
                    // eslint-disable-next-line @next/next/no-img-element -- adresse signée temporaire
                    <img
                      src={url}
                      alt={label ?? ''}
                      width={400}
                      height={500}
                      className="size-full object-cover"
                    />
                  ) : null}
                </div>
                <figcaption className="text-meta text-center font-semibold">{label}</figcaption>
              </figure>
            ))}
          </div>
          <div className="flex gap-2">
            <Button
              type="button"
              className="flex-1"
              onClick={() => {
                setCompare(null);
                setValues({});
              }}
            >
              {t('keep')}
            </Button>
            <Button
              type="button"
              variant="quiet"
              className="flex-1"
              disabled={edit.isPending || undoBody.length === 0}
              onClick={() => {
                send({ layers: undoBody }, () => {
                  setCompare(null);
                  setValues({});
                });
              }}
            >
              {t('undo')}
            </Button>
          </div>
        </section>
      ) : null}

      {published ? (
        <section
          role="alert"
          className="bg-panel border-line flex flex-col gap-2 rounded-lg border p-4"
        >
          <h2 className="text-title font-bold">{t('published_title')}</h2>
          <p className="text-muted">{t('published_body')}</p>
          <Link
            href={`/visuels/nouveau?similaire=${visual.id}`}
            className={cn(buttonVariants({ variant: 'primary' }), 'w-full sm:w-fit')}
          >
            {t('published_action')}
          </Link>
        </section>
      ) : null}

      {textLayers.length > 0 ? (
        <section className="flex flex-col gap-3">
          <h2 className="text-title font-bold">{t('text_title')}</h2>
          <p className="text-meta text-muted">{t('text_free')}</p>
          {textLayers.map((l) => (
            <label key={l.role} className="flex flex-col gap-1">
              <span className="text-sm font-semibold">{roleName(l.role)}</span>
              <input
                type="text"
                maxLength={120}
                value={values[l.role] ?? l.text ?? ''}
                onChange={(e) => {
                  setValues((v) => ({ ...v, [l.role]: e.target.value }));
                }}
                className="border-field-line bg-panel text-ink focus-visible:outline-focus min-h-11 rounded-md border px-3 focus-visible:outline-2"
              />
            </label>
          ))}
          <div role="alert" className="flex flex-col gap-1">
            {overflow.map((o) => (
              <p key={o.role} className="text-error text-sm font-semibold">
                {o.reason === 'too_long'
                  ? t('too_long', { role: roleName(o.role) })
                  : t('missing_glyph', {
                      role: roleName(o.role),
                      chars: (o.chars ?? []).join(' '),
                    })}
              </p>
            ))}
            {edit.isError && !published ? (
              <p className="text-error text-sm font-semibold">
                {stale ? t('stale') : t('save_error')}
              </p>
            ) : null}
          </div>
          <Button
            type="button"
            disabled={edits.length === 0 || edit.isPending}
            onClick={() => {
              send({ layers: edits });
            }}
          >
            {pendingKind === 'layers' ? t('saving') : t('save')}
          </Button>
        </section>
      ) : null}

      <section className="flex flex-col gap-3">
        <h2 className="text-title font-bold">{t('ask_title')}</h2>
        <label className="flex flex-col gap-1">
          <span className="text-sm font-semibold">{t('ask_label')}</span>
          <span className="text-meta text-muted">{t('ask_hint')}</span>
          <input
            type="text"
            maxLength={500}
            value={ask}
            onChange={(e) => {
              setAsk(e.target.value);
            }}
            className="border-field-line bg-panel text-ink focus-visible:outline-focus min-h-11 rounded-md border px-3 focus-visible:outline-2"
          />
        </label>
        <Button
          type="button"
          variant="quiet"
          disabled={ask.trim().length < 3 || edit.isPending}
          onClick={() => {
            send({ instruction: ask.trim() });
          }}
        >
          {pendingKind === 'ask' ? t('asking') : t('ask_send')}
        </Button>
        {result?.type === 'question' ? (
          <p role="status" className="font-semibold">
            {result.question}
          </p>
        ) : null}
      </section>

      {result?.type === 'scene' && instruction !== null ? (
        <section className="bg-panel border-line flex flex-col gap-3 rounded-lg border p-4">
          <h2 className="text-title font-bold">{t('scene_title')}</h2>
          <p className="text-meta text-muted">{t('scene_cost')}</p>
          <div role="radiogroup" aria-label={t('scene_title')} className="flex flex-col gap-2">
            {sceneModels.map((m) => (
              <label
                key={m.id}
                className={cn(
                  'flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3',
                  model?.id === m.id ? 'border-focus border-2' : 'border-line',
                )}
              >
                <input
                  type="radio"
                  name="scene-model"
                  className="accent-focus size-5"
                  checked={model?.id === m.id}
                  onChange={() => {
                    setSceneModel(m.id);
                  }}
                />
                <span className="text-sm font-semibold">{m.display_name}</span>
                <span className="text-muted ml-auto text-sm tabular-nums">
                  {totalCredits(m, 'standard', 1) ?? '—'}
                </span>
              </label>
            ))}
          </div>
          {missing > 0 ? (
            <p role="alert" className="text-error font-semibold">
              {t('scene_missing', { missing })}
            </p>
          ) : null}
          {edit.isError && !published ? (
            <p role="alert" className="text-error font-semibold">
              {t('scene_error')}
            </p>
          ) : null}
          <Button
            type="button"
            disabled={model === null || cost === null || missing > 0 || edit.isPending}
            onClick={() => {
              if (model !== null)
                send({ instruction, scene: { model_id: model.id, level: 'standard' } });
            }}
          >
            {t('scene_confirm', { credits: cost ?? 0 })}
          </Button>
        </section>
      ) : null}
    </div>
  );
}

export function VisualDetail({
  workspaceId,
  visualId,
  canWrite,
}: {
  workspaceId: string;
  visualId: string;
  canWrite: boolean;
}): ReactNode {
  const t = useTranslations('generation.detail');
  const f = useFormatter();
  const query = useVisual(workspaceId, visualId);
  const createFormat = useCreateFormat(workspaceId, visualId);

  if (query.isPending)
    return (
      <p role="status" className="text-muted">
        {t('loading')}
      </p>
    );
  if (query.isError) {
    const status = query.error instanceof ApiError ? query.error.status : 0;
    return (
      <div role="alert" className="mx-auto flex w-full max-w-[640px] flex-col gap-3">
        <h1 className="text-xl font-bold">{t('error_title')}</h1>
        <p>{status === 404 ? t('not_found') : status === 410 ? t('gone') : t('load_error')}</p>
        {status === 404 || status === 410 ? (
          <Link
            href={canWrite ? '/visuels/nouveau' : '/visuels'}
            className={cn(buttonVariants({ variant: 'quiet' }), 'w-fit')}
          >
            {canWrite ? t('to_new') : t('back')}
          </Link>
        ) : (
          <Button
            type="button"
            variant="quiet"
            className="w-fit"
            onClick={() => {
              void query.refetch();
            }}
          >
            {t('retry')}
          </Button>
        )}
      </div>
    );
  }
  const v = query.data;
  const date = f.dateTime(new Date(v.created_at), { dateStyle: 'medium' });
  const url = urlOf(v);
  const legacy = v.spec_version === 0;
  const editable = canWrite && isEditable(v);
  const expiryNote =
    v.status === 'expired'
      ? null
      : v.used_in_campaign
        ? t('used_keep')
        : v.files_expire_at === null
          ? null
          : t('expires_on', {
              date: f.dateTime(new Date(v.files_expire_at), { dateStyle: 'long' }),
            });
  const shownFormats = Object.keys(v.formats).filter((fm) =>
    (FORMATS as readonly string[]).includes(fm),
  );
  const missingFormats = FORMATS.filter((fm) => !(fm in v.formats));

  return (
    <div className="mx-auto grid w-full max-w-[960px] gap-6 md:grid-cols-[minmax(0,360px)_1fr]">
      <div className="flex flex-col gap-3">
        <Link href="/visuels" className="text-meta text-muted w-fit font-semibold underline">
          {t('back')}
        </Link>
        <h1 className="text-xl font-bold">{t('title', { date })}</h1>
        <div className="bg-panel border-line aspect-[4/5] w-full overflow-hidden rounded-lg border">
          {url !== null ? (
            // eslint-disable-next-line @next/next/no-img-element -- adresse signée temporaire
            <img
              src={url}
              alt={t('img_alt', { format: '4:5' })}
              width={720}
              height={900}
              className="size-full object-cover"
            />
          ) : null}
        </div>
        {expiryNote === null ? null : <p className="text-meta text-muted">{expiryNote}</p>}
      </div>

      <div className="flex flex-col gap-6">
        {legacy ? (
          <p role="status" className="font-semibold">
            {t('legacy')}
          </p>
        ) : null}
        {!canWrite ? (
          <p role="status" className="text-muted">
            {t('read_only')}
          </p>
        ) : null}

        <section className="flex flex-col gap-3">
          <h2 className="text-title font-bold">{t('formats')}</h2>
          <ul className="flex flex-col gap-2">
            {shownFormats.map((fm) => (
              <li key={fm} className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-semibold">{t('format_have', { format: fm })}</span>
                {v.download_urls?.[fm] !== undefined ? (
                  <a
                    href={v.download_urls[fm]}
                    download
                    className={buttonVariants({ variant: 'quiet', size: 'sm' })}
                  >
                    {t('download', { format: fm })}
                  </a>
                ) : null}
              </li>
            ))}
          </ul>
          {editable && missingFormats.length > 0 ? (
            <div className="flex flex-col gap-2">
              <p className="text-meta text-muted">{t('format_free')}</p>
              <div className="flex flex-wrap gap-2">
                {missingFormats.map((fm) => (
                  <Button
                    key={fm}
                    type="button"
                    variant="quiet"
                    size="sm"
                    disabled={createFormat.isPending}
                    onClick={() => {
                      createFormat.mutate(fm);
                    }}
                  >
                    {createFormat.isPending && createFormat.variables === fm
                      ? t('creating')
                      : t('create_format', { format: fm })}
                  </Button>
                ))}
              </div>
              {createFormat.isError ? (
                <p role="alert" className="text-meta text-error font-semibold">
                  {t('format_error')}
                </p>
              ) : null}
            </div>
          ) : null}
        </section>

        {editable ? <Editor workspaceId={workspaceId} visual={v} /> : null}

        {canWrite && !legacy ? (
          <Link
            href={`/visuels/nouveau?similaire=${v.id}`}
            className={cn(buttonVariants({ variant: 'quiet' }), 'w-full sm:w-fit')}
          >
            {t('similar')}
          </Link>
        ) : null}
      </div>
    </div>
  );
}
