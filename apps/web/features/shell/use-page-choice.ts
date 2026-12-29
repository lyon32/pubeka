'use client';
// Le menu « Page » côté données (APPFLOW §2.1) : les Pages viennent de TanStack Query, seul l'identifiant choisi est gardé sur
// l'appareil. Tant que l'état n'est pas lu (Pages en chargement, stockage pas encore lu), `status` n'est PAS `ready` : aucun écran
// n'affiche de chiffres ni « Aucune Page connectée » avant d'avoir la réponse.
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { usePages, type MetaPage } from '../meta-connection/api';
import { usePageStore } from '../../stores/page-store';
import { choiceKey, resolveCurrentPage } from './page-choice';
import { useSession } from './session-context';

function subscribe(onChange: () => void): () => void {
  return usePageStore.persist.onFinishHydration(onChange);
}
const hydrated = (): boolean => usePageStore.persist.hasHydrated();
const notHydrated = (): boolean => false;

export interface PageChoice {
  status: 'loading' | 'error' | 'ready';
  pages: readonly MetaPage[];
  /** La Page affichée ; `null` si aucune n'est utilisable. */
  current: MetaPage | null;
  /** Identifiant à envoyer comme `page_id` ; `null` = toute l'espace. */
  filterId: string | null;
  choose: (pageId: string) => void;
  refetch: () => void;
}

export function usePageChoice(workspaceId: string | null): PageChoice {
  const session = useSession();
  const ready = useSyncExternalStore(subscribe, hydrated, notHydrated);
  useEffect(() => {
    if (!usePageStore.persist.hasHydrated()) void usePageStore.persist.rehydrate();
  }, []);
  const pages = usePages(workspaceId ?? '', workspaceId !== null);
  const key = choiceKey(session.userId, workspaceId ?? '');
  const stored = usePageStore((state) => state.choices[key]);
  const choose = useCallback(
    (pageId: string) => {
      usePageStore.getState().choose(key, pageId);
    },
    [key],
  );
  const refetch = useCallback(() => {
    void pages.refetch();
  }, [pages]);
  const list = pages.data?.data ?? [];
  if (workspaceId === null) {
    return { status: 'ready', pages: list, current: null, filterId: null, choose, refetch };
  }
  const status =
    pages.isError && pages.data === undefined
      ? 'error'
      : pages.data === undefined || !ready
        ? 'loading'
        : 'ready';
  const current = status === 'ready' ? resolveCurrentPage(list, stored) : null;
  return { status, pages: list, current, filterId: current?.id ?? null, choose, refetch };
}
