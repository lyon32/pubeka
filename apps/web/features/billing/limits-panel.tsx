'use client';
// Tes limites : campagnes, Pages, membres, utilisées sur la limite. Une barre fine, et toujours les chiffres en toutes lettres
// (jamais la couleur seule : TR-ACC-03). Les valeurs viennent de l'API.
import { Card, cn } from '@pubeka/ui';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import type { Billing } from './api';
import { meters } from './billing-model';

export function LimitsPanel({ quotas }: { quotas: Billing['quotas'] }): ReactNode {
  const t = useTranslations('billing.limits');
  const rows = meters(quotas);
  if (rows.length === 0) return null;
  return (
    <Card role="region" aria-labelledby="limits-title" className="flex flex-col gap-4 sm:p-8">
      <h2 id="limits-title" className="text-meta text-muted font-semibold">
        {t('title')}
      </h2>
      <ul className="flex flex-col gap-5">
        {rows.map((row) => {
          const max = Math.max(row.limit, 1);
          const text = t('used', { used: row.used, limit: row.limit });
          return (
            <li key={row.key} className="flex flex-col gap-2">
              <div className="flex items-baseline justify-between gap-4">
                <span className="font-semibold">{t(row.key)}</span>
                <span className="tabular-nums">
                  <span className="font-bold">{text}</span>
                  {row.full ? (
                    <span className="text-meta text-warn ml-2 font-semibold">{t('full')}</span>
                  ) : null}
                </span>
              </div>
              <div
                role="meter"
                aria-label={t(row.key)}
                aria-valuemin={0}
                aria-valuemax={max}
                aria-valuenow={Math.min(row.used, max)}
                aria-valuetext={text}
                className="bg-line h-2 overflow-hidden rounded-full"
              >
                <div
                  className={cn('h-full rounded-full', row.full ? 'bg-ink' : 'bg-success')}
                  style={{ width: `${String(row.percent)}%` }}
                />
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
