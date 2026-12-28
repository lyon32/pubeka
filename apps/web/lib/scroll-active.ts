'use client';
// Barre d'onglets qui défile (Réglages, campagne) : à l'ouverture, l'onglet actif doit être entièrement visible. On ne fait défiler QUE la
// barre (jamais la page, donc pas de `scrollIntoView`), sans animation : un défilement instantané respecte aussi « mouvement réduit ».
import { useEffect, type RefObject } from 'react';

interface Edges {
  left: number;
  right: number;
}

/** Nouvelle position de défilement de la barre pour que l'élément soit entièrement visible ; inchangée s'il l'est déjà. */
export function scrollLeftToShow(bar: Edges, item: Edges, scrollLeft: number): number {
  if (item.right > bar.right) return scrollLeft + (item.right - bar.right);
  if (item.left < bar.left) return scrollLeft + (item.left - bar.left);
  return scrollLeft;
}

export function useScrollActiveIntoView(
  bar: RefObject<HTMLElement | null>,
  activeKey: string,
): void {
  useEffect(() => {
    const element = bar.current;
    const active = element?.querySelector('[aria-current="page"], [aria-selected="true"]');
    if (!element || !active) return;
    const next = scrollLeftToShow(
      element.getBoundingClientRect(),
      active.getBoundingClientRect(),
      element.scrollLeft,
    );
    if (next !== element.scrollLeft) element.scrollTo({ left: next, behavior: 'instant' });
  }, [bar, activeKey]);
}
