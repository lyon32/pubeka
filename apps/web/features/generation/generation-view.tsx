'use client';
// Attente et résultat d'une génération (APPFLOW §9.2-9.3). Adressable par l'identifiant : un rechargement retrouve l'état.
// Chaque visuel apparaît dès qu'il est prêt ; les crédits rendus affichés sont ceux que le serveur annonce.
import { Button, buttonVariants, cn } from '@pubeka/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../../lib/api';
import {
  generationKey,
  isFinal,
  useAcceptFallback,
  useCancelGeneration,
  useChooseVisual,
  useGeneration,
  type Generation,
  type Visual,
} from './api';
import { makeKeyKeeper, readyCount, refundedLabelCredits } from './model';

export interface GenerationViewProps {
  workspaceId: string;
  generationId: string;
  canWrite: boolean;
}

function imageUrl(visual: Visual | undefined): string | null {
  if (visual === undefined) return null;
  return visual.formats['4:5'] ?? Object.values(visual.formats)[0] ?? null;
}

function SlotTile({
  generation,
  index,
  workspaceId,
  canWrite,
}: {
  generation: Generation;
  index: number;
  workspaceId: string;
  canWrite: boolean;
}): ReactNode {
  const t = useTranslations('generation.wait');
  const client = useQueryClient();
  const choose = useChooseVisual(workspaceId, generation.id);
  const slot = generation.slots[index];
  if (slot === undefined) return null;
  const visual = generation.visuals?.find((v) => v.id === slot.visual_id);
  const url = imageUrl(visual);
  const eta = generation.eta_seconds;
  const n = String(slot.slot + 1);
  return (
    <li className="flex flex-col gap-2">
      <div className="bg-panel border-line relative aspect-[4/5] w-full overflow-hidden rounded-lg border">
        {slot.state === 'ready' && url !== null ? (
          // eslint-disable-next-line @next/next/no-img-element -- adresse signée temporaire : next/image ne peut pas l'optimiser
          <img
            src={url}
            alt={t('img_alt', { n, count: generation.count })}
            width={800}
            height={1000}
            className="size-full object-cover"
            // Adresse de 15 min échue : on relit la génération pour en obtenir de nouvelles.
            onError={() => {
              void client.invalidateQueries({
                queryKey: generationKey(workspaceId, generation.id),
              });
            }}
          />
        ) : (
          <div className="flex size-full flex-col items-center justify-center gap-2 p-4 text-center">
            {slot.state === 'waiting' || slot.state === 'running' ? (
              <span
                aria-hidden="true"
                className="border-line border-t-focus size-6 animate-spin rounded-full border-2 motion-reduce:animate-none"
              />
            ) : null}
            <p className="text-meta text-muted">
              {slot.state === 'waiting'
                ? typeof generation.queue_position === 'number'
                  ? t('slot_waiting_pos', { position: generation.queue_position })
                  : t('slot_waiting')
                : slot.state === 'running'
                  ? t('slot_running')
                  : slot.state === 'failed'
                    ? t('slot_failed')
                    : slot.state === 'refused'
                      ? t('slot_refused')
                      : slot.state === 'expired'
                        ? t('slot_expired')
                        : ''}
            </p>
            {typeof eta === 'number' && (slot.state === 'waiting' || slot.state === 'running') ? (
              <p className="text-meta text-muted tabular-nums">{t('eta', { seconds: eta })}</p>
            ) : null}
          </div>
        )}
      </div>
      <p className="text-sm font-semibold">{t('slot', { n })}</p>
      {slot.state === 'ready' && visual !== undefined ? (
        <div className="flex flex-col gap-2">
          {canWrite ? (
            <Button
              type="button"
              variant={visual.chosen ? 'secondary' : 'quiet'}
              size="sm"
              aria-pressed={visual.chosen}
              disabled={choose.isPending}
              onClick={() => {
                choose.mutate({ visualId: visual.id, chosen: !visual.chosen });
              }}
            >
              {visual.chosen ? t('chosen') : t('choose')}
            </Button>
          ) : null}
          <Link
            href={`/visuels/${visual.id}`}
            className={cn(buttonVariants({ variant: 'quiet', size: 'sm' }))}
          >
            {t('open')}
          </Link>
          {choose.isError ? (
            <p role="alert" className="text-meta text-error font-semibold">
              {t('choose_error')}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export function GenerationView({
  workspaceId,
  generationId,
  canWrite,
}: GenerationViewProps): ReactNode {
  const t = useTranslations('generation.wait');
  const query = useGeneration(workspaceId, generationId);
  const cancel = useCancelGeneration(workspaceId, generationId);
  const fallback = useAcceptFallback(workspaceId, generationId);
  const keeper = useRef(makeKeyKeeper());
  const [waiting, setWaiting] = useState(false);

  if (query.isPending) {
    return (
      <p role="status" className="text-muted">
        {t('loading')}
      </p>
    );
  }
  if (query.isError) {
    const notFound = query.error instanceof ApiError && query.error.status === 404;
    return (
      <div role="alert" className="flex flex-col gap-3">
        <p>{notFound ? t('not_found') : t('load_error')}</p>
        {notFound ? (
          <Link href="/visuels" className={buttonVariants({ variant: 'quiet' })}>
            {t('to_workshop')}
          </Link>
        ) : (
          <Button
            type="button"
            variant="quiet"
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
  const g = query.data;
  const done = isFinal(g.status);
  const refunded = refundedLabelCredits(g.credits_refunded);
  const ready = readyCount(g.slots);
  const firstReady = g.slots.find((s) => s.state === 'ready')?.visual_id ?? null;
  const chosenId = g.visuals?.find((v) => v.chosen)?.id ?? firstReady;
  const offer = g.fallback_offer;
  const cancelStarted = cancel.error instanceof ApiError && cancel.error.status === 409;
  const fallbackMissing = fallback.error instanceof ApiError && fallback.error.status === 402;

  const summary = ((): string | null => {
    if (g.status === 'completed') return t('done', { count: g.count });
    if (g.status === 'partial') return t('partial', { ready, count: g.count, refunded });
    if (g.status === 'failed') return refunded > 0 ? t('failed', { refunded }) : t('failed_retry');
    if (g.status === 'nsfw') return t('nsfw', { refunded });
    if (g.status === 'canceled')
      return refunded > 0 ? t('canceled', { refunded }) : t('canceled_plain');
    return null;
  })();

  return (
    <div className="flex flex-col gap-5">
      <h1 className="text-title text-2xl font-bold">{t('title')}</h1>
      {!done ? <p className="text-muted">{t('leave')}</p> : null}

      {/* Annonces sobres : un seul message poli, jamais une annonce par visuel. */}
      <div aria-live="polite" role="status" className="flex flex-col gap-2">
        {summary !== null ? <p className="font-semibold">{summary}</p> : null}
      </div>

      {!done && offer !== null && offer !== undefined && !waiting && canWrite ? (
        <section
          aria-label={t('busy', { minutes: Math.max(1, Math.ceil((g.eta_seconds ?? 120) / 60)) })}
          className="bg-panel border-line flex flex-col gap-3 rounded-lg border p-4"
        >
          <p className="font-semibold">
            {t('busy', { minutes: Math.max(1, Math.ceil((g.eta_seconds ?? 120) / 60)) })}
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button
              type="button"
              disabled={fallback.isPending}
              onClick={() => {
                fallback.mutate(keeper.current.keyFor({ to: offer.model_id }));
              }}
            >
              {t('use_fallback', { name: offer.display_name, credits: offer.credits })}
            </Button>
            <Button
              type="button"
              variant="quiet"
              onClick={() => {
                setWaiting(true);
              }}
            >
              {t('keep_waiting')}
            </Button>
          </div>
          {fallback.isError ? (
            <p role="alert" className="text-meta text-error font-semibold">
              {fallbackMissing ? t('fallback_missing') : t('fallback_error')}
            </p>
          ) : null}
        </section>
      ) : null}

      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4">
        {g.slots.map((s, i) => (
          <SlotTile
            key={s.slot}
            generation={g}
            index={i}
            workspaceId={workspaceId}
            canWrite={canWrite}
          />
        ))}
      </ul>

      {!done && canWrite && g.status === 'queued' ? (
        <div className="flex flex-col gap-2">
          <Button
            type="button"
            variant="quiet"
            disabled={cancel.isPending}
            onClick={() => {
              cancel.mutate();
            }}
          >
            {cancel.isPending ? t('canceling') : t('cancel')}
          </Button>
          {cancel.isError ? (
            <p role="alert" className="text-meta text-error font-semibold">
              {cancelStarted ? t('cancel_started') : t('cancel_error')}
            </p>
          ) : null}
        </div>
      ) : null}

      {done ? (
        <div className="flex flex-col gap-3">
          {ready > 0 ? <p className="text-meta text-muted">{t('expiry')}</p> : null}
          <div className="flex flex-col gap-2 sm:flex-row">
            {canWrite && chosenId !== null ? (
              <Link
                href={`/visuels/nouveau?similaire=${chosenId}`}
                className={cn(buttonVariants({ variant: 'primary' }), 'w-full sm:w-auto')}
              >
                {t('more')}
              </Link>
            ) : null}
            <Link
              href={canWrite && chosenId === null ? '/visuels/nouveau' : '/visuels'}
              className={cn(
                buttonVariants({ variant: chosenId !== null && canWrite ? 'quiet' : 'primary' }),
                'w-full sm:w-auto',
              )}
            >
              {canWrite && chosenId === null ? t('retry_create') : t('to_workshop')}
            </Link>
          </div>
        </div>
      ) : null}
    </div>
  );
}
