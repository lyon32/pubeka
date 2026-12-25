// Dépendances d'exécution des générations, construites depuis l'environnement (ENV_SETUP §1.7). Avec `PUBEKA_FAKE_PROVIDERS`
// contenant `media` (ou `all`), les FAUX fournisseurs sont servis : aucun réseau, aucune dépense. Sinon un client réel n'existe que
// si sa clé est posée ; sans clé, le modèle est « indisponible » (jamais un plantage au démarrage). Le webhook est vérifié ICI,
// avec la méthode du fournisseur : fal (ED25519, clés publiques de fal), Higgsfield (Standard Webhooks, secret partagé).
import type { ServiceClient } from '@pubeka/db';
import {
  createFalClient,
  createFalWebhookVerifier,
  createHiggsfieldClient,
  devScenario,
  FakeMediaProvider,
  type FakeRequest,
  type MediaFile,
  parseFalWebhookBody,
  parseHiggsfieldWebhookBody,
  verifyStandardWebhook,
  type FalWebhookVerifier,
  type MediaProviderClient,
  type ProviderCode,
  type WebhookResult,
  type WebhookVerification,
} from '@pubeka/media';
import type { Env } from '@pubeka/shared';
import { fakeCutoutPng, fakeScenePng } from './fake-images';
import { createFileFetcher } from './fetch-result-file';
import { mediaGenerateAllowed, usesFakeMedia } from './media-switch';
import type { FileFetcher, GenerationDeps } from './ports';
import { createGenerationDb, createGenerationStorage } from './supabase-adapters';

export type MediaRuntimeEnv = Pick<
  Env,
  | 'NEXT_PUBLIC_APP_ENV'
  | 'PUBEKA_FAKE_PROVIDERS'
  | 'PUBEKA_MEDIA_GENERATE'
  | 'FAL_KEY'
  | 'HF_KEY'
  | 'HIGGSFIELD_WEBHOOK_SECRET'
  | 'NEXT_PUBLIC_APP_URL'
>;

export type WebhookProviderCode = Extract<ProviderCode, 'fal' | 'higgsfield'>;

export interface MediaRuntime {
  deps: GenerationDeps;
  /** Vérifie la signature sur le corps BRUT, avant toute lecture du JSON. */
  verifyWebhook(
    provider: WebhookProviderCode,
    headers: Headers,
    rawBody: string,
  ): Promise<WebhookVerification>;
  /** Lit le corps déjà signé. `null` : forme inconnue. */
  parseWebhook(provider: WebhookProviderCode, rawBody: string): WebhookResult | null;
}

interface FakePair {
  fal: FakeMediaProvider;
  higgsfield: FakeMediaProvider;
}
// Gardés sur `globalThis` : Next.js peut charger ce module plusieurs fois (une route, le webhook, les tâches `inline`), et le webhook
// n'est vérifié que par la clé du faux qui a reçu l'envoi.
const FAKES_KEY = Symbol.for('pubeka.fakeMediaProviders');
const holder = globalThis as { [FAKES_KEY]?: FakePair | undefined };

// Développement : une requête se termine seule après un court délai (sinon elle resterait en file pour toujours et une génération
// avec photo n'aboutirait jamais). Un détourage (tentative `cutout:<job>`) rend une image à fond transparent, une scène une image
// pleine. Option EXPLICITE : sans elle (tests, CI), la requête
// ne bouge que par les leviers du faux (`succeed`, `fail`, `start`, `buildWebhook`). Les mêmes instances servent la route et les tâches ;
// l'option ne compte qu'à la première création.
const CUTOUT_SUFFIX = '.cutout';
// S23 : les modèles d'essai (`devScenario`) choisissent ce que devient chaque visuel, et le faux POSTE lui-même son webhook signé
// vers la vraie route de CE processus (sans Trigger.dev, personne d'autre ne lirait le résultat). `app.localhost` ne se résout pas
// dans Node : on rejoint la boucle locale, sur le port de l'adresse du webhook.
function localWebhookUrl(webhookUrl: string): string {
  const url = new URL(webhookUrl);
  url.protocol = 'http:';
  url.hostname = '127.0.0.1';
  if (url.port === '') url.port = '5173';
  return url.toString();
}

const DEV_COMPLETION = {
  autoCompleteAfterS: 2,
  plan: devScenario,
  fileFor: (r: FakeRequest): readonly MediaFile[] => [
    {
      url: `https://files.fake.test/${r.requestId}${r.attemptId.startsWith('cutout:') ? CUTOUT_SUFFIX : ''}.png`,
      contentType: 'image/png',
    },
  ],
};

/** Les faux fournisseurs du processus (développement, tests d'intégration) : mêmes instances pour la route, le webhook et les tâches. */
export function fakeMediaProviders(
  options: { autoComplete?: boolean; deliverFetch?: typeof fetch } = {},
): FakePair {
  // `deliverFetch` : les tests d'intégration branchent la livraison directement sur la route du webhook, sans réseau.
  const completion =
    options.autoComplete === true
      ? {
          ...DEV_COMPLETION,
          deliver: {
            url: localWebhookUrl,
            ...(options.deliverFetch === undefined ? {} : { fetch: options.deliverFetch }),
          },
        }
      : {};
  const pair: FakePair = holder[FAKES_KEY] ?? {
    fal: new FakeMediaProvider({ flavor: 'fal', ...completion }),
    higgsfield: new FakeMediaProvider({
      flavor: 'higgsfield',
      idempotent: true,
      ...completion,
    }),
  };
  holder[FAKES_KEY] = pair;
  return pair;
}

/** Tests seulement : repart de faux fournisseurs vierges. */
export function resetFakeMediaProviders(): void {
  holder[FAKES_KEY] = undefined;
}

// Une petite image valide : le faux fournisseur ne sert que des adresses, la copie lit ces octets au lieu d'aller sur le réseau,
// et le rendu des calques (S22) la décode.
const FAKE_PNG = fakeScenePng();
const FAKE_CUTOUT_PNG = fakeCutoutPng();

const fakeFetchFile: FileFetcher = (url, policy) =>
  Promise.resolve({
    ok: true,
    file: {
      bytes: url.endsWith(`${CUTOUT_SUFFIX}.png`) ? FAKE_CUTOUT_PNG : FAKE_PNG,
      contentType: 'image/png',
      ext: 'png',
      kind: policy.kind,
    },
  });

export function createMediaRuntime(
  env: MediaRuntimeEnv,
  svc: ServiceClient,
  now: () => Date,
  options: { devAutoComplete?: boolean } = {},
): MediaRuntime {
  // Même règle que `env.ts` et `job-env.ts` : aucune liste de faux fournisseurs en production.
  if (env.NEXT_PUBLIC_APP_ENV === 'production' && env.PUBEKA_FAKE_PROVIDERS !== undefined) {
    throw new Error('PUBEKA_FAKE_PROVIDERS : interdite en production');
  }
  const fake = usesFakeMedia(env);
  const clients: Partial<Record<ProviderCode, MediaProviderClient>> = {};
  let falVerifier: FalWebhookVerifier;
  let higgsfieldSecret: string | undefined;
  if (fake) {
    // Par défaut : seulement sous `pnpm dev` (NODE_ENV=development), ou quand le parcours e2e (`next start`) le demande par
    // PUBEKA_FAKE_MEDIA_AUTO=1. Les tests (vitest) et la CI gardent le faux piloté à la main. Jamais en production : ce bloc n'existe
    // qu'avec des faux fournisseurs, et la garde plus haut les refuse.
    const pair = fakeMediaProviders({
      autoComplete:
        options.devAutoComplete ??
        (process.env.NODE_ENV === 'development' || process.env.PUBEKA_FAKE_MEDIA_AUTO === '1'),
    });
    clients.fal = pair.fal;
    clients.higgsfield = pair.higgsfield;
    falVerifier = createFalWebhookVerifier({ fetch: pair.fal.falJwksFetch, now });
    higgsfieldSecret = pair.higgsfield.webhookSecret;
  } else {
    if (env.FAL_KEY !== undefined) clients.fal = createFalClient({ apiKey: env.FAL_KEY, fetch });
    if (env.HF_KEY !== undefined) {
      clients.higgsfield = createHiggsfieldClient({ credentials: env.HF_KEY, fetch });
    }
    falVerifier = createFalWebhookVerifier({ fetch, now });
    higgsfieldSecret = env.HIGGSFIELD_WEBHOOK_SECRET;
  }
  const base = env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, '');
  const deps: GenerationDeps = {
    db: createGenerationDb(svc),
    storage: createGenerationStorage(svc),
    clients,
    fetchFile: fake ? fakeFetchFile : createFileFetcher(),
    generationEnabled: () => mediaGenerateAllowed(env),
    webhookUrl: (provider, ref) =>
      `${base}/api/v1/webhooks/${provider}?attempt=${encodeURIComponent(ref.attemptId)}`,
  };
  return {
    deps,
    verifyWebhook(provider, headers, rawBody) {
      if (provider === 'fal') return falVerifier.verify({ headers, rawBody });
      return Promise.resolve(
        verifyStandardWebhook({ secret: higgsfieldSecret, headers, rawBody, now: now() }),
      );
    },
    parseWebhook(provider, rawBody) {
      return provider === 'fal'
        ? parseFalWebhookBody(rawBody)
        : parseHiggsfieldWebhookBody(rawBody);
    },
  };
}
