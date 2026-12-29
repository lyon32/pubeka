// Règles du menu « Page » (APPFLOW §2.1) : pures, sans React. Le serveur dit l'état de chaque Page (`active`, `lost`, `out_of_plan`) ;
// l'écran n'en déduit rien d'autre. Seul l'identifiant de la Page choisie est gardé sur l'appareil (LLD §7).
import type { MetaPage } from '../meta-connection/api';

export type PageAvailability = 'available' | 'lost' | 'no_ads_right' | 'out_of_plan' | 'inactive';

type PageState = Pick<MetaPage, 'active' | 'lost' | 'out_of_plan' | 'can_advertise'>;

/**
 * `lost` d'abord : une Page perdue n'est jamais présentée comme simplement hors formule. Une Page INACTIVE dont l'utilisateur n'a pas le droit de
 * faire de la publicité est grisée « pas le droit » (elle ne s'active pas). Une Page déjà ACTIVE qui perd ce droit reste choisissable : on voit
 * encore ses publicités et ses chiffres ; seule sa prochaine publication est refusée, et l'écran le dit (`lacksAdsRight`).
 */
export function pageAvailability(page: PageState): PageAvailability {
  if (page.lost) return 'lost';
  if (!page.active && page.can_advertise === false) return 'no_ads_right';
  if (page.out_of_plan) return 'out_of_plan';
  return page.active ? 'available' : 'inactive';
}

/** Meta dit que l'utilisateur n'a pas le droit de faire de la publicité avec cette Page (inconnu : faux, rien n'est dit). */
export function lacksAdsRight(page: Pick<MetaPage, 'can_advertise'>): boolean {
  return page.can_advertise === false;
}

export function isUsablePage(page: PageState): boolean {
  return pageAvailability(page) === 'available';
}

/**
 * La Page affichée : celle retenue sur l'appareil si elle est encore utilisable, sinon la première Page active, sans message.
 * `null` quand aucune Page n'est utilisable (aucune, ou toutes perdues / inactives).
 */
export function resolveCurrentPage<T extends Pick<MetaPage, 'id'> & PageState>(
  pages: readonly T[],
  storedId: string | undefined,
): T | null {
  const usable = pages.filter(isUsablePage);
  return usable.find((page) => page.id === storedId) ?? usable[0] ?? null;
}

/** Clé de la mémoire de l'appareil : un espace, une personne (appareil partagé). */
export function choiceKey(userId: string, workspaceId: string): string {
  return `${userId}:${workspaceId}`;
}

/** Les noms portés par plusieurs Pages : on ajoute alors la fin de l'identifiant Meta pour les distinguer. */
export function duplicateNames(pages: readonly Pick<MetaPage, 'name'>[]): ReadonlySet<string> {
  const seen = new Set<string>();
  const doubles = new Set<string>();
  for (const { name } of pages) {
    if (seen.has(name)) doubles.add(name);
    seen.add(name);
  }
  return doubles;
}
