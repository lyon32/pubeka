import 'server-only';
// Dépendances des routes « visuels » : celles des générations, plus la passerelle IA du Designer (texte seulement).
import { createVisualDeps, type VisualDeps } from '@pubeka/core';
import { getEnv } from '@pubeka/shared';
import { mediaJobs, mediaRuntime } from '../generations/services';

let override: VisualDeps | undefined;

export function visualDeps(): VisualDeps {
  return override ?? createVisualDeps(mediaRuntime().deps, getEnv(), mediaJobs());
}

/** Tests d'intégration seulement : remplace la passerelle IA. Refusé en production. */
export function overrideVisualDeps(deps: VisualDeps | undefined): void {
  if (getEnv().NEXT_PUBLIC_APP_ENV === 'production') {
    throw new Error('overrideVisualDeps est réservé aux tests');
  }
  override = deps;
}
