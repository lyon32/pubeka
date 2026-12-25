import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fakeCutoutPng, fakeOpaquePng, fakeScenePng } from '../generations/fake-images';
import { setup, standardModel, WS } from '../generations/memory-generation.test-helper';
import { cutoutPhoto, readPhoto } from './cutout';

const PHOTO = `${WS}/photos/produit.png`;
const JOB = '44444444-4444-4444-8444-444444444444';
const JOB2 = '55555555-5555-4555-8555-555555555555';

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
  const done = { finish: true, fail: false, kill: false };
  const sleep = () => {
    sleeps += 1;
    // Tâche tuée pendant l'attente : l'envoi payant est parti, plus rien ne s'exécute après.
    if (done.kill) return Promise.reject(new Error('tâche tuée'));
    if (done.finish) {
      for (const r of s.fal.received()) {
        if (done.fail) s.fal.fail(r.requestId);
        else
          s.fal.succeed(r.requestId, [
            { url: 'https://cdn.test/cut.png', contentType: 'image/png' },
          ]);
      }
    }
    return Promise.resolve();
  };
  const run = async (jobId: string = JOB) => {
    const photo = await readPhoto(s.deps, WS, PHOTO);
    if (photo.kind !== 'ok') throw new Error('photo illisible');
    return cutoutPhoto(s.service, { ...s.deps, sleep }, { workspaceId: WS, jobId, photo });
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

  describe('S22 détourage : un seul paiement par (espace, photo), EC-META-05', () => {
    it('TR-MED-10 deux générations simultanées avec la même photo ne paient qu’un détourage', async () => {
      const { s, run } = withCutout();
      const [a, b] = await Promise.all([run(JOB), run(JOB2)]);
      expect(a.kind).toBe('ready');
      expect(b.kind).toBe('ready');
      expect(s.fal.received()).toHaveLength(1);
      expect(s.db.usageLog).toHaveLength(1);
    });

    it('TR-MED-10 rejeu après un envoi payant resté sans réponse : on relit la requête déjà envoyée, on ne repaie pas', async () => {
      const { s, run, done } = withCutout();
      done.finish = false;
      expect(await run()).toEqual({ kind: 'failed', reason: 'uncertain' });
      done.finish = true;
      expect((await run()).kind).toBe('ready');
      expect(s.fal.received()).toHaveLength(1);
      expect(s.db.usageLog).toHaveLength(1);
    });

    it('TR-MED-10 tâche tuée pendant l’attente : une autre génération reprend la requête envoyée sans repayer', async () => {
      const { s, run, done } = withCutout();
      done.kill = true;
      await expect(run(JOB)).rejects.toThrow('tâche tuée');
      done.kill = false;
      expect((await run(JOB2)).kind).toBe('ready');
      expect(s.fal.received()).toHaveLength(1);
      expect(s.db.usageLog).toHaveLength(1);
    });

    it('EC-META-05 envoi ambigu : jamais renvoyé, ni par un rejeu de la même génération, ni par une autre avant 1 heure', async () => {
      const { s, run } = withCutout();
      s.fal.script({ kind: 'ambiguous', reason: 'timeout', received: true });
      expect(await run(JOB)).toEqual({ kind: 'failed', reason: 'uncertain' });
      expect(await run(JOB)).toEqual({ kind: 'failed', reason: 'uncertain' });
      expect(await run(JOB2)).toEqual({ kind: 'failed', reason: 'uncertain' });
      expect(s.fal.received()).toHaveLength(1);
      expect(s.db.usageLog).toHaveLength(1);
    });

    it('un envoi ambigu ne bloque pas la photo pour toujours : une NOUVELLE génération peut renvoyer après 1 heure', async () => {
      const { s, run } = withCutout();
      s.fal.script({ kind: 'ambiguous', reason: 'timeout', received: true });
      await run(JOB);
      s.clock.advance({ minutes: 61 });
      expect((await run(JOB2)).kind).toBe('ready');
      expect(s.fal.received()).toHaveLength(2);
    });

    it('un refus certain libère la réservation : rien n’est compté, la génération suivante peut envoyer', async () => {
      const { s, run } = withCutout();
      s.fal.script({ kind: 'reject', httpStatus: 422 });
      expect(await run(JOB)).toEqual({ kind: 'failed', reason: 'rejected' });
      expect((await run(JOB2)).kind).toBe('ready');
      expect(s.db.usageLog).toHaveLength(1);
    });

    it('si le gagnant échoue chez le fournisseur, le perdant échoue franchement et ne paie pas', async () => {
      const { s, run, done } = withCutout();
      done.fail = true;
      const [a, b] = await Promise.all([run(JOB), run(JOB2)]);
      expect(a).toEqual({ kind: 'failed', reason: 'provider_failed' });
      expect(b).toEqual({ kind: 'failed', reason: 'provider_failed' });
      expect(s.fal.received()).toHaveLength(1);
      expect(s.db.usageLog).toHaveLength(1);
    });

    it('après un échec certain, une génération créée PLUS TARD peut réessayer (nouvelle demande du client)', async () => {
      const { s, run, done } = withCutout();
      done.fail = true;
      expect(await run(JOB)).toEqual({ kind: 'failed', reason: 'provider_failed' });
      done.fail = false;
      s.clock.advance({ minutes: 2 });
      s.db.jobQueuedAt.set(JOB2, s.clock.now());
      expect((await run(JOB2)).kind).toBe('ready');
      expect(s.fal.received()).toHaveLength(2);
    });

    it('photo non bloquée : fournisseur livré mais téléchargement refusé, une AUTRE génération renvoie après 1 heure, la même jamais', async () => {
      const { s, run } = withCutout();
      s.files.fail = true;
      expect(await run(JOB)).toEqual({ kind: 'failed', reason: 'provider_failed' });
      s.files.fail = false;
      s.clock.advance({ minutes: 30 });
      // Avant 1 heure : la requête déjà envoyée est relue, personne ne repaie.
      expect((await run(JOB2)).kind).toBe('ready');
      expect(s.fal.received()).toHaveLength(1);
    });

    it('photo non bloquée : après 1 heure sans résultat copié, une autre génération repaie', async () => {
      const { s, run } = withCutout();
      s.files.fail = true;
      await run(JOB);
      s.clock.advance({ minutes: 61 });
      s.files.fail = false;
      expect((await run(JOB2)).kind).toBe('ready');
      expect(s.fal.received()).toHaveLength(2);
    });

    it('photo non bloquée : la MÊME génération ne renvoie jamais, même après 1 heure', async () => {
      const { s, run } = withCutout();
      s.files.fail = true;
      await run(JOB);
      s.clock.advance({ minutes: 61 });
      s.files.fail = false;
      expect((await run(JOB)).kind).toBe('ready');
      expect(s.fal.received()).toHaveLength(1);
    });

    it('réservation d’une tâche tuée avant l’envoi : le perdant attend 45 s au plus sans payer, puis la photo se libère après 1 heure', async () => {
      const { s, run, sleeps } = withCutout();
      const photo = await readPhoto(s.deps, WS, PHOTO);
      if (photo.kind !== 'ok') throw new Error('photo illisible');
      await s.db.claimCutout(WS, photo.sha, JOB, s.clock.now().toISOString());
      expect(await run(JOB2)).toEqual({ kind: 'failed', reason: 'uncertain' });
      expect(sleeps()).toBe(29);
      expect(s.fal.received()).toHaveLength(0);
      s.clock.advance({ minutes: 61 });
      expect((await run(JOB2)).kind).toBe('ready');
      expect(s.fal.received()).toHaveLength(1);
    });
  });
});
