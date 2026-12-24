// Appel HTTP des clients de fournisseurs : délai de 20 s, aucune redirection suivie, aucune
// erreur qui laisse passer un en-tête, une clé ou un message du fournisseur.
import { ProviderConfigError, type RequestRef, type SubmitOutcome } from './types';

export const PROVIDER_TIMEOUT_MS = 20_000;
export const MAX_BODY_BYTES = 1_000_000;

export type HttpResult =
  | { kind: 'response'; status: number; json: unknown }
  | { kind: 'failure'; reason: 'timeout' | 'network' };

export interface HttpInit {
  method: 'GET' | 'POST' | 'PUT';
  headers: Record<string, string>;
  body?: string;
}

export type Http = (url: string, init: HttpInit) => Promise<HttpResult>;

/** Lit le corps EN FLUX, au plus MAX_BODY_BYTES : au-delà, la lecture est annulée et le corps ignoré (`null`). */
async function readBounded(res: Response): Promise<string | null> {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    const chunk: unknown = next.value;
    // Un morceau qui n'est pas un tableau d'octets, ou qui dépasse la limite : lecture annulée, corps ignoré.
    if (!(chunk instanceof Uint8Array) || total + chunk.length > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    total += chunk.length;
    chunks.push(chunk);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.length;
  }
  return new TextDecoder().decode(all);
}

export function createHttp(fetchFn: typeof fetch, timeoutMs: number = PROVIDER_TIMEOUT_MS): Http {
  return async (url, init) => {
    try {
      const res = await fetchFn(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body === undefined ? {} : { body: init.body }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await readBounded(res);
      let json: unknown;
      if (text !== null && text.length > 0) {
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
      }
      return { kind: 'response', status: res.status, json };
    } catch (error) {
      const timedOut =
        error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      return { kind: 'failure', reason: timedOut ? 'timeout' : 'network' };
    }
  };
}

const ENDPOINT = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)+$/i;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** Le chemin d'un modèle vient de la base : on le contrôle avant de l'ajouter à une URL. */
export function assertEndpoint(endpoint: string): void {
  if (!ENDPOINT.test(endpoint)) throw new ProviderConfigError('endpoint invalide');
}

export function isRequestId(value: string): boolean {
  return REQUEST_ID.test(value);
}

export function assertRef(ref: RequestRef): boolean {
  return isRequestId(ref.requestId) && ENDPOINT.test(ref.endpoint);
}

/**
 * Trois issues, jamais une quatrième : accepté, refusé avec certitude (4xx), ou ambigu.
 * Tout ce qui n'est ni 2xx lisible ni 4xx est ambigu : l'envoi a pu partir.
 */
export function classifySubmit(
  res: HttpResult,
  readRequestId: (json: unknown) => string | null,
): SubmitOutcome {
  if (res.kind === 'failure') return { kind: 'ambiguous', reason: res.reason };
  if (res.status >= 200 && res.status < 300) {
    const requestId = readRequestId(res.json);
    return requestId !== null && isRequestId(requestId)
      ? { kind: 'accepted', requestId }
      : { kind: 'ambiguous', reason: 'unreadable' };
  }
  // 408 : le fournisseur a peut-être reçu l'envoi, le refus n'est pas certain.
  if (res.status >= 400 && res.status < 500 && res.status !== 408)
    return { kind: 'rejected', httpStatus: res.status };
  return { kind: 'ambiguous', reason: 'server_error' };
}
