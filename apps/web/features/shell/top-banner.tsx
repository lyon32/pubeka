'use client';
// Bandeau du haut (APPFLOW §2.1, PRD §10.1) : deux chiffres quand l'espace a de l'activité, sinon un appel à l'action.
// S17 : « Campagnes actives » et « Dépensé ce mois » (monnaie locale, dollars dessous) viennent de la route `overview` et se mettent à
// jour sans recharger. « Crédits restants » arrive avec la facturation (S24). Rien ne bouge entre la lecture et l'arrivée (TR-PRF) :
// pendant la lecture (la Page, puis l'espace), la place est réservée avec la structure de l'appel à l'action, invisible, hors de l'arbre
// d'accessibilité et du clavier, SANS sa phrase (« Ta première campagne t'attend » est fausse tant qu'on ne sait pas). Une Page sans
// campagne dans un espace qui en a montre ses propres chiffres (0 et 0, vrais) ; une lecture en erreur ne montre rien (jamais un faux zéro).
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
  if (data !== undefined && (hasActivity || (space.data !== undefined && !spaceEmpty))) {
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

  // Lecture en cours : la même structure que l'appel à l'action, invisible. Les textes passent par `data-ph` (affichés par CSS) pour que
  // la hauteur suive la langue et la largeur sans mettre la phrase dans la page. Lecture en erreur : rien.
  const reading =
    (choice.status !== 'error' && overview.isPending) || (pageEmpty && space.isPending);
  if (!(reading && ws !== null)) return null;
  const ph = 'before:content-[attr(data-ph)]';
  return (
    <div
      aria-hidden="true"
      inert
      className="border-line invisible mb-6 flex flex-col gap-4 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5"
    >
      <div>
        <p data-ph={t('empty_title')} className={`text-title font-bold ${ph}`} />
        <p data-ph={t('empty_body')} className={`text-meta mt-1 ${ph}`} />
      </div>
      <Button asChild className="w-full sm:w-auto">
        <span data-ph={t('empty_cta')} className={ph} />
      </Button>
    </div>
  );
}
