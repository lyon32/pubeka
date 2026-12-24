// Aides de test : un `fetch` simulé qui garde les requêtes reçues. Jamais de réseau réel.
export interface Seen {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
  redirect: 'follow' | 'manual' | 'error' | undefined;
}

export type Reply = Response | Error;

export function scriptedFetch(...replies: Reply[]): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const queue = [...replies];
  const fn: typeof fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    seen.push({
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : null,
      redirect: init?.redirect,
    });
    const next = queue.shift();
    if (next === undefined) return Promise.reject(new Error('réponse simulée manquante'));
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(next);
  };
  return { fetch: fn, seen };
}

export function timeoutError(): Error {
  return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
}
