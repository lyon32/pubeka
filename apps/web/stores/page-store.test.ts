// @vitest-environment happy-dom
// Menu « Page » : la mémoire de l'appareil ne doit JAMAIS bloquer l'écran (APPFLOW §2.1). Stockage refusé (navigation privée), lecture qui
// lève, JSON abîmé, écriture qui lève : l'hydratation se termine quand même, avec « rien de retenu ».
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

async function freshStore() {
  vi.resetModules();
  return (await import('./page-store')).usePageStore;
}

function stubStorage(storage: Partial<Storage> | 'throws-on-access'): void {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    get: () => {
      if (storage === 'throws-on-access') throw new DOMException('denied', 'SecurityError');
      return storage;
    },
  });
}

const original = Object.getOwnPropertyDescriptor(window, 'localStorage');
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  if (original !== undefined) Object.defineProperty(window, 'localStorage', original);
  vi.restoreAllMocks();
});

describe('mémoire de la Page choisie', () => {
  it('relit le choix gardé', async () => {
    stubStorage({
      getItem: () => JSON.stringify({ state: { choices: { 'u:w': 'p2' } }, version: 0 }),
      setItem: vi.fn(),
    });
    const store = await freshStore();
    await store.persist.rehydrate();
    expect(store.persist.hasHydrated()).toBe(true);
    expect(store.getState().choices).toEqual({ 'u:w': 'p2' });
  });

  it.each([
    ['accès à localStorage refusé', 'throws-on-access' as const],
    [
      'getItem qui lève',
      {
        getItem: () => {
          throw new Error('boom');
        },
      },
    ],
    ['JSON invalide', { getItem: () => '{pas du json' }],
    ['forme inattendue', { getItem: () => JSON.stringify({ state: { choices: [1, 2] } }) }],
  ])('%s : l’hydratation se termine, rien n’est retenu', async (_name, storage) => {
    stubStorage(storage);
    const store = await freshStore();
    await store.persist.rehydrate();
    expect(store.persist.hasHydrated()).toBe(true);
    expect(store.getState().choices).toEqual({});
  });

  it.each([
    [
      'setItem qui lève',
      {
        getItem: () => null,
        setItem: () => {
          throw new Error('quota');
        },
      },
    ],
    ['accès refusé', 'throws-on-access' as const],
  ])('%s : choisir une Page ne lève pas et garde le choix en mémoire', async (_name, storage) => {
    stubStorage(storage);
    const store = await freshStore();
    await store.persist.rehydrate();
    expect(() => {
      store.getState().choose('u:w', 'p3');
    }).not.toThrow();
    expect(store.getState().choices['u:w']).toBe('p3');
  });
});
