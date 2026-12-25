// Vérification des webhooks fal (ED25519). Documentation :
// https://fal.ai/docs/documentation/model-apis/inference/webhooks#verifying-your-webhook
// Message signé : id \n user \n timestamp \n sha256hex(corps brut). Corps brut seulement.
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import type { WebhookVerification } from './types';

export const FAL_JWKS_URL = 'https://rest.fal.ai/.well-known/jwks.json';
export const FAL_JWKS_MAX_AGE_MS = 24 * 3_600_000;
export const FAL_WEBHOOK_TOLERANCE_S = 300;
/** Rotation de clé : une signature refusée provoque une relecture des clés, au plus toutes les 5 minutes. */
export const FAL_JWKS_REFRESH_MIN_MS = 5 * 60_000;
const JWKS_TIMEOUT_MS = 10_000;

const jwksSchema = z.object({ keys: z.array(z.object({ x: z.string().min(1) })) });

export interface FalWebhookVerifierDeps {
  fetch: typeof fetch;
  now: () => Date;
}

export interface FalWebhookVerifier {
  verify(args: { headers: Headers; rawBody: string }): Promise<WebhookVerification>;
}

function toKey(x: string): KeyObject | null {
  try {
    return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
  } catch {
    return null;
  }
}

export function createFalWebhookVerifier(deps: FalWebhookVerifierDeps): FalWebhookVerifier {
  let cache: { keys: KeyObject[]; loadedAt: number } | null = null;
  // Dernière lecture réseau des clés, réussie ou non : plafond de 5 min, panne comprise (aucun appel par signature fausse).
  let lastFetchTry: number | null = null;

  async function loadKeys(force: boolean): Promise<KeyObject[]> {
    const nowMs = deps.now().getTime();
    const fresh = cache !== null && nowMs - cache.loadedAt < FAL_JWKS_MAX_AGE_MS;
    if (!force && fresh && cache !== null) return cache.keys;
    if (lastFetchTry !== null && nowMs - lastFetchTry < FAL_JWKS_REFRESH_MIN_MS) {
      return fresh && cache !== null ? cache.keys : [];
    }
    lastFetchTry = nowMs;
    try {
      const res = await deps.fetch(FAL_JWKS_URL, {
        redirect: 'manual',
        signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
      });
      if (!res.ok) return fresh && cache !== null ? cache.keys : [];
      const parsed = jwksSchema.safeParse(await res.json());
      if (!parsed.success) return fresh && cache !== null ? cache.keys : [];
      const keys = parsed.data.keys
        .map((k) => toKey(k.x))
        .filter((k): k is KeyObject => k !== null);
      if (keys.length === 0) return fresh && cache !== null ? cache.keys : [];
      cache = { keys, loadedAt: nowMs };
      return keys;
    } catch {
      return fresh && cache !== null ? cache.keys : [];
    }
  }

  return {
    async verify({ headers, rawBody }) {
      const id = headers.get('x-fal-webhook-request-id');
      const user = headers.get('x-fal-webhook-user-id');
      const timestamp = headers.get('x-fal-webhook-timestamp');
      const signature = headers.get('x-fal-webhook-signature');
      if (id === null || user === null || timestamp === null || signature === null) {
        return { ok: false, reason: 'missing_header' };
      }
      const seconds = /^\d{1,12}$/.test(timestamp) ? Number(timestamp) : Number.NaN;
      if (
        Number.isNaN(seconds) ||
        Math.abs(deps.now().getTime() / 1000 - seconds) > FAL_WEBHOOK_TOLERANCE_S
      ) {
        return { ok: false, reason: 'timestamp' };
      }
      if (!/^(?:[0-9a-f]{2})+$/i.test(signature)) return { ok: false, reason: 'signature' };

      const cachedBefore =
        cache !== null && deps.now().getTime() - cache.loadedAt < FAL_JWKS_MAX_AGE_MS;
      const keys = await loadKeys(false);
      if (keys.length === 0) return { ok: false, reason: 'unknown_key' };

      const digest = createHash('sha256').update(rawBody, 'utf8').digest('hex');
      const message = Buffer.from([id, user, timestamp, digest].join('\n'), 'utf8');
      const sig = Buffer.from(signature, 'hex');
      const check = (list: KeyObject[]): boolean =>
        list.some((key) => verify(null, message, key, sig));
      if (check(keys)) return { ok: true };

      // Rotation de clé : si les clés venaient du cache, on les relit une fois (au plus toutes les 5 min).
      if (cachedBefore) {
        const fresh = await loadKeys(true); // plafonnée : au plus une lecture toutes les 5 min
        if (fresh !== keys && check(fresh)) return { ok: true };
      }
      return { ok: false, reason: 'signature' };
    },
  };
}
