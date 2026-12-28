// Le client SasPay, vrai ou faux, à partir de l'environnement (ENV_SETUP §1.1, §1.5). Aucun secret n'est lu ici autrement que par le
// paramètre `env` (déjà validé par `getEnv`, dont la garde d'adresse : l'adresse choisit l'environnement, TR-SEC-05).
import { randomBytes } from 'node:crypto';
import { createSaspayClient, FakeSaspay, type SaspayPort } from '@pubeka/billing';
import { AppError } from '@pubeka/contracts';
import { type Env, isSaspayFake } from '@pubeka/shared';
import { fileOutcomeSource } from './saspay-outcome-files';

export type SaspayEnv = Pick<
  Env,
  'PUBEKA_FAKE_PROVIDERS' | 'PUBEKA_FAKE_SASPAY_DIR' | 'SASPAY_API_URL' | 'SASPAY_SECRET_KEY'
>;

/** `PUBEKA_FAKE_PROVIDERS` vaut `all`, ou une liste qui contient `saspay`. */
export function usesFakeSaspay(env: Pick<Env, 'PUBEKA_FAKE_PROVIDERS'>): boolean {
  return isSaspayFake(env.PUBEKA_FAKE_PROVIDERS);
}

let sharedFake: FakeSaspay | undefined;

/** Le faux SasPay du processus (le même pour toutes les requêtes) : les tests et le parcours P4 le pilotent depuis ici. */
export function sharedFakeSaspay(outcomeDir?: string): FakeSaspay {
  // Préfixe aléatoire par processus : une base qui garde les paiements d'une exécution à l'autre ne reçoit jamais deux fois le même identifiant.
  // `outcomeDir` (PUBEKA_FAKE_SASPAY_DIR, parcours P4 seulement) ne compte qu'à la création : la source d'issues est posée une fois.
  sharedFake ??= new FakeSaspay({
    idPrefix: `${randomBytes(3).toString('hex')}_`,
    ...(outcomeDir === undefined ? {} : { outcomeSource: fileOutcomeSource(outcomeDir) }),
  });
  return sharedFake;
}

export function createSaspayPort(env: SaspayEnv): SaspayPort {
  if (usesFakeSaspay(env)) return sharedFakeSaspay(env.PUBEKA_FAKE_SASPAY_DIR);
  if (env.SASPAY_API_URL === undefined || env.SASPAY_SECRET_KEY === undefined) {
    throw new AppError('provider_unavailable', {
      cause: new Error('SASPAY_API_URL ou SASPAY_SECRET_KEY absent'),
    });
  }
  return createSaspayClient({ baseUrl: env.SASPAY_API_URL, secretKey: env.SASPAY_SECRET_KEY });
}
