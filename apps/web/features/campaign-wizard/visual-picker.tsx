'use client';
// « Choisir dans mes visuels » (APPFLOW §8.4, option 2) : seulement les visuels prêts de l'atelier. Un visuel qui ne peut pas
// devenir l'image de la pub (texte qui déborde, rendu absent) est montré à part, avec ce qu'il faut faire : le serveur le refuserait.
import { Button, buttonVariants, cn } from '@pubeka/ui';
import { useFormatter, useTranslations } from 'next-intl';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { useVisuals, type Visual } from '../generation/api';
import { pickability } from './visual-model';

export interface VisualPickerProps {
  workspaceId: string;
  canWrite: boolean;
  /** Visuel déjà choisi pour la campagne. */
  currentId: string | null;
  /** Visuel en cours d'enregistrement (`''` : une autre action attend). */
  savingId: string | null;
  onCreate: () => void;
  onUse: (visualId: string) => void;
}

function Tile({
  n,
  visual,
  current,
  savingId,
  canWrite,
  onUse,
}: {
  /** Rang du visuel dans la liste : deux visuels du même jour ont besoin de deux noms différents. */
  n: number;
  visual: Visual;
  current: boolean;
  savingId: string | null;
  canWrite: boolean;
  onUse: (visualId: string) => void;
}): ReactNode {
  const t = useTranslations('campaign.wizard.visual.picker');
  const f = useFormatter();
  const date = f.dateTime(new Date(visual.created_at), { dateStyle: 'medium' });
  const url = visual.formats['4:5'];
  const state = pickability(visual);
  const image = (
    <span className="bg-panel border-line block aspect-[4/5] w-full overflow-hidden rounded-lg border">
      {url === undefined ? null : (
        // eslint-disable-next-line @next/next/no-img-element -- adresse signée temporaire : next/image ne peut pas l'optimiser
        <img
          src={url}
          alt={t('alt', { date })}
          width={400}
          height={500}
          loading="lazy"
          className={cn('size-full object-cover', state === 'ok' ? null : 'opacity-50')}
        />
      )}
    </span>
  );
  return (
    <li className="flex flex-col gap-2">
      {state === 'ok' ? (
        <Button
          type="button"
          variant="quiet"
          disabled={!canWrite || savingId !== null}
          aria-label={t('use_label', { n, date })}
          aria-pressed={current}
          className={cn(
            'h-auto flex-col items-stretch gap-2 rounded-lg p-0 whitespace-normal',
            current ? 'outline-focus outline-2 outline-offset-2' : null,
          )}
          onClick={() => {
            onUse(visual.id);
          }}
        >
          {image}
        </Button>
      ) : (
        image
      )}
      <p className="text-sm font-semibold">{date}</p>
      {state === 'ok' ? (
        <p className="text-meta font-semibold">
          {savingId === visual.id ? t('using') : current ? t('current') : t('use')}
        </p>
      ) : (
        <div className="flex flex-col gap-1">
          <p className="text-meta text-muted">{t(`blocked.${state}`)}</p>
          {state === 'overflow' ? (
            <Link
              href={`/visuels/${visual.id}`}
              className={cn(buttonVariants({ variant: 'quiet', size: 'sm' }), 'w-fit')}
            >
              {t('fix')}
            </Link>
          ) : null}
        </div>
      )}
    </li>
  );
}

export function VisualPicker(props: VisualPickerProps): ReactNode {
  const t = useTranslations('campaign.wizard.visual.picker');
  const query = useVisuals(props.workspaceId, null, false);
  const items = (query.data?.pages.flatMap((p) => p.data) ?? []).filter(
    (v) => v.kind === 'image' && v.status === 'ready',
  );

  return (
    <section aria-labelledby="picker-title" className="flex flex-col gap-4">
      <header className="flex flex-col gap-2">
        <h1 id="picker-title" className="text-2xl font-bold">
          {t('title')}
        </h1>
        <p className="text-muted">{t('body')}</p>
      </header>

      {query.isPending ? (
        <p role="status" className="text-muted">
          {t('loading')}
        </p>
      ) : query.isError ? (
        <div role="alert" className="flex flex-col items-start gap-2">
          <p>{t('error')}</p>
          <Button
            type="button"
            variant="quiet"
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
          <p className="text-base font-bold">{t('empty_title')}</p>
          <p className="text-muted">{t('empty_body')}</p>
          <Button
            type="button"
            className="w-full sm:w-fit"
            disabled={!props.canWrite}
            onClick={props.onCreate}
          >
            {t('create')}
          </Button>
        </div>
      ) : (
        <>
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4">
            {items.map((v, index) => (
              <Tile
                key={v.id}
                n={index + 1}
                visual={v}
                current={props.currentId === v.id}
                savingId={props.savingId}
                canWrite={props.canWrite}
                onUse={props.onUse}
              />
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
    </section>
  );
}
