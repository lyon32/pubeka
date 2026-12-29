'use client';
// Dépôt d'image du panneau « Créer un visuel » : un vrai bouton (le champ natif reste caché mais joignable au clavier),
// l'aperçu de la photo, son nom, « Remplacer » et « Retirer », l'envoi en cours et l'erreur qui dit quoi faire.
import { cn, useFocusSafeDisabled } from '@pubeka/ui';
import { ImagePlus, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState, type DragEvent, type ReactNode } from 'react';

export const ACCEPTED_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

export type FileProblem = { kind: 'type' } | { kind: 'size'; mb: number } | { kind: 'generic' };

export interface PickedFile {
  id: string;
  file: File;
  previewUrl: string;
  status: 'uploading' | 'done' | 'error';
  /** Chemin rendu par le serveur une fois l'envoi fini. */
  path: string | null;
  problem: FileProblem | null;
}

export const isAcceptedType = (type: string): boolean =>
  (ACCEPTED_TYPES as readonly string[]).includes(type);

export function formatSize(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} Mo`;
  return `${String(Math.max(1, Math.round(bytes / 1000)))} Ko`;
}

/** Le champ de fichier caché. Pendant l'envoi il garde le focus (`aria-disabled`, TR-ACC-01) mais n'ouvre plus le sélecteur et ne prend rien. */
function FilePicker({
  disabled,
  onFile,
  label,
}: {
  disabled: boolean;
  onFile: (file: File) => void;
  label?: string;
}): ReactNode {
  const safe = useFocusSafeDisabled<HTMLInputElement>(disabled);
  return (
    <input
      type="file"
      accept={ACCEPTED_TYPES.join(',')}
      disabled={safe.disabled}
      aria-disabled={safe['aria-disabled']}
      aria-label={label}
      className="sr-only"
      onClick={safe.onClick}
      onFocus={safe.onFocus}
      onBlur={safe.onBlur}
      onChange={(e) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (file !== undefined && !safe.soft) onFile(file);
      }}
    />
  );
}

const pickClass =
  'has-[:focus-visible]:outline-focus relative cursor-pointer has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2';

/** Zone vide : toute la zone est le bouton. Dépôt par glisser-déposer en plus, sans y être obligé. */
export function AddFile({
  title,
  hint,
  disabled,
  onPick,
  className,
}: {
  title: string;
  hint: string;
  disabled?: boolean;
  onPick: (file: File) => void;
  className?: string;
}): ReactNode {
  const t = useTranslations('generation.create');
  const [over, setOver] = useState(false);
  function onDrop(event: DragEvent<HTMLLabelElement>): void {
    event.preventDefault();
    setOver(false);
    const file = event.dataTransfer.files[0];
    if (file !== undefined && disabled !== true) onPick(file);
  }
  return (
    <label
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => {
        setOver(false);
      }}
      onDrop={onDrop}
      className={cn(
        pickClass,
        'rounded-lg border-2 border-dashed px-4 py-5 text-center',
        'flex min-h-28 flex-col items-center justify-center gap-1.5',
        over ? 'border-focus bg-panel' : 'border-field-line bg-bg hover:bg-panel',
        disabled === true ? 'cursor-not-allowed opacity-50' : null,
        className,
      )}
    >
      <FilePicker disabled={disabled === true} onFile={onPick} />
      <ImagePlus aria-hidden="true" className="text-muted size-7" />
      <span className="font-bold">{title}</span>
      <span className="text-meta text-muted">
        {hint} · {t('photo_formats')}
      </span>
      <span className="text-meta text-muted min-[980px]:hidden">{t('photo_drop')}</span>
      <span className="text-meta text-muted hidden min-[980px]:inline">
        {t('photo_drop_desktop')}
      </span>
    </label>
  );
}

/** La photo de la campagne (étape Sources), déjà connue : montrée comme photo choisie, avec « Remplacer ». */
export function CampaignPhoto({
  url,
  disabled,
  onReplace,
}: {
  url: string;
  disabled?: boolean;
  onReplace: (file: File) => void;
}): ReactNode {
  const t = useTranslations('generation.create');
  return (
    <div className="border-line bg-bg flex gap-3 rounded-lg border p-3">
      <div className="bg-panel border-line aspect-[4/5] w-16 shrink-0 self-start overflow-hidden rounded-md border sm:w-20">
        {/* Adresse signée du serveur : jamais optimisable par next/image. */}
        {/* eslint-disable-next-line @next/next/no-img-element -- adresse signée du stockage */}
        <img src={url} alt={t('photo_campaign_alt')} className="size-full object-cover" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="text-sm font-semibold">{t('photo_campaign')}</p>
        <p className="text-meta text-muted" role="status">
          {t('photo_campaign_hint')}
        </p>
        <div className="flex flex-wrap gap-2">
          <label
            className={cn(
              'border-field-line text-ink hover:bg-panel inline-flex min-h-11 items-center rounded-md border px-3 text-sm font-semibold',
              pickClass,
              disabled === true ? 'pointer-events-none opacity-50' : null,
            )}
          >
            <FilePicker
              disabled={disabled === true}
              onFile={onReplace}
              label={t('file_replace_label', { name: t('photo_campaign') })}
            />
            {t('file_replace')}
          </label>
        </div>
      </div>
    </div>
  );
}

/** Une image choisie : aperçu 4:5 non déformé, nom, état, et les trois gestes (remplacer, réessayer, retirer). */
export function FileCard({
  item,
  disabled,
  onReplace,
  onRetry,
  onRemove,
}: {
  item: PickedFile;
  disabled?: boolean;
  onReplace: (file: File) => void;
  onRetry: () => void;
  onRemove: () => void;
}): ReactNode {
  const t = useTranslations('generation.create');
  const name = item.file.name;
  const busy = item.status === 'uploading';
  const problem = item.problem;
  const problemMessage =
    problem === null
      ? ''
      : problem.kind === 'type'
        ? t('upload_type')
        : problem.kind === 'size'
          ? t('upload_too_big', { mb: problem.mb })
          : t('upload_failed');
  const action =
    'border-field-line text-ink hover:bg-panel inline-flex min-h-11 items-center rounded-md border px-3 text-sm font-semibold';
  return (
    <div
      className={cn(
        'bg-bg flex gap-3 rounded-lg border p-3',
        item.status === 'error' ? 'border-error' : 'border-line',
      )}
    >
      <div className="bg-panel border-line relative aspect-[4/5] w-16 shrink-0 self-start overflow-hidden rounded-md border sm:w-20">
        {/* Aperçu local (blob:) : jamais d'adresse serveur, jamais optimisable par next/image. */}
        {/* eslint-disable-next-line @next/next/no-img-element -- aperçu local du fichier choisi */}
        <img
          src={item.previewUrl}
          alt={t('file_preview_alt', { name })}
          className={cn('size-full object-cover', busy ? 'opacity-50' : null)}
        />
        {busy ? (
          <span
            aria-hidden="true"
            className="border-line border-t-focus absolute inset-0 m-auto size-6 animate-spin rounded-full border-2 motion-reduce:animate-none"
          />
        ) : null}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="truncate text-sm font-semibold" title={name}>
          {name}
        </p>
        <p
          className={
            item.status === 'error' ? 'text-meta text-error font-semibold' : 'text-meta text-muted'
          }
          role={item.status === 'error' ? 'alert' : 'status'}
        >
          {item.status === 'uploading'
            ? t('file_uploading')
            : item.status === 'error'
              ? problemMessage
              : `${t('file_ready')} · ${formatSize(item.file.size)}`}
        </p>
        <div className="flex flex-wrap gap-2">
          {item.status === 'error' && item.problem?.kind === 'generic' ? (
            <button
              type="button"
              onClick={onRetry}
              aria-label={t('file_retry_label', { name })}
              className={action}
            >
              {t('file_retry')}
            </button>
          ) : null}
          <label
            className={cn(
              action,
              pickClass,
              busy || disabled === true ? 'pointer-events-none opacity-50' : null,
            )}
          >
            <FilePicker
              disabled={busy || disabled === true}
              onFile={onReplace}
              label={t('file_replace_label', { name })}
            />
            {t('file_replace')}
          </label>
          <button
            type="button"
            onClick={onRemove}
            aria-label={t('file_remove_label', { name })}
            className={cn(action, 'gap-1.5')}
          >
            <X aria-hidden="true" className="size-4" />
            {t('file_remove')}
          </button>
        </div>
      </div>
    </div>
  );
}
