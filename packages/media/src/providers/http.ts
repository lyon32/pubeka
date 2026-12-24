// Appel HTTP des clients de fournisseurs : délai de 20 s, aucune redirection suivie, aucune
// erreur qui laisse passer un en-tête, une clé ou un message du fournisseur.
import type { RequestRef, SubmitOutcome } from './types';

export const PROVIDER_TIMEOUT_MS = 20_000;
const MAX_BODY_CHARS = 1_000_000;

export type HttpResult =
  | { kind: 'response'; status: number; json: unknown }
  | { kind: 'failure'; reason: 'timeout' | 'network' };

export interface HttpInit {
  method: 'GET' | 'POST' | 'PUT';
  headers: Record<string, string>;
  body?: string;
}

export type Http = (url: string, init: HttpInit) => Promise<HttpResult>;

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
      const text = await res.text();
      let json: unknown;
      if (text.length > 0 && text.length <= MAX_BODY_CHARS) {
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
  if (!ENDPOINT.test(endpoint)) throw new Error('endpoint invalide');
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
