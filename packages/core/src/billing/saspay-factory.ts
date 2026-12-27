// Le client SasPay, vrai ou faux, à partir de l'environnement (ENV_SETUP §1.1, §1.5). Aucun secret n'est lu ici autrement que par le
// paramètre `env` (déjà validé par `getEnv`, dont la garde d'adresse : l'adresse choisit l'environnement, TR-SEC-05).
import { randomBytes } from 'node:crypto';
import { createSaspayClient, FakeSaspay, type SaspayPort } from '@pubeka/billing';
import { AppError } from '@pubeka/contracts';
import type { Env } from '@pubeka/shared';

export type SaspayEnv = Pick<Env, 'PUBEKA_FAKE_PROVIDERS' | 'SASPAY_API_URL' | 'SASPAY_SECRET_KEY'>;

/** `PUBEKA_FAKE_PROVIDERS` vaut `all`, ou une liste qui contient `saspay`. */
export function usesFakeSaspay(env: Pick<Env, 'PUBEKA_FAKE_PROVIDERS'>): boolean {
  const list = env.PUBEKA_FAKE_PROVIDERS;
  if (list === undefined) return false;
  return list === 'all' || list.split(',').some((p) => p.trim() === 'saspay');
}

let sharedFake: FakeSaspay | undefined;

/** Le faux SasPay du processus (le même pour toutes les requêtes) : les tests et le parcours P4 le pilotent depuis ici. */
export function sharedFakeSaspay(): FakeSaspay {
  // Préfixe aléatoire par processus : une base qui garde les paiements d'une exécution à l'autre ne reçoit jamais deux fois le même identifiant.
  sharedFake ??= new FakeSaspay({ idPrefix: `${randomBytes(3).toString('hex')}_` });
  return sharedFake;
}

export function createSaspayPort(env: SaspayEnv): SaspayPort {
  if (usesFakeSaspay(env)) return sharedFakeSaspay();
  if (env.SASPAY_API_URL === undefined || env.SASPAY_SECRET_KEY === undefined) {
    throw new AppError('provider_unavailable', {
      cause: new Error('SASPAY_API_URL ou SASPAY_SECRET_KEY absent'),
    });
  }
  return createSaspayClient({ baseUrl: env.SASPAY_API_URL, secretKey: env.SASPAY_SECRET_KEY });
}
