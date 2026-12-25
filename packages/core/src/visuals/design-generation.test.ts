import { DESIGNER_LAYOUT_IDS, type AiCompletionRequest } from '@pubeka/agents';
import { describe, expect, it } from 'vitest';
import { fakeCutoutPng, fakeScenePng } from '../generations/fake-images';
import {
  create as createSeeded,
  seedDesign,
  submitAll,
} from '../generations/generation-flow.test-helper';
import { createGeneration } from '../generations/create-generation';
import { acceptFallback } from '../generations/accept-fallback';
import { REQUEST, setup, standardModel, WS } from '../generations/memory-generation.test-helper';
import { launchGeneration, MEDIA_DESIGN_TASK, MEDIA_SUBMIT_TASK } from '../generations/tasks';
import { submitAttempt } from '../generations/submit-attempt';
import { designGeneration } from './design-generation';
import { fakeDesignDeps } from './fake-design-deps';
import { fakeDesignerOutput } from './fake-designer';
import { readJobDesign } from './job-design';

const COPY = {
  headline: 'Tes baskets livrées en 24 h',
  price: '25 000 F',
  cta_label: 'Écris-nous',
};
const PHOTO = `${WS}/photos/produit.png`;

/** Génération créée par la vraie route de création (sans design : c'est `media.design` qui l'écrit). */
async function start(over: Record<string, unknown> = {}, key = 'k1') {
  const s = setup();
  s.db.models.set(
    'fal:cutout',
    standardModel({
      id: 'fal:cutout',
      providerCode: 'fal',
      capabilities: ['cutout'],
      endpoint: 'owner-test/rmbg',
      level: {
        unit: 'image',
        costUsd: 0.02,
        credits: 0,
        creditsByDuration: null,
        durationsAllowed: null,
        providerParams: { imageField: 'image_url' },
        estSeconds: 5,
      },
    }),
  );
  s.storage.sources.set(PHOTO, fakeScenePng());
  const created = await createGeneration(
    s.member(),
    s.deps,
    { ...REQUEST, copy: COPY, ...over },
    key,
  );
  const ref = { jobId: created.generationId, workspaceId: WS };
  const design = fakeDesignDeps(s.deps);
  return { s, created, ref, design };
}

/** Le détourage répond dès la première attente. */
function finishCutouts(
  s: Awaited<ReturnType<typeof start>>['s'],
  design: { deps: { sleep?: (ms: number) => Promise<void> } },
) {
  s.files.bytes = fakeCutoutPng();
  design.deps.sleep = () => {
    for (const r of s.fal.received()) {
      s.fal.succeed(r.requestId, [{ url: 'https://cdn.test/cut.png', contentType: 'image/png' }]);
    }
    return Promise.resolve();
  };
}

describe('S22 designGeneration', () => {
  it('S22 le Designer tourne une fois : media.design rejoué n’appelle ni l’IA ni fal', async () => {
    const { s, created, ref, design } = await start({ product_image_path: PHOTO });
    finishCutouts(s, design);
    const first = await designGeneration(s.service, design.deps, ref);
    expect(first).toEqual({ kind: 'designed', queued: 3 });
    expect(design.gateway.calls).toHaveLength(1);
    expect(s.fal.received()).toHaveLength(1);

    const again = await designGeneration(s.service, design.deps, ref);
    expect(again).toEqual({ kind: 'already', queued: 3 });
    expect(design.gateway.calls).toHaveLength(1);
    expect(s.fal.received()).toHaveLength(1);
    expect(design.runs).toHaveLength(1);

    const stored = readJobDesign(s.db.designs.get(created.generationId));
    expect(stored?.visuals).toHaveLength(3);
    expect(stored?.cutout_path).toMatch(new RegExp(`^${WS}/cutouts/[0-9a-f]{64}\\.png$`));
    expect(DESIGNER_LAYOUT_IDS).toContain(stored?.visuals[0]?.layout_id);
  });

  it('S22 IA absente : génération échouée, crédits rendus, aucun envoi', async () => {
    const { s, created, ref } = await start();
    const noAi = fakeDesignDeps(s.deps, { dynamicFixtures: {} });
    const out = await designGeneration(s.service, noAi.deps, ref);
    expect(out).toEqual({ kind: 'failed', reason: 'designer' });
    expect(s.db.jobs.get(created.generationId)?.status).toBe('failed');
    expect(s.db.balance).toBe(1000);
    expect(s.fal.received()).toHaveLength(0);
    expect(noAi.enqueued).toEqual([]);
    expect(noAi.runs).toHaveLength(1);
  });

  it('S22 aucun media.submit ne part avant que le design existe', async () => {
    const { s, created, ref, design } = await start();
    const launched = await launchGeneration(design.deps.jobs, created, WS);
    expect(launched).toEqual({ queued: 1, failed: 0 });
    expect(design.enqueued.map((e) => e.taskId)).toEqual([MEDIA_DESIGN_TASK]);
    expect(design.enqueued[0]?.key).toBe(`media.design:${created.generationId}`);

    // Même un envoi rejoué à la main (reprise, bascule) est sauté tant que le design manque.
    for (const attempt of created.attempts) {
      expect(await submitAttempt(s.service, s.deps, attempt)).toEqual({ kind: 'skipped' });
    }
    expect(s.fal.received()).toHaveLength(0);

    await designGeneration(s.service, design.deps, ref);
    expect(design.enqueued.filter((e) => e.taskId === MEDIA_SUBMIT_TASK)).toHaveLength(3);
  });

  it('TR-MED-10 aucun envoi payant en double', async () => {
    const { s, created, ref, design } = await start();
    await designGeneration(s.service, design.deps, ref);
    await designGeneration(s.service, design.deps, ref);
    const keys = design.enqueued.filter((e) => e.taskId === MEDIA_SUBMIT_TASK).map((e) => e.key);
    expect(new Set(keys).size).toBe(3);
    await submitAll(s, created);
    await submitAll(s, created);
    expect(s.fal.received()).toHaveLength(3);
  });

  it('S22 tâche tuée après l’écriture du design : le rejeu n’appelle plus l’IA et ré-enfile les envois', async () => {
    const { s, created, ref, design } = await start();
    seedDesign(s, created.generationId);
    const out = await designGeneration(s.service, design.deps, ref);
    expect(out).toEqual({ kind: 'already', queued: 3 });
    expect(design.gateway.calls).toHaveLength(0);
  });

  it('S22 bascule acceptée : le design de la génération est réutilisé, sans nouvel appel de l’IA', async () => {
    const { s, created, ref, design } = await start();
    await designGeneration(s.service, design.deps, ref);
    s.db.jobs.get(created.generationId)!.fallbackOffered = true;
    const accepted = await acceptFallback(s.member(), s.deps, created.generationId);
    expect(accepted.attempts.length).toBeGreaterThan(0);
    for (const attempt of accepted.attempts) {
      expect((await submitAttempt(s.service, s.deps, attempt)).kind).toBe('sent');
    }
    expect(design.gateway.calls).toHaveLength(1);
    expect(s.higgsfield.received()[0]?.input.prompt).toMatch(/^Soft daylight/);
  });

  it('S22 annulation avant media.design : rien n’est appelé, crédits rendus', async () => {
    const { s, created, ref, design } = await start();
    await s.db.cancelGeneration(created.generationId, WS);
    expect(await designGeneration(s.service, design.deps, ref)).toEqual({ kind: 'skipped' });
    expect(design.gateway.calls).toHaveLength(0);
    expect(s.fal.received()).toHaveLength(0);
    expect(s.db.balance).toBe(1000);
  });

  it('S22 annulation pendant l’appel du Designer : le design n’est pas écrit, aucun envoi', async () => {
    const { s, created, ref, design } = await start();
    const inner = design.gateway;
    design.deps.gateway = {
      complete: async (request: AiCompletionRequest) => {
        await s.db.cancelGeneration(created.generationId, WS);
        return inner.complete(request);
      },
    };
    expect(await designGeneration(s.service, design.deps, ref)).toEqual({ kind: 'skipped' });
    expect(s.db.designs.has(created.generationId)).toBe(false);
    expect(design.enqueued).toEqual([]);
    expect(s.fal.received()).toHaveLength(0);
    expect(s.db.balance).toBe(1000);
  });

  it('S22 interrupteur coupé : aucune IA, aucun détourage, crédits rendus', async () => {
    const { s, created, ref, design } = await start({ product_image_path: PHOTO });
    s.gate.enabled = false;
    expect(await designGeneration(s.service, design.deps, ref)).toEqual({
      kind: 'failed',
      reason: 'disabled',
    });
    expect(design.gateway.calls).toHaveLength(0);
    expect(s.db.jobs.get(created.generationId)?.error).toBe('provider_unavailable');
    expect(s.db.balance).toBe(1000);
  });

  it('S22 photo illisible : refus avant toute dépense', async () => {
    const { s, ref, design } = await start({ product_image_path: PHOTO });
    s.storage.sources.set(PHOTO, new TextEncoder().encode('<svg onload=alert(1)>'));
    expect(await designGeneration(s.service, design.deps, ref)).toEqual({
      kind: 'failed',
      reason: 'photo',
    });
    expect(design.gateway.calls).toHaveLength(0);
    expect(s.fal.received()).toHaveLength(0);
  });

  it('S22 détourage en échec : génération échouée, crédits rendus, aucune scène envoyée', async () => {
    const { s, created, ref, design } = await start({ product_image_path: PHOTO });
    s.fal.script({ kind: 'ambiguous', reason: 'timeout', received: true });
    expect(await designGeneration(s.service, design.deps, ref)).toEqual({
      kind: 'failed',
      reason: 'cutout',
    });
    expect(s.db.jobs.get(created.generationId)?.status).toBe('failed');
    expect(s.db.balance).toBe(1000);
    expect(s.fal.received()).toHaveLength(1);
    expect(design.enqueued).toEqual([]);
  });

  it('S22 un texte du client que le Designer n’a pas placé : drapeau OMITTED_PRICE, sans échec', async () => {
    const { s, created, ref } = await start();
    const omit = fakeDesignDeps(s.deps, {
      dynamicFixtures: {
        designer: (request: AiCompletionRequest) => {
          const out = fakeDesignerOutput(request) as {
            visuals: { layers: { role: string }[] }[];
          };
          for (const v of out.visuals) v.layers = v.layers.filter((l) => l.role !== 'price');
          return out;
        },
      },
    });
    expect((await designGeneration(s.service, omit.deps, ref)).kind).toBe('designed');
    const stored = readJobDesign(s.db.designs.get(created.generationId));
    expect(stored?.visuals[0]?.flags).toEqual(['OMITTED_PRICE']);
  });

  it('S22 le design des générations de test est lisible (seedDesign)', async () => {
    const s = setup();
    const created = await createSeeded(s);
    expect(readJobDesign(s.db.designs.get(created.generationId))?.visuals).toHaveLength(3);
  });
});

describe('TR-MED-01 (S23 décision 4) designGeneration : « similaire »', () => {
  it('l’inspiration gardée dans la demande arrive au Designer, encadrée comme donnée, sans changer le reste de la sortie contrôlée', async () => {
    const { s, created, ref, design } = await start();
    const job = s.db.jobs.get(created.generationId);
    if (job === undefined) throw new Error('génération absente');
    job.request = {
      ...(job.request as Record<string, unknown>),
      inspiration: {
        concept: 'Basket sur béton',
        layout_id: 'minimal_frame',
        palette: ['#0F172A'],
      },
    };
    expect((await designGeneration(s.service, design.deps, ref)).kind).toBe('designed');
    const sent = JSON.stringify(design.gateway.calls[0]);
    expect(sent).toContain('inspiration');
    expect(sent).toContain('untrusted_source');
    expect(sent).toContain('minimal_frame');
    expect(sent).toContain('Basket sur béton');
    expect(readJobDesign(s.db.designs.get(created.generationId))?.prompt_version).toBe(
      'designer@3',
    );
  });

  it('une inspiration illisible dans la demande fait échouer la génération franchement (crédits rendus, rien d’envoyé)', async () => {
    const { s, created, ref, design } = await start();
    const job = s.db.jobs.get(created.generationId);
    if (job === undefined) throw new Error('génération absente');
    job.request = { ...(job.request as Record<string, unknown>), inspiration: { layout_id: 'x' } };
    expect(await designGeneration(s.service, design.deps, ref)).toEqual({
      kind: 'failed',
      reason: 'designer',
    });
    expect(design.gateway.calls).toHaveLength(0);
  });
});
