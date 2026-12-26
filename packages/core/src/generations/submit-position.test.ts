// TR-PRF-07 : la position donnée par le fournisseur à l'envoi est écrite ; son échec ne touche jamais un envoi payant.
import type { MediaProviderClient } from '@pubeka/media';
import { describe, expect, it, vi } from 'vitest';
import { create } from './generation-flow.test-helper';
import { setup } from './memory-generation.test-helper';
import { submitAttempt } from './submit-attempt';

/** Le fournisseur annonce `queuePosition` dans sa réponse d'envoi. */
function announcing(s: ReturnType<typeof setup>, queuePosition?: number): MediaProviderClient {
  return {
    submit: async (a) => {
      const out = await s.fal.submit(a);
      return out.kind === 'accepted' && queuePosition !== undefined
        ? { ...out, queuePosition }
        : out;
    },
    getStatus: (r) => s.fal.getStatus(r),
    cancel: (r) => s.fal.cancel(r),
  };
}

describe('position à l’envoi (TR-PRF-07)', () => {
  it('TR-PRF-07 la position de la réponse d’envoi est écrite tout de suite', async () => {
    const s = setup({ startDelayS: 10_000 });
    const out = await create(s, { count: 1 });
    const deps = { ...s.deps, clients: { fal: announcing(s, 3) } };
    const res = await submitAttempt(s.service, deps, out.attempts[0]!);
    expect(res.kind).toBe('sent');
    expect(s.db.jobs.get(out.generationId)?.queuePosition).toBe(3);
  });

  it('TR-PRF-07 plusieurs visuels : on garde la plus petite place, jamais une plus grande', async () => {
    const s = setup({ startDelayS: 10_000 });
    const out = await create(s, { count: 2 });
    const first = { ...s.deps, clients: { fal: announcing(s, 2) } };
    const later = { ...s.deps, clients: { fal: announcing(s, 5) } };
    await submitAttempt(s.service, first, out.attempts[0]!);
    await submitAttempt(s.service, later, out.attempts[1]!);
    expect(s.db.jobs.get(out.generationId)?.queuePosition).toBe(2);
  });

  it('TR-PRF-07 sans position annoncée : rien n’est écrit', async () => {
    const s = setup({ startDelayS: 10_000 });
    const out = await create(s, { count: 1 });
    const write = vi.spyOn(s.db, 'setQueuePosition');
    const deps = { ...s.deps, clients: { fal: announcing(s) } };
    expect((await submitAttempt(s.service, deps, out.attempts[0]!)).kind).toBe('sent');
    expect(write).not.toHaveBeenCalled();
  });

  it('TR-MED-10 TR-PRF-07 l’écriture échoue : l’envoi reste « envoyé », une seule fois, sans renvoi', async () => {
    const s = setup({ startDelayS: 10_000 });
    const out = await create(s, { count: 1 });
    vi.spyOn(s.db, 'setQueuePosition').mockRejectedValue(new Error('base indisponible'));
    const client = announcing(s, 3);
    const submit = vi.spyOn(client, 'submit');
    const deps = { ...s.deps, clients: { fal: client } };
    const res = await submitAttempt(s.service, deps, out.attempts[0]!);
    expect(res.kind).toBe('sent');
    expect(s.fal.received()).toHaveLength(1);
    expect(submit).toHaveBeenCalledTimes(1);
    // Rejouée : la tentative est déjà prise, rien ne repart.
    expect((await submitAttempt(s.service, deps, out.attempts[0]!)).kind).toBe('skipped');
    expect(s.fal.received()).toHaveLength(1);
  });
});
