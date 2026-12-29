'use client';
// Bandeau du haut (APPFLOW §2.1, PRD §10.1) : trois informations au plus quand le compte a de l'activité, sinon un appel à l'action.
// S17 : « Campagnes actives » et « Dépensé ce mois » (monnaie locale, dollars dessous) viennent de la route `overview` et se mettent à
// jour sans recharger. « Crédits restants » arrive avec la facturation (S24). Tant que les chiffres chargent, ou si leur lecture
// échoue, le bandeau ne bloque rien : l'appel à l'action s'affiche (jamais un faux zéro).
import { Button } from '@pubeka/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { useOverview } from '../campaigns/api';
import { FxAttribution, MoneyStack } from '../campaigns/money';
import { useSession } from './session-context';
import { usePageChoice } from './use-page-choice';

export function TopBanner(): ReactNode {
  const t = useTranslations('shell.banner');
  const session = useSession();
  const ws = session.workspace?.id ?? null;
  const choice = usePageChoice(ws);
  const overview = useOverview(ws, 'week');
  const data = overview.data;
  const hasActivity = data?.campaigns.some((c) => c.status !== 'draft') === true;
  // L'appel à l'action ne dit « ta première campagne » que si TOUT l'espace n'a rien de publié : une Page sans campagne alors qu'une autre
  // en a ne l'affiche jamais. L'espace n'est lu (une seule requête) que quand la Page affichée n'a pas d'activité.
  const pageEmpty = data !== undefined && !hasActivity;
  const space = useOverview(ws, 'week', 'space', pageEmpty);
  const spaceEmpty =
    space.data !== undefined && !space.data.campaigns.some((c) => c.status !== 'draft');
  if (data !== undefined && hasActivity) {
    return (
      <section
        aria-labelledby="top-banner-title"
        className="border-line bg-panel mb-6 flex flex-col gap-4 rounded-lg border p-4 sm:p-5"
      >
        <h2 id="top-banner-title" className="sr-only">
          {t('stats_title')}
        </h2>
        <dl className="grid grid-cols-2 gap-4">
          <div className="flex flex-col gap-1">
            <dt className="text-meta text-muted">{t('active_campaigns')}</dt>
            <dd className="text-3xl font-bold tabular-nums">{data.counts.active}</dd>
          </div>
          <div className="flex flex-col gap-1">
            <dt className="text-meta text-muted">{t('spent_month')}</dt>
            <dd>
              <MoneyStack money={data.spent_month} large />
            </dd>
          </div>
        </dl>
        <FxAttribution fx={data.fx} />
      </section>
    );
  }

  if (pageEmpty && spaceEmpty) {
    return (
      <section
        aria-labelledby="top-banner-title"
        className="border-line bg-panel mb-6 flex flex-col gap-4 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5"
      >
        <div>
          <h2 id="top-banner-title" className="text-title font-bold">
            {t('empty_title')}
          </h2>
          <p className="text-meta text-muted mt-1">{t('empty_body')}</p>
        </div>
        <Button asChild className="w-full sm:w-auto">
          <Link href="/campagnes/nouvelle">{t('empty_cta')}</Link>
        </Button>
      </section>
    );
  }

  // Lecture en cours (la Page, puis l'espace si la Page est vide) : une place réservée, sans phrase ni chiffre, pour que rien n'apparaisse
  // puis ne disparaisse. Lecture en erreur, ou Page vide d'un espace qui a de l'activité : rien.
  const reading =
    (choice.status !== 'error' && overview.isPending) || (pageEmpty && space.isPending);
  return reading && ws !== null ? (
    <div aria-hidden="true" className="border-line mb-6 min-h-[6.5rem] rounded-lg border" />
  ) : null;
}
