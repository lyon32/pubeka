// Appel des actions de connexion (POST /auth/*) depuis un formulaire, sur un clic : jamais dans
// un useEffect. Renvoie l'issue métier, ou « unavailable » si le serveur n'a pas répondu.
import { z } from 'zod';
import { API_TIMEOUT_MS } from '../../lib/api';

export const OUTCOMES = [
  'ok',
  'invalid_credentials',
  'locked',
  'email_not_confirmed',
  'captcha_failed',
  'email_taken',
  'weak_password',
  'rate_limited',
  'link_expired',
  'unavailable',
] as const;
export type Outcome = (typeof OUTCOMES)[number];

const ResponseSchema = z.object({ outcome: z.enum(OUTCOMES) });

export async function postAuth(path: string, body: Record<string, unknown>): Promise<Outcome> {
  // Sans réponse du serveur au bout du délai commun, le formulaire reprend la main : « unavailable » (jamais une attente sans fin).
  const stop = new AbortController();
  const timer = setTimeout(() => {
    stop.abort();
  }, API_TIMEOUT_MS);
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
      signal: stop.signal,
    });
    const parsed = ResponseSchema.safeParse(await res.json());
    if (parsed.success) return parsed.data.outcome;
    return res.status === 429 ? 'rate_limited' : 'unavailable';
  } catch {
    return 'unavailable';
  } finally {
    clearTimeout(timer);
  }
}
