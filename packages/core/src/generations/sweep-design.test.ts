// S22 : une génération désignée dont `media.design` n'a jamais été mise en file est reprise par `media.sweep`, avec la MÊME clé
// d'idempotence (`media.design:<jobId>`) : une tâche déjà lancée n'est jamais relancée, ni l'IA ni fal ne sont payés deux fois.
import { describe, expect, it } from 'vitest';
import { create } from './generation-flow.test-helper';
import { REQUEST, setup } from './memory-generation.test-helper';
import { createGeneration } from './create-generation';
import { enqueueDesign } from './tasks';
import { sweepStuck } from './sweep-stuck';

describe('S22 sweepStuck et media.design', () => {
  it('S22 jamais mise en file : la reprise rend le design à lancer, une fois par génération, et plus dans submit', async () => {
    const s = setup();
    const created = await createGeneration(s.member(), s.deps, { ...REQUEST, count: 3 }, 'k-sweep');
    s.clock.advance({ minutes: 3 });
    const report = await sweepStuck(s.service, s.deps);
    expect(report.design).toEqual([
      { jobId: created.generationId, workspaceId: created.attempts[0]?.workspaceId },
    ]);
    expect(report.submit).toEqual([]);
    expect(s.fal.received()).toHaveLength(0);
  });

  it('S22 design écrit : l’envoi reprend normalement, aucun design à relancer', async () => {
    const s = setup();
    const created = await create(s, { count: 2 }, 'k-written');
    s.clock.advance({ minutes: 3 });
    const report = await sweepStuck(s.service, s.deps);
    expect(report.design).toEqual([]);
    expect(report.submit).toHaveLength(2);
    expect(created.designed).toBe(true);
  });

  it('S22 la reprise utilise la clé media.design:<jobId> : une tâche déjà lancée n’est pas relancée', async () => {
    const calls: { task: string; key: string }[] = [];
    await enqueueDesign(
      { enqueue: (task, _payload, key) => Promise.resolve(void calls.push({ task, key })) },
      { jobId: 'j1', workspaceId: 'w1' },
    );
    expect(calls).toEqual([{ task: 'media.design', key: 'media.design:j1' }]);
  });
});
