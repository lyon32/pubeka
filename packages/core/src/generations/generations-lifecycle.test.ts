import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import { acceptFallback } from './accept-fallback';
import { cancelGeneration } from './cancel-generation';
import { collectResult } from './collect-result';
import {
  create,
  deliver,
  deliverAndCollect,
  submitAll,
  attemptOf,
} from './generation-flow.test-helper';
import { getGeneration } from './get-generation';
import { OTHER_WS, setup, standardModel, WS } from './memory-generation.test-helper';
import { purgeExpiredVisuals } from './purge-expired-visuals';
import { submitAttempt } from './submit-attempt';
import { sweepStuck } from './sweep-stuck';

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof AppError ? e.code : 'autre';
  }
};

describe('cancelGeneration (EC-CRED-08)', () => {
  it('file d’attente : annulée chez le fournisseur et en base, 12 crédits rendus, une seule fois', async () => {
    const s = setup();
    const out = await create(s);
    await submitAll(s, out);
    const res = await cancelGeneration(s.member(), s.deps, out.generationId);
    expect(res).toEqual({ outcome: 'canceled', creditsReleased: 12 });
    expect(s.fal.received().every((r) => r.state === 'canceled')).toBe(true);
    expect(await cancelGeneration(s.member(), s.deps, out.generationId)).toEqual({
      outcome: 'noop',
      creditsReleased: 0,
    });
    expect(s.db.balance).toBe(1000);
  });

  it('EC-CRED-08 le fournisseur a commencé : 409, aucune annulation envoyée, rien rendu', async () => {
    const s = setup();
    const out = await create(s);
    await submitAll(s, out);
    s.fal.start(s.fal.received()[1]?.requestId ?? '');
    expect(await code(cancelGeneration(s.member(), s.deps, out.generationId))).toBe('conflict');
    expect(s.fal.received().map((r) => r.state)).toEqual(['queued', 'running', 'queued']);
    expect(s.db.jobs.get(out.generationId)?.status).toBe('queued');
    expect(s.db.balance).toBe(988);
  });

  it('EC-CRED-08 envoi ambigu ou panne de lecture : 409 par prudence', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    s.fal.script({ kind: 'ambiguous', reason: 'timeout', received: true });
    await submitAttempt(s.service, s.deps, out.attempts[0]!);
    expect(await code(cancelGeneration(s.member(), s.deps, out.generationId))).toBe('conflict');
    const s2 = setup();
    const o2 = await create(s2, { count: 1 });
    await submitAll(s2, o2);
    s2.fal.setDown(true);
    expect(await code(cancelGeneration(s2.member(), s2.deps, o2.generationId))).toBe('conflict');
  });

  it('autre espace : not_found ; lecteur : role_insufficient', async () => {
    const s = setup();
    const out = await create(s);
    const stranger = {
      ...s.member(),
      workspace: { id: OTHER_WS, role: 'owner' as const, access: 'active' as const },
    };
    expect(await code(cancelGeneration(stranger, s.deps, out.generationId))).toBe('not_found');
    expect(await code(cancelGeneration(s.member('viewer'), s.deps, out.generationId))).toBe(
      'role_insufficient',
    );
  });
});

describe('acceptFallback et offre (EC-CRED-09, TR-MED-08)', () => {
  it('bascule refusée sans offre : 409 conflict, rien ne bouge', async () => {
    const s = setup();
    const out = await create(s);
    await submitAll(s, out);
    s.clock.advance({ seconds: 30 });
    expect(await code(acceptFallback(s.member(), s.deps, out.generationId))).toBe('conflict');
    expect(s.db.jobs.get(out.generationId)).toMatchObject({
      fallbackAccepted: false,
      modelId: 'fal:main',
    });
  });

  it('EC-CRED-09 résultat d’origine ignoré, son coût compté ; seuls les crédits de la bascule sont consommés', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    s.clock.advance({ seconds: 61 });
    const done = await acceptFallback(s.member(), s.deps, out.generationId);
    expect(done).toMatchObject({ alreadyAccepted: false });
    expect(done.attempts).toHaveLength(1);
    expect(s.db.balance).toBe(1000 - 5);
    expect(s.fal.received()[0]?.state).toBe('canceled');

    const origin = out.attempts[0]!;
    const late = await deliver(s, origin);
    expect(late).toEqual({ stored: 'ignored', collect: false });
    expect(s.db.spentUsd.fal).toBeCloseTo(0.05);
    expect(s.db.visuals).toHaveLength(0);

    await submitAttempt(s.service, s.deps, done.attempts[0]!);
    await deliverAndCollect(s, done.attempts[0]!);
    expect(s.db.jobs.get(out.generationId)).toMatchObject({
      status: 'completed',
      modelId: 'higgsfield:backup',
    });
    expect(s.db.consumed).toBe(5);
    expect(s.db.balance).toBe(995);
  });

  it('bascule déjà acceptée : rien n’est réservé une seconde fois', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    s.clock.advance({ seconds: 61 });
    await acceptFallback(s.member(), s.deps, out.generationId);
    const again = await acceptFallback(s.member(), s.deps, out.generationId);
    expect(again).toMatchObject({ alreadyAccepted: true, attempts: [] });
    expect(s.db.balance).toBe(995);
  });

  it('solde insuffisant : 402 et RIEN n’est rendu', async () => {
    const s = setup();
    const out = await create(s, { count: 3 });
    s.db.balance = 2; // l'ancienne réservation (12) + 2 < 15
    s.clock.advance({ seconds: 61 });
    expect(await code(acceptFallback(s.member(), s.deps, out.generationId))).toBe(
      'insufficient_credits',
    );
    expect(s.db.jobs.get(out.generationId)).toMatchObject({
      refunded: 0,
      modelId: 'fal:main',
      fallbackAccepted: false,
    });
    expect(s.db.balance).toBe(2);
  });

  it('un résultat d’origine déjà reçu : 409 too_late', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    await deliver(s, out.attempts[0]!);
    s.clock.advance({ seconds: 61 });
    expect(await code(acceptFallback(s.member(), s.deps, out.generationId))).toBe('conflict');
  });

  it('fournisseur de secours en pause : 503 ; budget du secours atteint : 503', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    s.clock.advance({ seconds: 61 });
    s.db.providerStatus.higgsfield = 'paused';
    expect(await code(acceptFallback(s.member(), s.deps, out.generationId))).toBe(
      'provider_unavailable',
    );
    s.db.providerStatus.higgsfield = 'active';
    s.db.spentUsd.higgsfield = 14.99;
    expect(await code(acceptFallback(s.member(), s.deps, out.generationId))).toBe(
      'provider_unavailable',
    );
  });

  it('TR-MED-08 l’offre apparaît : attente > 60 s, panne, solde bas, budget atteint', async () => {
    const view = async (s: ReturnType<typeof setup>, id: string) =>
      (await getGeneration(s.member(), s.deps, id)).fallback_offer;
    const s = setup();
    const out = await create(s, { count: 1 });
    expect(await view(s, out.generationId)).toBeNull();
    s.clock.advance({ seconds: 60 });
    expect(await view(s, out.generationId)).toBeNull();
    s.clock.advance({ seconds: 1 });
    expect(await view(s, out.generationId)).toEqual({
      model_id: 'higgsfield:backup',
      display_name: 'higgsfield:backup',
      credits: 5,
    });

    const down = setup();
    const o2 = await create(down, { count: 1 });
    down.db.providerStatus.fal = 'paused';
    expect(await view(down, o2.generationId)).not.toBeNull();

    const low = setup();
    const o3 = await create(low, { count: 1 });
    low.db.balances.fal = { usd: 1, at: low.clock.now().toISOString() };
    expect(await view(low, o3.generationId)).not.toBeNull();
    low.db.balances.fal = { usd: 1, at: '2026-10-01T00:00:00Z' };
    expect(await view(low, o3.generationId)).toBeNull();

    const budget = setup();
    const o4 = await create(budget, { count: 1 });
    budget.db.spentUsd.fal = 14.97; // + 0,05 engagé > 15
    expect(await view(budget, o4.generationId)).not.toBeNull();
  });

  it('TR-MED-08 pas d’offre quand le fournisseur a commencé', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    await s.db.markGenerationRunning(out.attempts[0]!.attemptId);
    s.clock.advance({ minutes: 5 });
    expect((await getGeneration(s.member(), s.deps, out.generationId)).fallback_offer).toBeNull();
  });
});

describe('sweepStuck (reprise sans double effet, abandon)', () => {
  it('EC-CRED-05 une tentative prepared est rendue pour envoi ; sending devient ambiguë et n’est jamais renvoyée', async () => {
    const s = setup();
    const out = await create(s, { count: 2 });
    await s.db.claimAttempt(out.attempts[1]!.attemptId);
    s.clock.advance({ minutes: 3 });
    const report = await sweepStuck(s.service, s.deps);
    expect(report.submit.map((r) => r.attemptId)).toEqual([out.attempts[0]?.attemptId]);
    expect(report.madeAmbiguous).toBe(1);
    expect(s.fal.received()).toHaveLength(0);
    expect((await attemptOf(s, out.attempts[1]!)).state).toBe('ambiguous');
    const again = await sweepStuck(s.service, s.deps);
    expect(again.submit.map((r) => r.attemptId)).toEqual([out.attempts[0]?.attemptId]);
  });

  it('EC-CRED-06 webhook perdu : la lecture du statut chez le fournisseur ramène le résultat, puis la collecte', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    s.fal.succeed(s.fal.received()[0]?.requestId ?? '');
    s.clock.advance({ minutes: 6 });
    const report = await sweepStuck(s.service, s.deps);
    expect(report.collect).toHaveLength(1);
    expect((await collectResult(s.service, s.deps, report.collect[0]!)).kind).toBe('delivered');
    expect(s.db.jobs.get(out.generationId)?.status).toBe('completed');
  });

  it('un résultat reçu mais non copié est rendu pour collecte', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    await deliver(s, out.attempts[0]!);
    s.clock.advance({ minutes: 2 });
    expect((await sweepStuck(s.service, s.deps)).collect).toHaveLength(1);
  });

  it('abandon après 30 min (image) : crédits rendus, annulation au mieux chez le fournisseur, résultat tardif ignoré', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    s.clock.advance({ minutes: 31 });
    const report = await sweepStuck(s.service, s.deps);
    expect(report.abandoned).toBe(1);
    expect(s.db.jobs.get(out.generationId)).toMatchObject({
      status: 'failed',
      error: 'generation_abandoned',
      refunded: 4,
    });
    expect(s.fal.received()[0]?.state).toBe('canceled');
    expect((await deliver(s, out.attempts[0]!)).stored).toBe('ignored');
    expect(s.db.spentUsd.fal).toBeCloseTo(0.05);
  });

  it('une vidéo n’est abandonnée qu’après 60 min', async () => {
    const s = setup();
    s.db.models.set(
      'fal:video',
      standardModel({
        id: 'fal:video',
        providerCode: 'fal',
        capabilities: ['c5_image_to_video'],
        level: {
          unit: 'second',
          costUsd: 0.1,
          credits: 0,
          creditsByDuration: { '5': 20 },
          durationsAllowed: [5],
          providerParams: { promptField: 'prompt' },
        },
      }),
    );
    const { createGeneration } = await import('./create-generation');
    await createGeneration(
      s.member(),
      s.deps,
      {
        capability: 'c5_image_to_video',
        model_id: 'fal:video',
        level: 'standard',
        count: 1,
        duration_s: 5,
      },
      'v',
    );
    s.clock.advance({ minutes: 45 });
    expect((await sweepStuck(s.service, s.deps)).abandoned).toBe(0);
    s.clock.advance({ minutes: 16 });
    expect((await sweepStuck(s.service, s.deps)).abandoned).toBe(1);
  });

  it('un résultat déjà reçu n’est jamais perdu par l’abandon : la collecte livre ensuite', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    await deliver(s, out.attempts[0]!);
    s.clock.advance({ minutes: 90 });
    const report = await sweepStuck(s.service, s.deps);
    expect(report.abandoned).toBe(0);
    expect(report.collecting).toBe(1);
    expect(s.db.jobs.get(out.generationId)?.status).not.toBe('failed');
    expect(report.collect).toHaveLength(1);
    expect((await collectResult(s.service, s.deps, report.collect[0]!)).kind).toBe('delivered');
    expect(s.db.consumed).toBe(4);
  });

  it('TR-MED-08 la reprise propose la bascule aux générations en attente trop longtemps', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    s.clock.advance({ seconds: 70 });
    expect((await sweepStuck(s.service, s.deps)).fallbacksOffered).toBe(1);
    expect(s.db.jobs.get(out.generationId)?.fallbackOffered).toBe(true);
    expect((await sweepStuck(s.service, s.deps)).fallbacksOffered).toBe(0);
  });
});

describe('purgeExpiredVisuals (TR-DON-02)', () => {
  it('TR-DON-02 efface les fichiers après 7 jours, jamais ceux d’un visuel utilisé', async () => {
    const s = setup();
    const out = await create(s, { count: 2 });
    await submitAll(s, out);
    for (const ref of out.attempts) await deliverAndCollect(s, ref);
    const [first, second] = s.db.visuals;
    if (first === undefined || second === undefined) throw new Error('visuels absents');
    second.usedInCampaign = true;
    s.clock.advance({ days: 6, hours: 23 });
    expect(await purgeExpiredVisuals(s.service, s.deps)).toMatchObject({ purged: 0 });
    s.clock.advance({ hours: 2 });
    expect(await purgeExpiredVisuals(s.service, s.deps)).toMatchObject({ purged: 1, failed: 0 });
    expect(s.storage.removed).toEqual([first.scenePath]);
    expect(s.storage.files.has(second.scenePath ?? '')).toBe(true);
    expect(await purgeExpiredVisuals(s.service, s.deps)).toMatchObject({ purged: 0 });
  });
});

describe('purgeExpiredVisuals · reprise après un échec (TR-DON-02)', () => {
  it('suppression en échec : pas de confirmation, le visuel est repris après la réservation et effacé', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    await deliverAndCollect(s, out.attempts[0]!);
    s.clock.advance({ days: 8 });
    s.storage.failRemove = true;
    expect(await purgeExpiredVisuals(s.service, s.deps)).toEqual({ purged: 0, failed: 1 });
    expect(s.db.visuals[0]?.deleted).toBe(false);
    // Réservation encore valable : pas de double traitement.
    expect(await purgeExpiredVisuals(s.service, s.deps)).toEqual({ purged: 0, failed: 0 });
    s.storage.failRemove = false;
    s.clock.advance({ hours: 2 });
    expect(await purgeExpiredVisuals(s.service, s.deps)).toEqual({ purged: 1, failed: 0 });
    expect(s.db.visuals[0]?.deleted).toBe(true);
    expect(s.storage.files.size).toBe(0);
  });
});

describe('getGeneration', () => {
  it('renvoie l’état, des adresses signées de 15 minutes et les crédits rendus', async () => {
    const s = setup();
    const out = await create(s, { count: 2 });
    await submitAll(s, out);
    await deliverAndCollect(s, out.attempts[0]!);
    await deliverAndCollect(s, out.attempts[1]!, 'fail');
    const view = await getGeneration(s.member(), s.deps, out.generationId);
    expect(view).toMatchObject({
      status: 'partial',
      credits_reserved: 8,
      credits_refunded: 4,
      error_code: 'generation_failed',
      fallback_offer: null,
    });
    expect(view.visuals).toHaveLength(1);
    expect(view.visuals[0]?.formats.scene).toContain('ttl=900');
    expect(view.visuals[0]?.status).toBe('ready');
  });

  it('autre espace : not_found', async () => {
    const s = setup();
    const out = await create(s);
    const stranger = {
      ...s.member(),
      workspace: { id: OTHER_WS, role: 'owner' as const, access: 'active' as const },
    };
    expect(await code(getGeneration(stranger, s.deps, out.generationId))).toBe('not_found');
    expect(WS).not.toBe(OTHER_WS);
  });
});
