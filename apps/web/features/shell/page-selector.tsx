'use client';
// Menu « Page » (APPFLOW §2.1) : aucune Page → « Connecter une Page » ; une seule → son nom, un clic ouvre ses réglages ; plusieurs → une
// liste Pubeka (jamais celle du navigateur) pour permuter. Changer de Page change l'accueil et les campagnes tout de suite, sans rien
// mettre en pause ni activer : seul l'identifiant choisi est retenu sur l'appareil. Les Pages indisponibles restent visibles, grisées,
// avec la raison, et ne se choisissent pas. « Gérer mes Pages » est un vrai lien dans la liste (menu Radix : clavier et lecteur d'écran).
import { Button, Eyebrow, ListMenu, cn } from '@pubeka/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import type { MetaPage } from '../meta-connection/api';
import { duplicateNames, isUsablePage, lacksAdsRight, pageAvailability } from './page-choice';
import { useSession } from './session-context';
import { usePageChoice } from './use-page-choice';

const BOX = 'border-line bg-bg rounded-md border p-3';
const ROW = 'flex min-h-11 min-w-0 items-center gap-2 text-left';

type Reason = 'out_of_plan' | 'lost' | 'inactive' | 'no_ads_right';

function useReasonText(): (page: MetaPage) => string | null {
  const t = useTranslations('shell.page_selector.reason');
  return (page) => {
    const state = pageAvailability(page);
    // Une Page active sans droit de publicité reste choisissable, mais la ligne dit pourquoi sa prochaine publication sera refusée.
    if (state === 'available') return lacksAdsRight(page) ? t('no_ads_right') : null;
    return t(state satisfies Reason);
  };
}

/** Deux Pages au même nom : la fin de l'identifiant Meta les distingue. */
function useDescribe(pages: readonly MetaPage[]): (page: MetaPage) => string | null {
  const doubles = duplicateNames(pages);
  const reasonOf = useReasonText();
  return (page) => {
    const reason = reasonOf(page);
    const tail = doubles.has(page.name) ? `…${page.meta_page_id.slice(-4)}` : null;
    return [tail, reason].filter((part) => part !== null).join(' · ') || null;
  };
}

function Name({ page, line }: { page: MetaPage; line: string | null }): ReactNode {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="text-title truncate font-semibold" title={page.name}>
        {page.name}
      </span>
      {line === null ? null : <span className="text-meta text-muted truncate">{line}</span>}
    </span>
  );
}

function PageMenu({
  pages,
  current,
  onChoose,
  labelId,
}: {
  pages: readonly MetaPage[];
  current: MetaPage | null;
  onChoose: (id: string) => void;
  labelId: string;
}): ReactNode {
  const t = useTranslations('shell.page_selector');
  const describe = useDescribe(pages);
  return (
    <ListMenu
      className="mt-2"
      labelledBy={labelId}
      menuLabel={t('menu_label')}
      value={current?.id ?? ''}
      emptyLabel={t('none_active')}
      // Les Pages qu'on peut choisir d'abord, les grisées ensuite ; l'ordre du serveur est gardé à l'intérieur de chaque groupe.
      options={[...pages]
        .sort((x, y) => Number(isUsablePage(y)) - Number(isUsablePage(x)))
        .map((page) => ({
          value: page.id,
          label: page.name,
          description: describe(page) ?? undefined,
          unavailable: pageAvailability(page) !== 'available',
        }))}
      onValueChange={onChoose}
      renderFooter={(className) => (
        <Link href="/reglages/pages" className={className}>
          {t('manage')}
        </Link>
      )}
    />
  );
}

function OnlyPage({ page }: { page: MetaPage }): ReactNode {
  const describe = useDescribe([page]);
  return (
    <Link
      href="/reglages/pages"
      className={cn(ROW, 'border-field-line bg-panel mt-2 w-full rounded-md border px-3')}
    >
      <Name page={page} line={describe(page)} />
      <ChevronRight aria-hidden="true" className="text-muted size-4 shrink-0" />
    </Link>
  );
}

export function PageSelector(): ReactNode {
  const t = useTranslations('shell.page_selector');
  const common = useTranslations('common');
  const session = useSession();
  const labelId = useId();
  const workspace = session.workspace;
  // Espace verrouillé : les Pages sont refusées par le serveur et l'écran de verrouillage remplace tout ; pas de menu.
  const locked = workspace?.status === 'locked';
  const choice = usePageChoice(locked ? null : (workspace?.id ?? null));
  if (locked) return null;

  let body: ReactNode;
  if (workspace === null || (choice.status === 'ready' && choice.pages.length === 0)) {
    body = (
      <Link
        href="/bienvenue/meta"
        className="text-title text-ink mt-2 inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
      >
        {t('connect')}
      </Link>
    );
  } else if (choice.status === 'loading') {
    // Même hauteur que le menu : rien ne saute à l'arrivée des Pages ; jamais « Aucune Page connectée » avant la réponse.
    body = (
      <p role="status" className="text-meta text-muted mt-2 flex min-h-11 items-center px-3">
        {common('loading')}
      </p>
    );
  } else if (choice.status === 'error') {
    body = (
      <div role="alert" className="mt-2 flex flex-col items-start gap-1">
        <p className="text-meta text-error font-semibold">{t('load_failed')}</p>
        <Button type="button" variant="quiet" size="sm" onClick={choice.refetch}>
          {common('retry')}
        </Button>
      </div>
    );
  } else if (choice.pages.length === 1 && choice.pages[0] !== undefined) {
    body = <OnlyPage page={choice.pages[0]} />;
  } else {
    body = (
      <PageMenu
        pages={choice.pages}
        current={choice.current}
        onChoose={choice.choose}
        labelId={labelId}
      />
    );
  }
  return (
    <section aria-labelledby={labelId} className={BOX}>
      <Eyebrow id={labelId}>{t('label')}</Eyebrow>
      {body}
    </section>
  );
}
