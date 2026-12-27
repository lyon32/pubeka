'use client';
// Mouvements de crédits, du plus récent au plus ancien, page par page (curseur du serveur, « Voir plus »). Le libellé est traduit d'après
// `kind` et `bucket` : le texte `reason` du serveur (en français) n'est jamais montré.
import { Button } from '@pubeka/ui';
import { useLocale, useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { useUiLocale } from '../campaigns/money';
import { useLedger, type LedgerEntry } from './api';
import { signedAmount } from './billing-model';

function Entry({ entry }: { entry: LedgerEntry }): ReactNode {
  const t = useTranslations('billing.ledger');
  const locale = useLocale();
  const ui = useUiLocale();
  const day = new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'fr-FR', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(entry.created_at));
  return (
    <li className="flex items-center justify-between gap-4 py-3">
      <div className="flex min-w-0 flex-col">
        <span className="font-semibold">{t(`kind.${entry.kind}`)}</span>
        <span className="text-meta text-muted">
          {t(`bucket.${entry.bucket}`)} · <time dateTime={entry.created_at}>{day}</time>
        </span>
      </div>
      <span
        className={
          entry.amount < 0
            ? 'text-ink text-lg font-bold tabular-nums'
            : 'text-success text-lg font-bold tabular-nums'
        }
      >
        <span aria-hidden="true">{signedAmount(entry.amount, ui)}</span>
        <span className="sr-only">
          {entry.amount < 0
            ? t('loss', { count: Math.abs(entry.amount) })
            : t('gain', { count: entry.amount })}
        </span>
      </span>
    </li>
  );
}

export function LedgerPanel({ workspaceId }: { workspaceId: string }): ReactNode {
  const t = useTranslations('billing.ledger');
  const common = useTranslations('common');
  const ledger = useLedger(workspaceId, true);
  const entries = ledger.data?.pages.flatMap((page) => page.data) ?? [];

  return (
    <section aria-labelledby="ledger-title" className="flex flex-col gap-3">
      <h2 id="ledger-title" className="text-xl font-bold">
        {t('title')}
      </h2>
      {ledger.isPending ? (
        <p role="status" className="text-muted">
          {common('loading')}
        </p>
      ) : ledger.isError && entries.length === 0 ? (
        <div role="alert" className="flex flex-col items-start gap-3">
          <p className="text-error font-semibold">{t('error')}</p>
          <Button
            type="button"
            variant="quiet"
            onClick={() => {
              void ledger.refetch();
            }}
          >
            {common('retry')}
          </Button>
        </div>
      ) : entries.length === 0 ? (
        <div className="flex flex-col gap-1">
          <p className="font-bold">{t('empty_title')}</p>
          <p className="text-muted max-w-[60ch]">{t('empty_body')}</p>
        </div>
      ) : (
        <>
          <ul className="divide-line border-line divide-y border-y">
            {entries.map((entry) => (
              <Entry key={entry.id} entry={entry} />
            ))}
          </ul>
          {ledger.isFetchNextPageError ? (
            <p role="alert" className="text-meta text-error font-semibold">
              {t('error')}
            </p>
          ) : null}
          {ledger.hasNextPage ? (
            <Button
              type="button"
              variant="quiet"
              disabled={ledger.isFetchingNextPage}
              onClick={() => {
                void ledger.fetchNextPage();
              }}
              className="w-full sm:w-auto sm:self-start"
            >
              {ledger.isFetchingNextPage ? t('loading_more') : t('more')}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
