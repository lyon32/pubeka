import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fakeCutoutPng, fakeOpaquePng, fakeScenePng } from '../generations/fake-images';
import { setup, standardModel, WS } from '../generations/memory-generation.test-helper';
import { cutoutPhoto, readPhoto } from './cutout';

const PHOTO = `${WS}/photos/produit.png`;
const JOB = '44444444-4444-4444-8444-444444444444';

/** Un faux fournisseur qui termine chaque requête quand le code attend (la boucle de statut appelle `sleep`). */
function withCutout() {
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
        providerParams: { imageField: 'image_url', body: { output_format: 'png' } },
        estSeconds: 5,
      },
    }),
  );
  s.storage.sources.set(PHOTO, fakeScenePng());
  s.files.bytes = fakeCutoutPng();
  let sleeps = 0;
  const done = { finish: true };
  const sleep = () => {
    sleeps += 1;
    if (done.finish) {
      for (const r of s.fal.received()) {
        s.fal.succeed(r.requestId, [{ url: 'https://cdn.test/cut.png', contentType: 'image/png' }]);
      }
    }
    return Promise.resolve();
  };
  const run = async () => {
    const photo = await readPhoto(s.deps, WS, PHOTO);
    if (photo.kind !== 'ok') throw new Error('photo illisible');
    return cutoutPhoto(s.service, { ...s.deps, sleep }, { workspaceId: WS, jobId: JOB, photo });
  };
  return { s, run, sleeps: () => sleeps, done };
}

describe('S22 cutout', () => {
  it('S22 cutout : une seconde demande pour la même photo ne rappelle pas fal', async () => {
    const { s, run } = withCutout();
    const first = await run();
    expect(first.kind).toBe('ready');
    expect(s.fal.received()).toHaveLength(1);
    const second = await run();
    expect(second).toMatchObject({ kind: 'ready' });
    expect(s.fal.received()).toHaveLength(1);
    expect(s.db.usageLog).toHaveLength(1);
    const sha = createHash('sha256').update(fakeScenePng()).digest('hex');
    expect(first.kind === 'ready' && first.path).toBe(`${WS}/cutouts/${sha}.png`);
  });

  it('S22 cutout : envoi ambigu = aucune relance, génération en échec, coût compté une fois', async () => {
    const { s, run } = withCutout();
    s.fal.script({ kind: 'ambiguous', reason: 'timeout', received: true });
    const out = await run();
    expect(out).toEqual({ kind: 'failed', reason: 'uncertain' });
    expect(s.fal.received()).toHaveLength(1);
    expect(s.db.usageLog).toEqual([{ provider: 'fal', costUsd: 0.02, failed: false }]);
    expect(s.db.balance).toBe(1000);
  });

  it('S22 cutout : refus certain = rien n’est compté', async () => {
    const { s, run } = withCutout();
    s.fal.script({ kind: 'reject', httpStatus: 422 });
    expect(await run()).toEqual({ kind: 'failed', reason: 'rejected' });
    expect(s.db.usageLog).toEqual([]);
  });

  it('S22 cutout : le coût est compté dès l’envoi accepté, avant d’attendre le résultat (tâche tuée)', async () => {
    const { s, run, done } = withCutout();
    done.finish = false;
    const out = await run();
    expect(out).toEqual({ kind: 'failed', reason: 'uncertain' });
    expect(s.db.usageLog).toHaveLength(1);
    expect(s.fal.received()).toHaveLength(1);
  });

  it('S22 cutout : interrupteur PUBEKA_MEDIA_GENERATE coupé = aucun appel', async () => {
    const { s, run } = withCutout();
    s.gate.enabled = false;
    expect(await run()).toEqual({ kind: 'failed', reason: 'disabled' });
    expect(s.fal.received()).toHaveLength(0);
    expect(s.db.usageLog).toEqual([]);
  });

  it('S22 cutout : budget fournisseur atteint = refus, coût compté sans crédit consommé', async () => {
    const { s, run } = withCutout();
    expect((await run()).kind).toBe('ready');
    expect(s.db.spentUsd.fal).toBeCloseTo(0.02);
    expect(s.db.balance).toBe(1000);
    s.db.budgetUsd = 0.01;
    s.storage.files.clear();
    expect(await run()).toEqual({ kind: 'failed', reason: 'budget' });
    expect(s.fal.received()).toHaveLength(1);
  });

  it('S22 cutout : aucun modèle de détourage actif = échec net', async () => {
    const { s, run } = withCutout();
    s.db.models.delete('fal:cutout');
    expect(await run()).toEqual({ kind: 'failed', reason: 'no_cutout_model' });
  });

  it('S22 cutout opaque (sans alpha) refusé', async () => {
    const { s, run } = withCutout();
    s.files.bytes = fakeOpaquePng();
    expect(await run()).toEqual({ kind: 'failed', reason: 'invalid_result' });
    expect(s.storage.files.size).toBe(0);
  });

  it('S22 cutout : la photo vient de l’espace, a un type connu et une taille raisonnable', async () => {
    const { s } = withCutout();
    expect(await readPhoto(s.deps, WS, 'autre-espace/photo.png')).toEqual({ kind: 'invalid' });
    expect(await readPhoto(s.deps, WS, `${WS}/../x.png`)).toEqual({ kind: 'invalid' });
    s.storage.sources.set(`${WS}/photos/texte.png`, new TextEncoder().encode('pas une image'));
    expect(await readPhoto(s.deps, WS, `${WS}/photos/texte.png`)).toEqual({ kind: 'invalid' });
    s.storage.sources.set(`${WS}/photos/enorme.png`, new Uint8Array(20 * 1024 * 1024 + 1));
    expect(await readPhoto(s.deps, WS, `${WS}/photos/enorme.png`)).toEqual({ kind: 'invalid' });
    expect(await readPhoto(s.deps, WS, `${WS}/photos/absente.png`)).toEqual({ kind: 'missing' });
    const ok = await readPhoto(s.deps, WS, PHOTO);
    expect(ok).toMatchObject({ kind: 'ok', width: 64, height: 80 });
  });
});
