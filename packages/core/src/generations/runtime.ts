// Dépendances d'exécution des générations, construites depuis l'environnement (ENV_SETUP §1.7). Avec `PUBEKA_FAKE_PROVIDERS`
// contenant `media` (ou `all`), les FAUX fournisseurs sont servis : aucun réseau, aucune dépense. Sinon un client réel n'existe que
// si sa clé est posée ; sans clé, le modèle est « indisponible » (jamais un plantage au démarrage). Le webhook est vérifié ICI,
// avec la méthode du fournisseur : fal (ED25519, clés publiques de fal), Higgsfield (Standard Webhooks, secret partagé).
import type { ServiceClient } from '@pubeka/db';
import {
  createFalClient,
  createFalWebhookVerifier,
  createHiggsfieldClient,
  FakeMediaProvider,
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
import { fakeScenePng } from './fake-images';
import { createFileFetcher } from './fetch-result-file';
import { mediaGenerateAllowed, usesFakeMedia } from './media-switch';
import type { FileFetcher, GenerationDeps } from './ports';
import { createGenerationDb, createGenerationStorage } from './supabase-adapters';

export type MediaRuntimeEnv = Pick<
  Env,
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
let fakes: FakePair | undefined;

/** Les faux fournisseurs du processus (développement, tests d'intégration) : mêmes instances pour la route, le webhook et les tâches. */
export function fakeMediaProviders(): FakePair {
  fakes ??= {
    fal: new FakeMediaProvider({ flavor: 'fal' }),
    higgsfield: new FakeMediaProvider({ flavor: 'higgsfield', idempotent: true }),
  };
  return fakes;
}

/** Tests seulement : repart de faux fournisseurs vierges. */
export function resetFakeMediaProviders(): void {
  fakes = undefined;
}

// Une petite image valide : le faux fournisseur ne sert que des adresses, la copie lit ces octets au lieu d'aller sur le réseau,
// et le rendu des calques (S22) la décode.
const FAKE_PNG = fakeScenePng();

const fakeFetchFile: FileFetcher = (_url, policy) =>
  Promise.resolve({
    ok: true,
    file: { bytes: FAKE_PNG, contentType: 'image/png', ext: 'png', kind: policy.kind },
  });

export function createMediaRuntime(
  env: MediaRuntimeEnv,
  svc: ServiceClient,
  now: () => Date,
): MediaRuntime {
  const fake = usesFakeMedia(env);
  const clients: Partial<Record<ProviderCode, MediaProviderClient>> = {};
  let falVerifier: FalWebhookVerifier;
  let higgsfieldSecret: string | undefined;
  if (fake) {
    const pair = fakeMediaProviders();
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
