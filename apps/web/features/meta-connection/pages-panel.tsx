'use client';
// Réglages > Pages (APPFLOW §6.2, §14) : Pages connectées, Pages actives selon la formule, langue et ton des pubs. Le propriétaire
// REMPLACE ses Pages actives quand il veut (aucun verrou de période, EC-CAMP-03) : les publicités des Pages quittées sont mises en
// pause, il les relance lui-même, et jamais plus de Pages actives que sa formule. Langue et ton : propriétaire ou éditeur
// (SECURITY_NOTES §2.3). Le serveur fait foi : l'écran ne dit « en pause » que pour ce qu'il a confirmé.
import {
  Button,
  Card,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  cn,
  Select,
} from '@pubeka/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useRef, useState, type ReactNode } from 'react';
import { ApiError, isPageLost, isPageNoAdsRight } from '../../lib/api';
import { ChoiceList } from '../billing/choice-list';
import { toggleId } from '../billing/keep-model';
import { lacksAdsRight, pageAvailability } from '../shell/page-choice';
import { useRenewalMessage, useWorkspaceWritable } from '../shell/use-writable';
import {
  useLiveAdsOf,
  usePages,
  useReplacePages,
  useUpdatePage,
  type LiveAds,
  type MetaPage,
  type PagesReplaced,
} from './api';

type Role = 'owner' | 'editor' | 'viewer';

/** Clé du message d'une erreur de l'API sur une Page. */
export function pageErrorKey(
  error: unknown,
): 'limit' | 'lost' | 'no_ads_right' | 'stale' | 'forbidden' | 'read_only' | 'generic' {
  if (!(error instanceof ApiError)) return 'generic';
  if (isPageLost(error)) return 'lost';
  if (isPageNoAdsRight(error)) return 'no_ads_right';
  if (error.code === 'page_limit_reached') return 'limit';
  if (error.code === 'not_found') return 'stale';
  if (error.code === 'workspace_read_only' || error.code === 'workspace_locked') return 'read_only';
  if (error.code === 'role_insufficient' || error.code === 'forbidden') return 'forbidden';
  return 'generic';
}

/** Le résultat d'un changement de Pages, dit sans jamais annoncer une pause que Meta n'a pas confirmée. */
export function pauseMessageKey(
  result: Pick<PagesReplaced, 'deactivated_page_ids' | 'pause'>,
): 'none' | 'paused' | 'paused_more' | 'pending' {
  const { paused, pending } = result.pause;
  if (pending) return paused > 0 ? 'paused_more' : 'pending';
  return paused > 0 ? 'paused' : 'none';
}

/** Ce que le changement fait aux publicités d'une Page quittée : leur nombre quand il est lu, sinon une phrase prudente. */
function LeavingNote({ page, ads }: { page: MetaPage; ads: LiveAds }): ReactNode {
  const t = useTranslations('meta.pages.change');
  let text: string;
  if (ads.isError) text = t('leaving_unknown', { name: page.name });
  else if (ads.count === null) text = t('leaving_loading', { name: page.name });
  else if (ads.count === 0) text = t('leaving_none', { name: page.name });
  else text = t('leaving_ads', { name: page.name, count: ads.count });
  return <li>{text}</li>;
}

function ChangeDialog({
  workspaceId,
  open,
  onOpenChange,
  pages,
  limit,
  replace,
  returnFocusTo,
}: {
  workspaceId: string;
  /** Le même changement que celui du panneau : son résultat s'y affiche une fois la fenêtre fermée. */
  replace: ReturnType<typeof useReplacePages>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pages: readonly MetaPage[];
  limit: number;
  returnFocusTo: () => HTMLElement | null;
}): ReactNode {
  const t = useTranslations('meta.pages.change');
  const common = useTranslations('common');
  const current = pages.filter((p) => p.active);
  // Pubeka ne choisit pas à la place du client : au-dessus de la limite on part de rien ; sinon on part de ce qui est actif.
  const [selected, setSelected] = useState<readonly string[]>(() =>
    current.length > limit ? [] : current.map((p) => p.id),
  );
  const same = selected.length === current.length && current.every((p) => selected.includes(p.id));
  const leaving = current.filter((p) => !selected.includes(p.id));
  const valid = selected.length >= 1 && selected.length <= limit;
  const pending = replace.isPending;
  // Le nombre de publicités touchées est lu AVANT de pouvoir confirmer : la personne voit ce qu'elle quitte (ou l'erreur de lecture).
  const leavingAds = useLiveAdsOf(
    workspaceId,
    leaving.map((page) => page.id),
    leaving.length > 0,
  );
  const reading = leavingAds.some((ads) => ads.count === null && !ads.isError);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        onCloseAutoFocus={(event) => {
          const target = returnFocusTo();
          if (target !== null) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <div className="flex max-h-[calc(100dvh-5rem)] flex-col gap-5 overflow-y-auto pr-2">
          <div className="flex flex-col gap-1">
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription>{t('body', { limit })}</DialogDescription>
          </div>
          <ChoiceList
            legend={t('legend')}
            items={[...pages]
              .sort((a, b) => Number(b.active) - Number(a.active))
              .map((page) => ({
                id: page.id,
                label: page.name,
                hint: page.lost
                  ? t('lost_hint')
                  : !page.active && lacksAdsRight(page)
                    ? t('no_ads_right_hint')
                    : page.active
                      ? t('now_active')
                      : undefined,
                // Perdue, ou inactive sans droit de publicité : elle ne se choisit pas. Une Page active qui a perdu ce droit peut y rester.
                unavailable: page.lost || (!page.active && lacksAdsRight(page)),
              }))}
            selected={selected}
            max={limit}
            exclusive={limit === 1}
            counter={t('counter', { chosen: selected.length, limit })}
            limitHint={t('limit_hint')}
            onToggle={(id) => {
              setSelected((ids) => (limit === 1 ? [id] : toggleId(ids, id, limit)));
            }}
          />
          {leaving.length > 0 ? (
            <div className="border-warn flex flex-col gap-2 rounded-md border border-l-4 p-4">
              <p className="font-semibold">{t('leaving_title')}</p>
              <ul aria-live="polite" className="flex list-disc flex-col gap-1 pl-5">
                {leaving.map((page, index) => (
                  <LeavingNote
                    key={page.id}
                    page={page}
                    ads={leavingAds[index] ?? { count: null, isError: false }}
                  />
                ))}
              </ul>
              <p className="text-meta text-muted">
                {t('leaving_effect', {
                  count: leavingAds.reduce((sum, ads) => sum + (ads.count ?? 0), 0),
                })}
              </p>
            </div>
          ) : null}
          {replace.isError ? (
            <p role="alert" className="text-error font-semibold">
              {t(`errors.${pageErrorKey(replace.error)}`)}
            </p>
          ) : null}
          <div className="bg-panel sticky bottom-0 flex flex-col gap-3 pt-2 sm:flex-row-reverse">
            <Button
              type="button"
              disabled={pending || !valid || same || reading}
              onClick={() => {
                replace.mutate(selected, {
                  onSuccess: () => {
                    onOpenChange(false);
                  },
                });
              }}
              className="w-full sm:w-auto"
            >
              {pending ? t('saving') : t('confirm')}
            </Button>
            <DialogClose asChild>
              <Button type="button" variant="quiet" className="w-full sm:w-auto">
                {common('cancel')}
              </Button>
            </DialogClose>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function PageRow({
  page,
  role,
  pending,
  onPatch,
}: {
  page: MetaPage;
  role: Role;
  pending: boolean;
  onPatch: (patch: {
    active?: boolean;
    ad_language?: 'fr' | 'en';
    ad_address?: 'vous' | 'tu';
  }) => void;
}): ReactNode {
  const t = useTranslations('meta.pages');
  const writable = useWorkspaceWritable();
  const canEdit = (role === 'owner' || role === 'editor') && writable;
  // Mêmes états, mêmes mots que le menu « Page » (APPFLOW §2.1).
  const reason = useTranslations('shell.page_selector.reason');
  const state = pageAvailability(page);
  return (
    <li className="flex flex-col gap-4 px-4 py-4 sm:px-6">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:justify-between sm:gap-4">
        <div className="max-w-full min-w-0">
          <p className="text-base font-semibold break-words">{page.name}</p>
          <p className="text-meta text-muted flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="tabular-nums">{page.meta_page_id}</span>
            <span>
              {page.instagram_linked === true ? t('instagram_linked') : t('instagram_missing')}
            </span>
            <span>
              {page.whatsapp_known === false
                ? t('whatsapp_unknown')
                : page.whatsapp_linked === true
                  ? t('whatsapp_linked')
                  : t('whatsapp_missing')}
            </span>
          </p>
        </div>
        <span
          className={cn(
            'rounded-pill text-meta shrink-0 border px-3 py-1 font-semibold',
            page.active ? 'border-focus border-2' : 'border-line text-muted',
          )}
        >
          {state === 'available' ? t('active') : reason(state)}
        </span>
      </div>
      {page.active && !page.lost && lacksAdsRight(page) ? (
        <p role="note" className="text-meta text-muted">
          {reason('no_ads_right')}
        </p>
      ) : null}
      {page.lost ? (
        <p className="text-meta flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-muted">{t('errors.lost')}</span>
          <Link
            href="/reglages/comptes-meta"
            className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
          >
            {t('reconnect')}
          </Link>
        </p>
      ) : null}
      <div className="grid gap-5 sm:grid-cols-2">
        <Select
          label={t('ad_language')}
          value={page.ad_language ?? 'fr'}
          disabled={!canEdit || pending || page.lost}
          options={[
            { value: 'fr', label: 'Français' },
            { value: 'en', label: 'English' },
          ]}
          onValueChange={(next) => {
            onPatch({ ad_language: next === 'en' ? 'en' : 'fr' });
          }}
        />
        <Select
          label={t('ad_address')}
          value={page.ad_address ?? 'vous'}
          disabled={!canEdit || pending || page.lost}
          options={[
            { value: 'vous', label: t('address_vous') },
            { value: 'tu', label: t('address_tu') },
          ]}
          onValueChange={(next) => {
            onPatch({ ad_address: next === 'tu' ? 'tu' : 'vous' });
          }}
        />
      </div>
    </li>
  );
}

function PauseNote({ result }: { result: PagesReplaced }): ReactNode {
  const t = useTranslations('meta.pages.pause');
  const key = pauseMessageKey(result);
  return key === 'none' ? null : <p>{t(key, { count: result.pause.paused })}</p>;
}

export function PagesPanel({ workspaceId, role }: { workspaceId: string; role: Role }): ReactNode {
  const t = useTranslations('meta.pages');
  const writable = useWorkspaceWritable();
  const renewal = useRenewalMessage();
  const pages = usePages(workspaceId);
  const update = useUpdatePage(workspaceId);
  const replaced = useReplacePages(workspaceId);
  const [changing, setChanging] = useState(false);
  const opener = useRef<HTMLElement | null>(null);

  if (pages.isPending) return <p className="text-muted">{t('loading')}</p>;
  if (pages.isError) {
    return (
      <p role="alert" className="text-error font-semibold">
        {t('load_failed')}
      </p>
    );
  }
  const { data, quotas } = pages.data;
  const atLimit = quotas.pages_active >= quotas.pages_limit;
  const overLimit = quotas.pages_active > quotas.pages_limit;
  const canChange = role === 'owner' && writable && data.length > 1;
  const result = replaced.data;

  if (data.length === 0) {
    return (
      <Card className="flex flex-col gap-3">
        <p className="text-title font-semibold">{t('empty_title')}</p>
        <p className="text-muted">{t('empty_body')}</p>
        <Button asChild className="w-full sm:w-auto sm:self-start">
          <Link href="/reglages/comptes-meta">{t('empty_cta')}</Link>
        </Button>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {overLimit ? null : (
        <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="text-meta text-muted font-semibold tabular-nums">
            {t('count', { active: quotas.pages_active, limit: quotas.pages_limit })}
          </span>
          {atLimit ? <span className="text-meta text-muted">{t('limit_reached')}</span> : null}
        </p>
      )}
      {overLimit ? (
        <p
          role="alert"
          className="border-warn text-meta rounded-md border border-l-4 px-4 py-3 font-semibold"
        >
          {t('over_limit', { active: quotas.pages_active, limit: quotas.pages_limit })}
        </p>
      ) : null}
      {canChange ? (
        <Button
          type="button"
          variant={overLimit ? 'primary' : 'quiet'}
          className="w-full sm:w-auto sm:self-start"
          onClick={(event) => {
            opener.current = event.currentTarget;
            replaced.reset();
            setChanging(true);
          }}
        >
          {overLimit ? t('choose') : t('change_open')}
        </Button>
      ) : null}
      {result === undefined ? null : (
        <div role="status" className="flex flex-col gap-1">
          <p className="font-semibold">{t('changed')}</p>
          <PauseNote result={result} />
        </div>
      )}
      <ul className={cn('border-line bg-panel divide-line divide-y rounded-lg border')}>
        {[...data]
          .sort((a, b) => Number(b.active) - Number(a.active))
          .map((page) => (
            <PageRow
              key={page.id}
              page={page}
              role={role}
              pending={update.isPending}
              onPatch={(patch) => {
                update.mutate({ pageId: page.id, patch });
              }}
            />
          ))}
      </ul>
      {changing ? (
        <ChangeDialog
          workspaceId={workspaceId}
          open
          onOpenChange={setChanging}
          pages={data}
          limit={quotas.pages_limit}
          replace={replaced}
          returnFocusTo={() => opener.current}
        />
      ) : null}
      {update.isError ? (
        <p role="alert" className="text-meta text-error font-semibold">
          {t(`errors.${pageErrorKey(update.error)}`)}
        </p>
      ) : null}
      {writable ? null : (
        <p className="text-meta text-muted">
          {renewal ? t('renew_to_edit') : t('admin_read_only')}
        </p>
      )}
      {role === 'owner' ? null : <p className="text-meta text-muted">{t('only_owner')}</p>}
    </div>
  );
}
