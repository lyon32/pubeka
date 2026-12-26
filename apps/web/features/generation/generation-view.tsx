'use client';
// Attente et résultat d'une génération (APPFLOW §9.2-9.3). Adressable par l'identifiant : un rechargement retrouve l'état.
// Chaque visuel apparaît dès qu'il est prêt ; les crédits rendus affichés sont ceux que le serveur annonce.
import { Button, buttonVariants, cn } from '@pubeka/ui';
import { Download } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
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
  useDownloadVisual,
  useGeneration,
  useVisual,
  type Generation,
  type Visual,
} from './api';
import { makeKeyKeeper, readyCount, refundedLabelCredits } from './model';

/** Dans l'assistant : un seul geste par visuel prêt, « Utiliser ce visuel » ; rien ne fait quitter l'étape. */
export interface EmbeddedChoice {
  onUse: (visualId: string) => void;
  /** Visuel en cours d'enregistrement (son bouton attend, les autres aussi). */
  usingId: string | null;
  /** Revenir au formulaire de création. */
  onRestart: () => void;
}

export interface GenerationViewProps {
  workspaceId: string;
  generationId: string;
  canWrite: boolean;
  embedded?: EmbeddedChoice;
  /** Visuel d'origine d'une modification de scène : l'ancien et le nouveau sont montrés côte à côte. */
  compareWith?: string;
}

function imageUrl(visual: Visual | undefined): string | null {
  if (visual === undefined) return null;
  return visual.formats['4:5'] ?? Object.values(visual.formats)[0] ?? null;
}

/** TR-PRF-07 : `queue_position` = places devant la nôtre (0 = la prochaine) ; inconnue chez certains fournisseurs : rien d'inventé. */
function waitingLabel(
  t: ReturnType<typeof useTranslations<'generation.wait'>>,
  ahead: number | null | undefined,
): string {
  if (typeof ahead !== 'number') return t('slot_waiting');
  return ahead === 0 ? t('slot_waiting_first') : t('slot_waiting_pos', { position: ahead + 1 });
}

/**
 * Texte qui change tout seul pendant l'attente : la place du plus long est gardée (`hold`), sinon les boutons des visuels déjà prêts
 * bougeraient sous le doigt et l'appui serait perdu. `hold` est un contenu CSS invisible : ni lu à voix haute, ni sélectionnable.
 */
function SteadyText({ hold, children }: { hold: string; children: ReactNode }): ReactNode {
  return (
    <span
      data-hold={hold}
      className="grid items-center before:invisible before:content-[attr(data-hold)] before:[grid-area:1/1]"
    >
      <span className="[grid-area:1/1]">{children}</span>
    </span>
  );
}

/** Place des boutons d'un visuel pas encore prêt : son arrivée ne fait pas descendre la rangée suivante. */
function ActionsPlace({ rows }: { rows: 1 | 2 }): ReactNode {
  return (
    <div aria-hidden="true" className="flex flex-col gap-2">
      <div className="min-h-11" />
      {rows === 2 ? <div className="min-h-11" /> : null}
    </div>
  );
}

function SlotTile({
  generation,
  index,
  workspaceId,
  canWrite,
  embedded,
}: {
  generation: Generation;
  index: number;
  workspaceId: string;
  canWrite: boolean;
  embedded: EmbeddedChoice | undefined;
}): ReactNode {
  const t = useTranslations('generation.wait');
  const client = useQueryClient();
  const choose = useChooseVisual(workspaceId, generation.id);
  const download = useDownloadVisual(workspaceId);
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
                ? waitingLabel(t, generation.queue_position)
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
      {(slot.state !== 'ready' || visual === undefined) &&
      (!isFinal(generation.status) || readyCount(generation.slots) > 0) ? (
        <ActionsPlace rows={embedded === undefined ? 2 : 1} />
      ) : null}
      {slot.state === 'ready' && visual !== undefined && embedded !== undefined ? (
        <Button
          type="button"
          size="sm"
          disabled={!canWrite || embedded.usingId !== null}
          aria-label={t('use_label', { n })}
          onClick={() => {
            embedded.onUse(visual.id);
          }}
        >
          {embedded.usingId === visual.id ? t('using') : t('use')}
        </Button>
      ) : null}
      {slot.state === 'ready' && visual !== undefined && embedded === undefined ? (
        <div className="flex flex-col gap-2">
          <div className="flex gap-2">
            {canWrite ? (
              <Button
                type="button"
                variant={visual.chosen ? 'secondary' : 'quiet'}
                size="sm"
                className="min-w-0 flex-1"
                aria-pressed={visual.chosen}
                disabled={choose.isPending}
                onClick={() => {
                  choose.mutate({ visualId: visual.id, chosen: !visual.chosen });
                }}
              >
                {visual.chosen ? t('chosen') : t('choose')}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="quiet"
              size="icon"
              className={canWrite ? 'shrink-0' : 'w-full'}
              aria-label={t('download_label', { n })}
              title={t('download')}
              disabled={download.isPending}
              onClick={() => {
                download.mutate({ visualId: visual.id });
              }}
            >
              {download.isPending ? (
                <span
                  aria-hidden="true"
                  className="border-line border-t-focus size-4 animate-spin rounded-full border-2 motion-reduce:animate-none"
                />
              ) : (
                <Download aria-hidden="true" />
              )}
            </Button>
          </div>
          <Link
            href={`/visuels/${visual.id}`}
            aria-label={t('open_label', { n })}
            className={cn(buttonVariants({ variant: 'quiet', size: 'sm' }))}
          >
            {t('open')}
          </Link>
          {choose.isError ? (
            <p role="alert" className="text-meta text-error font-semibold">
              {t('choose_error')}
            </p>
          ) : null}
          {download.isError ? (
            <p role="alert" className="text-meta text-error font-semibold">
              {t('download_error')}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function SceneCompare({
  workspaceId,
  oldId,
  generation,
}: {
  workspaceId: string;
  oldId: string;
  generation: Generation;
}): ReactNode {
  const t = useTranslations('generation.detail');
  const old = useVisual(workspaceId, oldId);
  const choose = useChooseVisual(workspaceId, generation.id);
  const [picked, setPicked] = useState<'new' | 'old' | null>(null);
  const fresh = generation.visuals?.find((v) => v.status === 'ready');
  const oldUrl = old.data === undefined ? null : imageUrl(old.data);
  const newUrl = imageUrl(fresh);
  // Tant que l'ancien visuel se charge, la comparaison garde sa place : les liens du dessous ne descendent pas sous le doigt.
  if (fresh === undefined || newUrl === null || (oldUrl === null && !old.isPending)) return null;
  async function pick(which: 'new' | 'old'): Promise<void> {
    if (fresh === undefined) return;
    const [keep, drop] = which === 'new' ? [fresh.id, oldId] : [oldId, fresh.id];
    try {
      await choose.mutateAsync({ visualId: keep, chosen: true });
      await choose.mutateAsync({ visualId: drop, chosen: false });
      setPicked(which);
    } catch {
      /* l'erreur s'affiche par `choose.isError` */
    }
  }
  return (
    <section aria-labelledby="scene-compare" className="flex flex-col gap-3">
      <h2 id="scene-compare" className="text-base font-bold">
        {t('scene_title_done')}
      </h2>
      <p className="text-meta text-muted">{t('scene_before_after_hint')}</p>
      <div className="grid max-w-[560px] grid-cols-2 gap-3">
        {(
          [
            [t('scene_old'), oldUrl],
            [t('scene_new'), newUrl],
          ] as const
        ).map(([label, url]) => (
          <figure key={label} className="flex flex-col gap-1.5">
            <div className="bg-panel border-line aspect-[4/5] overflow-hidden rounded-lg border">
              {url === null ? null : (
                // eslint-disable-next-line @next/next/no-img-element -- adresse signée temporaire
                <img
                  src={url}
                  alt={label}
                  width={400}
                  height={500}
                  className="size-full object-cover"
                />
              )}
            </div>
            <figcaption className="text-meta text-center font-semibold">{label}</figcaption>
          </figure>
        ))}
      </div>
      <div className="flex max-w-[560px] flex-col gap-2 sm:flex-row">
        <Button
          type="button"
          className="sm:flex-1"
          disabled={oldUrl === null || choose.isPending}
          onClick={() => {
            void pick('new');
          }}
        >
          {t('scene_keep')}
        </Button>
        <Button
          type="button"
          variant="quiet"
          className="sm:flex-1"
          disabled={oldUrl === null || choose.isPending}
          onClick={() => {
            void pick('old');
          }}
        >
          {t('scene_undo')}
        </Button>
      </div>
      <p role="status" className="text-meta font-semibold">
        {picked === 'new' ? t('scene_kept') : picked === 'old' ? t('scene_undone') : ''}
      </p>
      {choose.isError ? (
        <p role="alert" className="text-meta text-error font-semibold">
          {t('scene_error_choose')}
        </p>
      ) : null}
    </section>
  );
}

export function GenerationView({
  workspaceId,
  generationId,
  canWrite,
  embedded,
  compareWith,
}: GenerationViewProps): ReactNode {
  const t = useTranslations('generation.wait');
  const f = useFormatter();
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
  // Date réelle de suppression : la plus proche parmi les visuels prêts et non utilisés en campagne.
  const expiresAt =
    (g.visuals ?? [])
      .flatMap((v) =>
        v.status === 'ready' && !v.used_in_campaign && v.files_expire_at !== null
          ? [v.files_expire_at]
          : [],
      )
      .sort()[0] ?? null;
  const cancelStarted = cancel.error instanceof ApiError && cancel.error.status === 409;
  const fallbackMissing = fallback.error instanceof ApiError && fallback.error.status === 402;

  const summary = ((): string | null => {
    if (g.status === 'completed') return t('done', { count: g.count });
    if (g.status === 'partial')
      return t('partial', { ready, count: g.count, missing: g.count - ready, refunded });
    if (g.status === 'failed') return refunded > 0 ? t('failed', { refunded }) : t('failed_retry');
    if (g.status === 'nsfw') return t('nsfw', { refunded });
    if (g.status === 'canceled')
      return refunded > 0 ? t('canceled', { refunded }) : t('canceled_plain');
    return null;
  })();

  // Le plus long des résumés affichés alors que des boutons sont déjà là (au moins un visuel prêt).
  const longest = t('partial', {
    ready: Math.max(2, g.count - 1),
    count: g.count,
    missing: 2,
    refunded: 88,
  });

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-bold">{t('title')}</h1>
        <p className="text-muted tabular-nums">
          <SteadyText hold={t('leave')}>
            {done ? t('progress', { ready, count: g.count }) : t('leave')}
          </SteadyText>
        </p>
      </header>

      {/* Annonces sobres : un seul message poli, jamais une annonce par visuel. */}
      <div aria-live="polite" role="status" className="flex flex-col gap-2">
        <p className="border-line bg-panel rounded-lg border p-4 font-semibold tabular-nums">
          <SteadyText hold={longest}>
            {summary ??
              (g.status === 'queued' ? waitingLabel(t, g.queue_position) : t('slot_running')) +
                (typeof g.eta_seconds === 'number'
                  ? ` · ${t('eta', { seconds: g.eta_seconds })}`
                  : '')}
          </SteadyText>
        </p>
      </div>

      {/* « Annuler » reste au-dessus de l'offre de secours : elle arrive après 60 s et le ferait descendre sous le doigt. */}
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
            embedded={embedded}
          />
        ))}
      </ul>

      {done && compareWith !== undefined && canWrite ? (
        <SceneCompare workspaceId={workspaceId} oldId={compareWith} generation={g} />
      ) : null}

      {done && embedded !== undefined ? (
        <div className="flex flex-col gap-3">
          {ready === 0 ? <p className="text-muted">{t('embedded_none')}</p> : null}
          <Button
            type="button"
            variant={ready === 0 ? 'primary' : 'quiet'}
            className="w-full sm:w-fit"
            disabled={!canWrite}
            onClick={embedded.onRestart}
          >
            {ready === 0 ? t('retry_create') : t('embedded_again')}
          </Button>
        </div>
      ) : null}

      {done && embedded === undefined ? (
        <div className="flex flex-col gap-3">
          {expiresAt !== null ? (
            <p className="text-meta text-muted">
              {t('expiry_date', { date: f.dateTime(new Date(expiresAt), { dateStyle: 'long' }) })}
            </p>
          ) : null}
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
