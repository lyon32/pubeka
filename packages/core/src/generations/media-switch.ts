// Interrupteur des générations RÉELLES (S21). Chaque envoi chez fal ou Higgsfield coûte de l'argent : avec de VRAIS fournisseurs, il
// faut `PUBEKA_MEDIA_GENERATE=enabled` (valeur exacte). Absent, vide ou autre : DÉSACTIVÉ, par défaut et en production aussi.
// Avec les faux fournisseurs (`PUBEKA_FAKE_PROVIDERS` contenant `media`, ou `all`), rien n'est dépensé : il n'est pas exigé.
import type { Env } from '@pubeka/shared';

export const MEDIA_SWITCH_ENABLED = 'enabled';

export function usesFakeMedia(env: Pick<Env, 'PUBEKA_FAKE_PROVIDERS'>): boolean {
  const list = env.PUBEKA_FAKE_PROVIDERS;
  if (list === undefined) return false;
  return list === 'all' || list.split(',').some((p) => p.trim() === 'media');
}

export function mediaGenerateAllowed(
  env: Pick<Env, 'PUBEKA_FAKE_PROVIDERS' | 'PUBEKA_MEDIA_GENERATE'>,
): boolean {
  return usesFakeMedia(env) || env.PUBEKA_MEDIA_GENERATE === MEDIA_SWITCH_ENABLED;
}
