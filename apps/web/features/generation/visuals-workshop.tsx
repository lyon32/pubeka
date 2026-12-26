'use client';
// Atelier « Mes visuels » (APPFLOW §10) : grille, filtres, page suivante, état vide, visuels supprimés grisés.
import { Button, buttonVariants, cn } from '@pubeka/ui';
import { useFormatter, useTranslations } from 'next-intl';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { FORMATS, useVisuals, VISUAL_FILTERS, type Visual, type VisualFilter } from './api';
import { daysLeft } from './model';

function Thumb({ visual, now }: { visual: Visual; now: Date }): ReactNode {
  const t = useTranslations('generation.shop');
  const f = useFormatter();
  const date = f.dateTime(new Date(visual.created_at), { dateStyle: 'medium' });
  const expired = visual.status === 'expired';
  const url = visual.formats['4:5'] ?? Object.values(visual.formats)[0];
  const days = daysLeft(visual.files_expire_at, now);
  const formats = Object.keys(visual.formats)
    .filter((k) => (FORMATS as readonly string[]).includes(k))
    .join(' · ');
  const content = (
    <>
      <span className="bg-panel border-line block aspect-[4/5] w-full overflow-hidden rounded-lg border">
        {!expired && url !== undefined ? (
          // eslint-disable-next-line @next/next/no-img-element -- adresse signée temporaire
          <img
            src={url}
            alt={t('thumb_alt', { date })}
            width={400}
            height={500}
            loading="lazy"
            className="size-full object-cover"
          />
        ) : (
          <span className="text-muted flex size-full items-center justify-center text-sm">
            {t('expired')}
          </span>
        )}
      </span>
      <span className="text-sm font-semibold">{date}</span>
      {formats === '' ? null : <span className="text-meta text-muted">{formats}</span>}
      <span className="text-meta flex flex-wrap gap-x-2">
        {visual.chosen ? <span className="font-semibold">{t('chosen')}</span> : null}
        {visual.used_in_campaign ? <span className="font-semibold">{t('used')}</span> : null}
        {expired ? (
          <span className="text-muted">{t('expired')}</span>
        ) : days !== null && !visual.used_in_campaign ? (
          <span className="text-warn font-semibold">{t('expires', { days })}</span>
        ) : null}
      </span>
    </>
  );
  // Un visuel supprimé n'a plus de fichier : rien à ouvrir, donc pas de lien.
  return (
    <li>
      {expired ? (
        <div className="flex flex-col gap-2 rounded-lg opacity-60 grayscale">{content}</div>
      ) : (
        <Link
          href={`/visuels/${visual.id}`}
          aria-label={t('open', { date })}
          className="focus-visible:outline-focus flex flex-col gap-2 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          {content}
        </Link>
      )}
    </li>
  );
}

export function VisualsWorkshop({
  workspaceId,
  canWrite,
}: {
  workspaceId: string;
  canWrite: boolean;
}): ReactNode {
  const t = useTranslations('generation.shop');
  // Le filtre vit dans l'adresse (`?filtre=used&supprimes=1`) : on peut le partager, le recharger, revenir en arrière.
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const asked = params.get('filtre');
  const filter = VISUAL_FILTERS.find((k) => k === asked) ?? null;
  const withExpired = params.get('supprimes') === '1';
  // `f === null` veut dire « Tous » : on passe toujours les deux valeurs, jamais « inchangé ».
  function go(f: VisualFilter | null, e: boolean): void {
    const q = new URLSearchParams();
    if (f !== null) q.set('filtre', f);
    if (e) q.set('supprimes', '1');
    const qs = q.toString();
    router.replace(qs === '' ? pathname : `${pathname}?${qs}`, { scroll: false });
  }
  const query = useVisuals(workspaceId, filter, withExpired);
  const [now] = useState(() => new Date());
  const items = query.data?.pages.flatMap((p) => p.data) ?? [];
  // Atelier vide et sans filtre : un seul bouton principal (celui de l'invitation).
  const pristine = query.isSuccess && items.length === 0 && filter === null && !withExpired;
  const filters: [VisualFilter | null, string][] = [
    [null, t('f_all')],
    ...VISUAL_FILTERS.map((k): [VisualFilter, string] => [k, t(`f_${k}`)]),
  ];

  return (
    <div className="mx-auto flex w-full max-w-[1100px] flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">{t('title')}</h1>
        {canWrite && !pristine ? (
          <Link
            href="/visuels/nouveau"
            className={cn(buttonVariants({ variant: 'primary' }), 'w-full sm:w-auto')}
          >
            {t('new')}
          </Link>
        ) : null}
      </div>

      <div role="radiogroup" aria-label={t('filter_legend')} className="flex flex-wrap gap-2">
        {filters.map(([key, label]) => (
          <label
            key={key ?? 'all'}
            className={cn(
              'has-[:focus-visible]:outline-focus rounded-pill flex min-h-11 cursor-pointer items-center border px-4 text-sm font-semibold has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2',
              filter === key ? 'border-focus border-2' : 'border-line',
            )}
          >
            <input
              type="radio"
              name="filter"
              className="sr-only"
              checked={filter === key}
              onChange={() => {
                go(key, withExpired);
              }}
            />
            {label}
          </label>
        ))}
      </div>
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="accent-focus size-5"
          checked={withExpired}
          onChange={(e) => {
            go(filter, e.target.checked);
          }}
        />
        {t('expired_toggle')}
      </label>

      {query.isPending ? (
        <p role="status" className="text-muted">
          {t('loading')}
        </p>
      ) : query.isError ? (
        <div role="alert" className="flex flex-col gap-2">
          <p>{t('error')}</p>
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
        </div>
      ) : items.length === 0 ? (
        <div
          role="status"
          className="border-field-line flex max-w-[560px] flex-col items-start gap-3 rounded-lg border-2 border-dashed p-6"
        >
          {filter === null && !withExpired ? (
            <p className="text-base font-bold">{t('empty_title')}</p>
          ) : null}
          <p className="text-muted">
            {filter === null && !withExpired ? t('empty') : t('empty_filter')}
          </p>
          {canWrite && filter === null ? (
            <Link
              href="/visuels/nouveau"
              className={cn(buttonVariants({ variant: 'primary' }), 'w-full sm:w-fit')}
            >
              {t('create')}
            </Link>
          ) : null}
        </div>
      ) : (
        <>
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4">
            {items.map((v) => (
              <Thumb key={v.id} visual={v} now={now} />
            ))}
          </ul>
          {query.hasNextPage ? (
            <Button
              type="button"
              variant="quiet"
              className="w-full sm:w-fit"
              disabled={query.isFetchingNextPage}
              onClick={() => {
                void query.fetchNextPage();
              }}
            >
              {t('more')}
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
}
