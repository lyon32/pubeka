import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubmitArgs } from '../providers/types';
import { createFalClient } from '../providers/fal';
import { fakeFalFetch } from './fake-http';
import { FakeMediaProvider } from './fake-media-provider';
import { devScenario, SCENARIO_ENDPOINTS } from './scenarios';

function args(endpoint: string, slot: number, attemptId = `attempt-${endpoint}-${String(slot)}`) {
  const out: SubmitArgs = {
    endpoint,
    input: {},
    attemptId,
    slot,
    webhookUrl: `https://app.localhost:5173/api/v1/webhooks/fal?attempt=${attemptId}`,
  };
  return out;
}

describe('S23 scénarios du faux fournisseur : table pure (par identifiant de modèle de test)', () => {
  it('S23 scénario : « réussite échelonnée » rend chaque visuel à un moment différent (2 s, 4 s, 6 s)', () => {
    const at = [0, 1, 2].map((slot) => devScenario(SCENARIO_ENDPOINTS.staggered, slot));
    expect(at).toEqual([
      { afterS: 2, outcome: 'succeeded' },
      { afterS: 4, outcome: 'succeeded' },
      { afterS: 6, outcome: 'succeeded' },
    ]);
  });

  it('S23 scénario : « un sur trois échoue » fait échouer le visuel 3, 6… et réussit les autres', () => {
    const outcomes = [0, 1, 2, 3, 4, 5].map((slot) =>
      devScenario(SCENARIO_ENDPOINTS.oneInThreeFails, slot),
    );
    expect(outcomes.map((o) => (o === 'never' ? o : o?.outcome))).toEqual([
      'succeeded',
      'succeeded',
      'failed',
      'succeeded',
      'succeeded',
      'failed',
    ]);
  });

  it('S23 scénario : « tout refusé » refuse chaque visuel (nsfw)', () => {
    for (const slot of [0, 1, 2]) {
      expect(devScenario(SCENARIO_ENDPOINTS.allRefused, slot)).toEqual({
        afterS: 2,
        outcome: 'nsfw',
      });
    }
  });

  it('S23 scénario : « un refusé sur trois » refuse le visuel 3 et réussit les autres', () => {
    const outcomes = [0, 1, 2].map((slot) => {
      const plan = devScenario(SCENARIO_ENDPOINTS.oneInThreeRefused, slot);
      return plan === 'never' ? plan : plan?.outcome;
    });
    expect(outcomes).toEqual(['succeeded', 'succeeded', 'nsfw']);
  });

  it('S23 scénario : « reste en file » ne se termine jamais', () => {
    expect(devScenario(SCENARIO_ENDPOINTS.staysQueued, 0)).toBe('never');
  });

  it('TR-PRF-07 scénario : « position dans la file » donne 12 places, puis un départ, puis la livraison', () => {
    expect(devScenario(SCENARIO_ENDPOINTS.queuePosition, 0)).toEqual({
      afterS: 26,
      outcome: 'succeeded',
      queue: { from: 12, stepS: 2 },
    });
    expect(devScenario(SCENARIO_ENDPOINTS.queuePosition, 1)).toMatchObject({ afterS: 28 });
  });

  it('S23 scénario : un autre modèle n a aucun scénario (comportement habituel)', () => {
    expect(devScenario('fal-ai/un-vrai-modele', 0)).toBeUndefined();
  });
});

describe('S23 faux fournisseur : scénario appliqué à la lecture du statut', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-25T09:00:00Z') }));
  afterEach(() => vi.useRealTimers());

  async function statusOf(fake: FakeMediaProvider, endpoint: string, slot: number) {
    const out = await fake.submit(args(endpoint, slot));
    if (out.kind !== 'accepted') throw new Error('envoi refusé');
    return {
      id: out.requestId,
      read: () => fake.getStatus({ requestId: out.requestId, endpoint }),
    };
  }

  it('S23 faux : avec le plan, le visuel 2 réussit à 4 s et pas avant ; le visuel 3 échoue à 2 s', async () => {
    const fake = new FakeMediaProvider({ plan: devScenario });
    const second = await statusOf(fake, SCENARIO_ENDPOINTS.oneInThreeFails, 1);
    const third = await statusOf(fake, SCENARIO_ENDPOINTS.oneInThreeFails, 2);
    vi.advanceTimersByTime(2000);
    expect(await second.read()).toMatchObject({ status: { state: 'queued' } });
    expect(await third.read()).toMatchObject({
      status: { state: 'finished', result: { kind: 'failed' } },
    });
    vi.advanceTimersByTime(2000);
    expect(await second.read()).toMatchObject({
      status: { state: 'finished', result: { kind: 'succeeded' } },
    });
  });

  it('TR-PRF-07 faux : la position décroît 12, 11, … 1, puis en cours, puis livré', async () => {
    const fake = new FakeMediaProvider({ plan: devScenario });
    const one = await statusOf(fake, SCENARIO_ENDPOINTS.queuePosition, 0);
    const seen: unknown[] = [];
    for (const waitMs of [0, ...Array.from({ length: 13 }, () => 2000)]) {
      vi.advanceTimersByTime(waitMs);
      const out = await one.read();
      seen.push(
        out.kind === 'status' && out.status.state === 'queued'
          ? out.status.position
          : out.kind === 'status'
            ? out.status.state
            : out.kind,
      );
    }
    expect(seen).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 'running', 'finished']);
  });

  it('TR-PRF-07 faux : lu toutes les 10 s (cadence du serveur), on voit au moins deux positions différentes', async () => {
    const fake = new FakeMediaProvider({ plan: devScenario });
    const one = await statusOf(fake, SCENARIO_ENDPOINTS.queuePosition, 0);
    const positions = new Set<number>();
    for (let read = 0; read < 3; read += 1) {
      const out = await one.read();
      if (
        out.kind === 'status' &&
        out.status.state === 'queued' &&
        out.status.position !== null &&
        out.status.position !== undefined
      ) {
        positions.add(out.status.position);
      }
      vi.advanceTimersByTime(10_000);
    }
    expect(positions.size).toBeGreaterThanOrEqual(2);
  });

  it('TR-PRF-07 faux fal (HTTP) : la réponse d envoi porte la position, lue par le vrai client', async () => {
    const fake = new FakeMediaProvider({ plan: devScenario });
    const client = createFalClient({ apiKey: 'faux', fetch: fakeFalFetch(fake) });
    const out = await client.submit(args(SCENARIO_ENDPOINTS.queuePosition, 0));
    expect(out).toMatchObject({ kind: 'accepted', queuePosition: 12 });
  });

  it('S23 faux : « reste en file » reste en file même longtemps après', async () => {
    const fake = new FakeMediaProvider({ plan: devScenario });
    const one = await statusOf(fake, SCENARIO_ENDPOINTS.staysQueued, 0);
    vi.advanceTimersByTime(3_600_000);
    expect(await one.read()).toMatchObject({ status: { state: 'queued' } });
  });

  it('S23 faux : sans l option plan, un modèle de scénario reste en file (comportement inchangé)', async () => {
    const fake = new FakeMediaProvider();
    const one = await statusOf(fake, SCENARIO_ENDPOINTS.staggered, 0);
    vi.advanceTimersByTime(3_600_000);
    expect(await one.read()).toMatchObject({ status: { state: 'queued' } });
  });

  it('S23 faux : une requête annulée à la main n est pas terminée par le plan', async () => {
    const fake = new FakeMediaProvider({ plan: devScenario });
    const one = await statusOf(fake, SCENARIO_ENDPOINTS.staggered, 0);
    expect(
      await fake.cancel({ requestId: one.id, endpoint: SCENARIO_ENDPOINTS.staggered }),
    ).toEqual({ kind: 'canceled' });
    vi.advanceTimersByTime(60_000);
    expect(await one.read()).toMatchObject({ status: { state: 'canceled' } });
  });
});

describe('S23 faux fournisseur : livraison du webhook signé au bout du délai', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-25T09:00:00Z') }));
  afterEach(() => vi.useRealTimers());

  it('S23 faux : le webhook signé part vers l adresse de livraison au bon moment, une seule fois', async () => {
    const calls: { url: string; body: string; signed: boolean }[] = [];
    const fake = new FakeMediaProvider({
      plan: devScenario,
      deliver: {
        url: (webhookUrl) => webhookUrl.replace('app.localhost', '127.0.0.1'),
        fetch: (url, init) => {
          const headers = new Headers(init?.headers);
          calls.push({
            url: typeof url === 'string' ? url : '',
            body: typeof init?.body === 'string' ? init.body : '',
            signed: headers.has('x-fal-webhook-signature'),
          });
          return Promise.resolve(new Response('{}'));
        },
      },
    });
    await fake.submit(args(SCENARIO_ENDPOINTS.staggered, 1, 'a1'));
    await vi.advanceTimersByTimeAsync(3_900);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: 'https://127.0.0.1:5173/api/v1/webhooks/fal?attempt=a1',
      signed: true,
    });
    expect(JSON.parse(calls[0]?.body ?? '{}')).toMatchObject({ status: 'OK' });
  });

  it('S23 faux : « reste en file » ne livre jamais de webhook', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}')));
    const fake = new FakeMediaProvider({
      plan: devScenario,
      deliver: { url: (u) => u, fetch: fetchMock },
    });
    await fake.submit(args(SCENARIO_ENDPOINTS.staysQueued, 0));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('S23 faux : sans l option deliver, aucun webhook ni minuterie (tests existants)', async () => {
    const fake = new FakeMediaProvider({ plan: devScenario });
    await fake.submit(args(SCENARIO_ENDPOINTS.staggered, 0));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S23 faux : un échec de livraison ne casse rien (le ménage ou la lecture rattrape)', async () => {
    const fake = new FakeMediaProvider({
      plan: devScenario,
      deliver: { url: (u) => u, fetch: () => Promise.reject(new Error('réseau')) },
    });
    await fake.submit(args(SCENARIO_ENDPOINTS.allRefused, 0));
    await expect(vi.advanceTimersByTimeAsync(10_000)).resolves.not.toThrow();
  });
});
