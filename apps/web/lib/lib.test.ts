import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { useUiStore } from '../stores/ui-store';
import { API_TIMEOUT_MS, ApiError, ApiTimeoutError, apiFetch } from './api';
import { getQueryClient } from './query-client';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Un serveur qui ne répond jamais : `fetch` ne finit que si on l'annule. */
function hangingFetch(): ReturnType<typeof vi.fn> {
  const mock = vi.fn(
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        // Comme le vrai `fetch` : un signal déjà annulé refuse tout de suite.
        if (init.signal?.aborted === true) reject(new DOMException('annulé', 'AbortError'));
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('annulé', 'AbortError'));
        });
      }),
  );
  vi.stubGlobal('fetch', mock);
  return mock;
}

describe('apiFetch (API_SPEC §3)', () => {
  it('valide la réponse avec le schéma', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ id: 'a' })));
    await expect(apiFetch('/me', z.object({ id: z.string() }))).resolves.toEqual({ id: 'a' });
  });

  it('refuse une réponse qui ne respecte pas le schéma', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ id: 1 })));
    await expect(apiFetch('/me', z.object({ id: z.string() }))).rejects.toThrow();
  });

  it('transforme un Problem Details en ApiError avec son code', async () => {
    const problem = {
      type: 'x',
      title: 'Forbidden',
      status: 403,
      code: 'forbidden',
      request_id: 'r',
    };
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json(problem, { status: 403 })));
    const error = await apiFetch('/me', z.unknown()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 403, code: 'forbidden' });
  });

  it('une panne sans corps JSON donne un code inconnu, et un 204 passe par le schéma', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('oups', { status: 502 })));
    await expect(apiFetch('/me', z.unknown())).rejects.toMatchObject({
      status: 502,
      code: 'unknown',
    });
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 204 })));
    await expect(
      apiFetch('/x', z.undefined(), { method: 'PUT', body: { a: 1 } }),
    ).resolves.toBeUndefined();
  });

  it('envoie le corps en JSON', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({})));
    vi.stubGlobal('fetch', fetchMock);
    await apiFetch('/me', z.object({}), { method: 'PATCH', body: { theme: 'dark' } });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/me',
      expect.objectContaining({ method: 'PATCH', body: '{"theme":"dark"}' }),
    );
  });
});

describe('TanStack Query (LLD §7.2)', () => {
  it('ne réessaie pas une erreur 4xx, réessaie une panne réseau deux fois au plus', () => {
    const retry = getQueryClient().getDefaultOptions().queries?.retry;
    if (typeof retry !== 'function') throw new Error('retry attendu');
    expect(retry(0, new ApiError(404, null))).toBe(false);
    expect(retry(0, new Error('réseau'))).toBe(true);
    expect(retry(2, new Error('réseau'))).toBe(false);
  });
});

describe('ui-store (LLD §7.4)', () => {
  it('garde la plage des statistiques et l’état de la barre latérale', () => {
    useUiStore.getState().setStatsChartRange('30d');
    useUiStore.getState().toggleSidebar();
    expect(useUiStore.getState()).toMatchObject({ statsChartRange: '30d', sidebarCollapsed: true });
  });
});

describe("apiFetch : délai d'attente (serveur qui ne répond jamais)", () => {
  it("une lecture sans réponse s'arrête après le délai : ApiTimeoutError, pas une écriture", async () => {
    vi.useFakeTimers();
    hangingFetch();
    const pending = apiFetch('/me', z.unknown()).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS + 1);
    const error = await pending;
    expect(error).toBeInstanceOf(ApiTimeoutError);
    expect(error).toMatchObject({ write: false });
  });

  it("une écriture sans réponse s'arrête aussi, marquée « résultat incertain », sans nouvel envoi", async () => {
    vi.useFakeTimers();
    const mock = hangingFetch();
    const pending = apiFetch('/workspaces/w/campaigns/c/resume', z.unknown(), {
      method: 'POST',
    }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS + 1);
    expect(await pending).toMatchObject({ write: true });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('avant le délai, la demande reste en cours', async () => {
    vi.useFakeTimers();
    const mock = hangingFetch();
    let settled = false;
    void apiFetch('/me', z.unknown())
      .catch(() => undefined)
      .finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS - 1000);
    expect(settled).toBe(false);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("une annulation voulue (TanStack Query) reste une annulation, jamais un message d'erreur", async () => {
    vi.useFakeTimers();
    hangingFetch();
    const controller = new AbortController();
    const pending = apiFetch('/me', z.unknown(), { signal: controller.signal }).catch(
      (e: unknown) => e,
    );
    controller.abort();
    const error = await pending;
    expect(error).not.toBeInstanceOf(ApiTimeoutError);
    expect(error).toMatchObject({ name: 'AbortError' });
  });

  it('une réponse arrivée à temps ne laisse aucun minuteur derrière elle', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ id: 'a' })));
    await apiFetch('/me', z.object({ id: z.string() }));
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('apiFetch : navigateurs sans AbortSignal.any (Chrome < 116, Safari < 17.4)', () => {
  function withoutSignalAny(): void {
    vi.stubGlobal(
      'AbortSignal',
      Object.assign(() => undefined, { any: undefined }),
    );
  }

  it('une lecture avec le signal de TanStack Query marche', async () => {
    withoutSignalAny();
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ id: 'a' })));
    const controller = new AbortController();
    await expect(
      apiFetch('/me', z.object({ id: z.string() }), { signal: controller.signal }),
    ).resolves.toEqual({ id: 'a' });
  });

  it("l'annulation voulue reste une annulation, y compris signal déjà annulé", async () => {
    withoutSignalAny();
    hangingFetch();
    const controller = new AbortController();
    const pending = apiFetch('/me', z.unknown(), { signal: controller.signal }).catch(
      (e: unknown) => e,
    );
    controller.abort();
    expect(await pending).toMatchObject({ name: 'AbortError' });
    const done = new AbortController();
    done.abort();
    const again = await apiFetch('/me', z.unknown(), { signal: done.signal }).catch(
      (e: unknown) => e,
    );
    expect(again).not.toBeInstanceOf(ApiTimeoutError);
    expect(again).toMatchObject({ name: 'AbortError' });
  });

  it('le délai reste un ApiTimeoutError et le signal de l’appelant ne garde aucun écouteur', async () => {
    withoutSignalAny();
    vi.useFakeTimers();
    hangingFetch();
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const pending = apiFetch('/me', z.unknown(), { signal: controller.signal }).catch(
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS + 1);
    expect(await pending).toBeInstanceOf(ApiTimeoutError);
    expect(remove).toHaveBeenCalledTimes(add.mock.calls.length);
  });
});
