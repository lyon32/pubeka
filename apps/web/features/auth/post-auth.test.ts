// Une action de connexion sans réponse du serveur ne laisse jamais le formulaire en attente : après le délai, l'issue est « unavailable ».
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_TIMEOUT_MS } from '../../lib/api';
import { postAuth } from './post-auth';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('postAuth : serveur qui ne répond jamais', () => {
  it('après le délai, l’issue est « unavailable » (jamais une attente sans fin)', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('annulé', 'AbortError'));
            });
          }),
      ),
    );
    const pending = postAuth('/api/auth/sign-in', { email: 'a@b.c' });
    await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS + 1);
    await expect(pending).resolves.toBe('unavailable');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('une réponse à temps ne laisse aucun minuteur', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ outcome: 'ok' })));
    await expect(postAuth('/api/auth/sign-in', {})).resolves.toBe('ok');
    expect(vi.getTimerCount()).toBe(0);
  });
});
