// TR-PRF-07 : la position dans la file se lit pendant l'attente, sans attendre la reprise de 2 minutes. LECTURE seule chez le
// fournisseur, une fois toutes les 10 s par génération, jamais bloquante.
import type { MediaProviderClient, StatusOutcome } from '@pubeka/media';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attemptOf, create, deliver, submitAll } from './generation-flow.test-helper';
import { getGeneration } from './get-generation';
import { OTHER_WS, setup } from './memory-generation.test-helper';
import { QUEUE_READ_DEADLINE_MS, QUEUE_READ_EVERY_S, resetQueueReads } from './refresh-queue';
import { smallestPosition } from './queue-position';

beforeEach(resetQueueReads);
afterEach(() => {
  vi.useRealTimers();
});

const queued = (position: number | null): StatusOutcome => ({
  kind: 'status',
  status: { state: 'queued', position },
});

async function sent(count = 1, over: Record<string, unknown> = {}) {
  const s = setup({ startDelayS: 10_000 });
  const out = await create(s, { count, ...over });
  await submitAll(s, out);
  const attempts = await Promise.all(out.attempts.map((r) => attemptOf(s, r)));
  return { s, out, attempts };
}

describe('smallestPosition (règle partagée avec la reprise)', () => {
  it('TR-PRF-07 garde la plus petite place connue, ignore les inconnues', () => {
    expect(smallestPosition([5, 3, null, 4])).toBe(3);
    expect(smallestPosition([0, 2])).toBe(0);
    expect(smallestPosition([null, null])).toBeNull();
    expect(smallestPosition([])).toBeNull();
  });
});

describe('position lue pendant l’attente (TR-PRF-07)', () => {
  it('TR-PRF-07 la page montre la position dès la première lecture, sans reprise', async () => {
    const { s, out, attempts } = await sent();
    s.fal.setPosition(attempts[0]?.requestId ?? '', 4);
    const view = await getGeneration(s.member(), s.deps, out.generationId);
    expect(view).toMatchObject({ status: 'queued', queue_position: 4, eta_seconds: 40 });
    expect(s.db.jobs.get(out.generationId)?.queuePosition).toBe(4);
  });

  it('TR-PRF-07 plusieurs visuels : la plus petite position, comme la reprise', async () => {
    const { s, out, attempts } = await sent(3);
    s.fal.setPosition(attempts[0]?.requestId ?? '', 6);
    s.fal.setPosition(attempts[1]?.requestId ?? '', 2);
    s.fal.setPosition(attempts[2]?.requestId ?? '', 9);
    const view = await getGeneration(s.member(), s.deps, out.generationId);
    expect(view.queue_position).toBe(2);
  });

  it('TR-PRF-07 au plus une lecture toutes les 10 s par génération, puis la position avance', async () => {
    const { s, out, attempts } = await sent();
    const id = attempts[0]?.requestId ?? '';
    const read = vi.spyOn(s.fal, 'getStatus');
    s.fal.setPosition(id, 3);
    expect((await getGeneration(s.member(), s.deps, out.generationId)).queue_position).toBe(3);
    s.fal.setPosition(id, 2);
    s.clock.advance({ seconds: QUEUE_READ_EVERY_S - 1 });
    for (let i = 0; i < 5; i += 1) await getGeneration(s.member(), s.deps, out.generationId);
    expect(read).toHaveBeenCalledTimes(1);
    s.clock.advance({ seconds: 1 });
    expect((await getGeneration(s.member(), s.deps, out.generationId)).queue_position).toBe(2);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('TR-PRF-07 le fournisseur commence : la génération passe à « en cours », sans position', async () => {
    const { s, out, attempts } = await sent();
    s.fal.start(attempts[0]?.requestId ?? '');
    const view = await getGeneration(s.member(), s.deps, out.generationId);
    expect(view).toMatchObject({ status: 'running', queue_position: null });
  });

  it('TR-PRF-07 un résultat terminé n’est pas livré ici : le webhook et le ménage restent le seul chemin', async () => {
    const { s, out, attempts } = await sent();
    s.fal.succeed(attempts[0]?.requestId ?? '');
    const view = await getGeneration(s.member(), s.deps, out.generationId);
    expect(view.status).toBe('queued');
    expect((await attemptOf(s, out.attempts[0]!)).state).toBe('sent');
    expect(view.visuals).toHaveLength(0);
  });

  it('TR-PRF-07 le fournisseur sans position (Higgsfield) : null, l’écran garde « en file » et le temps', async () => {
    const { s, out } = await sent(1, { model_id: 'higgsfield:backup' });
    const higgsfield: MediaProviderClient = {
      submit: s.higgsfield.submit.bind(s.higgsfield),
      cancel: s.higgsfield.cancel.bind(s.higgsfield),
      getStatus: () => Promise.resolve(queued(null)),
    };
    const set = vi.spyOn(s.db, 'setQueuePosition');
    const deps = { ...s.deps, clients: { ...s.deps.clients, higgsfield } };
    const view = await getGeneration(s.member(), deps, out.generationId);
    expect(view).toMatchObject({ status: 'queued', queue_position: null, eta_seconds: 40 });
    expect(set).not.toHaveBeenCalled();
  });
});

describe('la lecture ne gêne jamais la page (TR-PRF-07)', () => {
  it('TR-PRF-07 fournisseur en panne : la page répond, sans position', async () => {
    const { s, out } = await sent();
    s.fal.setDown(true);
    const view = await getGeneration(s.member(), s.deps, out.generationId);
    expect(view).toMatchObject({ status: 'queued', queue_position: null });
  });

  it('TR-PRF-07 le client lève une erreur : la page répond quand même', async () => {
    const { s, out } = await sent();
    vi.spyOn(s.fal, 'getStatus').mockRejectedValue(new Error('boom'));
    const view = await getGeneration(s.member(), s.deps, out.generationId);
    expect(view.status).toBe('queued');
  });

  it('TR-PRF-07 l’écriture de la position échoue : la page répond quand même', async () => {
    const { s, out, attempts } = await sent();
    s.fal.setPosition(attempts[0]?.requestId ?? '', 4);
    vi.spyOn(s.db, 'setQueuePosition').mockRejectedValue(new Error('base indisponible'));
    const view = await getGeneration(s.member(), s.deps, out.generationId);
    expect(view.status).toBe('queued');
  });

  it('TR-PRF-07 fournisseur muet : la page répond au bout de la limite courte, sans position', async () => {
    vi.useFakeTimers();
    const { s, out } = await sent();
    vi.spyOn(s.fal, 'getStatus').mockReturnValue(new Promise(() => undefined));
    let view: Awaited<ReturnType<typeof getGeneration>> | null = null;
    const pending = getGeneration(s.member(), s.deps, out.generationId).then((v) => {
      view = v;
    });
    await vi.advanceTimersByTimeAsync(QUEUE_READ_DEADLINE_MS - 1);
    expect(view).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(view).toMatchObject({ status: 'queued', queue_position: null });
    expect(QUEUE_READ_DEADLINE_MS).toBeLessThanOrEqual(2000);
  });

  it('TR-PRF-07 génération déjà en cours ou terminée : aucune lecture chez le fournisseur', async () => {
    const { s, out, attempts } = await sent();
    s.fal.start(attempts[0]?.requestId ?? '');
    await getGeneration(s.member(), s.deps, out.generationId);
    resetQueueReads();
    const read = vi.spyOn(s.fal, 'getStatus');
    await getGeneration(s.member(), s.deps, out.generationId);
    await deliver(s, out.attempts[0]!);
    await getGeneration(s.member(), s.deps, out.generationId);
    expect(read).not.toHaveBeenCalled();
  });

  it('TR-PRF-07 tentative non envoyée ou sans identifiant : aucune lecture', async () => {
    const s = setup({ startDelayS: 10_000 });
    const out = await create(s, { count: 2 });
    const read = vi.spyOn(s.fal, 'getStatus');
    await getGeneration(s.member(), s.deps, out.generationId);
    expect(read).not.toHaveBeenCalled();
  });

  it('TR-PRF-07 EC-SEC autre espace : not_found et aucune lecture externe', async () => {
    const { s, out } = await sent();
    const read = vi.spyOn(s.fal, 'getStatus');
    const stranger = {
      ...s.member(),
      workspace: { id: OTHER_WS, role: 'owner' as const, access: 'active' as const },
    };
    await expect(getGeneration(stranger, s.deps, out.generationId)).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(read).not.toHaveBeenCalled();
  });
});
