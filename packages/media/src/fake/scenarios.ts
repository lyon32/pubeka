// Scénarios de développement du faux fournisseur (S23) : l'identifiant (`endpoint`) d'un modèle d'ESSAI (semé par `supabase/seed.sql`,
// jamais par une migration) décide de ce que chaque visuel devient, pour montrer chaque état d'une génération sans rien dépenser.
// Table pure : `slot` est le rang du visuel dans la génération (0 pour le premier). Un autre endpoint n'a aucun scénario.
import type { FakePlan } from './fake-media-provider';

export const SCENARIO_ENDPOINTS = {
  /** Tout réussit, un visuel à la fois : 2 s, 4 s, 6 s… */
  staggered: 'fake/essai-reussite-echelonnee',
  /** Le 3e visuel (et le 6e) échoue, les autres réussissent : génération partielle, crédit rendu. */
  oneInThreeFails: 'fake/essai-un-sur-trois-echoue',
  /** Tout est refusé (contenu refusé par le fournisseur). */
  allRefused: 'fake/essai-tout-refuse',
  /** Le 3e visuel (et le 6e) est refusé, les autres réussissent. */
  oneInThreeRefused: 'fake/essai-un-sur-trois-refuse',
  /** Ne démarre jamais : sert à la bascule et à l'annulation. */
  staysQueued: 'fake/essai-reste-en-file',
  /** TR-PRF-07 : la position décroît (12, 11, … 1), puis le travail démarre, puis chaque visuel est livré en quelques secondes. */
  queuePosition: 'fake/essai-position-file',
} as const;

const STEP_S = 2;
// 12 places à 2 s : le serveur ne relit le statut que toutes les 10 s, il faut au moins deux valeurs lisibles (≈ 7, puis ≈ 2).
const QUEUE_FROM = 12;

export function devScenario(endpoint: string, slot: number): FakePlan | undefined {
  const done = { afterS: STEP_S * (slot + 1) } as const;
  const third = slot % 3 === 2;
  switch (endpoint) {
    case SCENARIO_ENDPOINTS.staggered:
      return { ...done, outcome: 'succeeded' };
    case SCENARIO_ENDPOINTS.oneInThreeFails:
      return third ? { afterS: STEP_S, outcome: 'failed' } : { ...done, outcome: 'succeeded' };
    case SCENARIO_ENDPOINTS.allRefused:
      return { afterS: STEP_S, outcome: 'nsfw' };
    case SCENARIO_ENDPOINTS.oneInThreeRefused:
      return third ? { afterS: STEP_S, outcome: 'nsfw' } : { ...done, outcome: 'succeeded' };
    case SCENARIO_ENDPOINTS.queuePosition:
      return {
        afterS: QUEUE_FROM * STEP_S + STEP_S * (slot + 1),
        outcome: 'succeeded',
        queue: { from: QUEUE_FROM, stepS: STEP_S },
      };
    case SCENARIO_ENDPOINTS.staysQueued:
      return 'never';
    default:
      return undefined;
  }
}
