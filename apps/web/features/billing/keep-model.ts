// Choix avant de payer une formule plus petite (EC-CAMP-03, EC-TEAM-07) : fonctions pures, sans React ni réseau.
// Pubeka ne choisit JAMAIS à la place du propriétaire : rien n'est présélectionné, et le prix ne dépend pas du choix.
// Le propriétaire reste toujours dans l'équipe et compte dans la limite ; il n'est donc jamais dans la liste envoyée.
import type { Billing, BillingPlan } from './api';

export interface KeepNeeds {
  /** Plus de Pages actives que la formule visée n'en permet. */
  pages: boolean;
  members: boolean;
  pagesLimit: number;
  membersLimit: number;
  pagesActive: number;
  membersNow: number;
  /** Combien de personnes AUTRES que le propriétaire peuvent rester (la limite compte le propriétaire). */
  othersAllowed: number;
}

/** Ce que la formule visée oblige à choisir, d'après les chiffres déjà chargés (jamais d'après une erreur du serveur). */
export function keepNeeds(plan: BillingPlan, quotas: Billing['quotas']): KeepNeeds {
  const pagesActive = quotas.pages_active ?? 0;
  const members = quotas.members ?? 0;
  return {
    pages: pagesActive > plan.max_pages,
    members: members > plan.max_members,
    pagesLimit: plan.max_pages,
    membersLimit: plan.max_members,
    pagesActive,
    membersNow: members,
    othersAllowed: Math.max(0, plan.max_members - 1),
  };
}

export interface KeepSelection {
  pageIds: readonly string[];
  memberIds: readonly string[];
  /** « Je confirme que les personnes non gardées perdent l'accès » : le retrait n'est jamais un effet d'une case oubliée. */
  membersConfirmed: boolean;
}

export const EMPTY_SELECTION: KeepSelection = {
  pageIds: [],
  memberIds: [],
  membersConfirmed: false,
};

/** Ajoute ou retire un identifiant, sans jamais dépasser `max` (une case de plus est ignorée). */
export function toggleId(ids: readonly string[], id: string, max: number): readonly string[] {
  if (ids.includes(id)) return ids.filter((x) => x !== id);
  return ids.length >= max ? ids : [...ids, id];
}

/** Garde seulement les identifiants qui existent encore (les données ont pu changer sous les yeux de la personne). */
export function pruneIds(ids: readonly string[], existing: readonly string[]): readonly string[] {
  const kept = ids.filter((id) => existing.includes(id));
  return kept.length === ids.length ? ids : kept;
}

/** [Payer] n'est actif que si chaque choix nécessaire est fait. */
export function keepReady(needs: KeepNeeds, selection: KeepSelection): boolean {
  if (
    needs.pages &&
    (selection.pageIds.length < 1 || selection.pageIds.length > needs.pagesLimit)
  ) {
    return false;
  }
  if (needs.members) {
    if (selection.memberIds.length > needs.othersAllowed) return false;
    if (!selection.membersConfirmed) return false;
  }
  return true;
}

/** Ce qui part au serveur : seulement les parties nécessaires (le serveur refuse un choix venu sans besoin d'une montée). */
export function keepPayload(
  needs: KeepNeeds,
  selection: KeepSelection,
): { keepPageIds?: readonly string[]; keepMemberIds?: readonly string[] } {
  return {
    ...(needs.pages ? { keepPageIds: selection.pageIds } : {}),
    ...(needs.members ? { keepMemberIds: selection.memberIds } : {}),
  };
}
