import { AppError } from '@pubeka/contracts';
import { parseFalWebhookBody, ProviderConfigError } from '@pubeka/media';
import { describe, expect, it } from 'vitest';
import { collectResult } from './collect-result';
import { createGeneration } from './create-generation';
import {
  create,
  deliver,
  deliverAndCollect,
  submitAll,
  attemptOf,
} from './generation-flow.test-helper';
import { REQUEST, setup, standardModel, OTHER_WS, WS } from './memory-generation.test-helper';
import { onProviderResult } from './provider-result';
import { submitAttempt } from './submit-attempt';

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof AppError ? e.code : 'autre';
  }
};

describe('createGeneration · crédits et budget (EC-CRED-01, 02, 11)', () => {
  it('crédits = grille du niveau × nombre de visuels, calculés par le serveur', async () => {
    const s = setup();
    const out = await create(s);
    expect(out.created).toBe(true);
    expect(s.db.jobs.get(out.generationId)?.creditsReserved).toBe(4 * 3);
    expect(s.db.balance).toBe(1000 - 12);
    expect(out.attempts).toHaveLength(3);
    expect(s.db.jobs.get(out.generationId)?.request).toMatchObject({
      capability: 'c1_text_to_image',
      count: 3,
    });
  });

  it('une vidéo se paie par durée : grille de la durée × visuels, durée obligatoire', async () => {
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
          creditsByDuration: { '5': 20, '10': 35 },
          durationsAllowed: [5, 10],
          providerParams: { promptField: 'prompt', durationField: 'duration' },
          estSeconds: null,
        },
      }),
    );
    const body = { ...REQUEST, capability: 'c5_image_to_video', model_id: 'fal:video', count: 2 };
    expect(await code(createGeneration(s.member(), s.deps, body, 'v0'))).toBe('validation_failed');
    const out = await createGeneration(s.member(), s.deps, { ...body, duration_s: 10 }, 'v1');
    expect(s.db.jobs.get(out.generationId)?.creditsReserved).toBe(70);
    expect(
      await code(createGeneration(s.member(), s.deps, { ...body, duration_s: 15 }, 'v2')),
    ).toBe('validation_failed');
  });

  it('EC-CRED-02 solde = coût : accepté, solde 0', async () => {
    const s = setup();
    s.db.balance = 12;
    await create(s);
    expect(s.db.balance).toBe(0);
  });

  it('une demande de plus de 20 000 octets est refusée par le schéma (400), jamais par une erreur de la base', async () => {
    const s = setup();
    // Un caractère de contrôle pèse 6 octets une fois écrit en JSON (\u0001) : les limites par champ ne suffisent pas.
    const ctrl = '\u0001'.repeat(500);
    const answers = Array.from({ length: 5 }, (_, i) => ({
      question_id: `q${String(i)}`,
      answer: ctrl,
    }));
    const paths = Array.from({ length: 10 }, () => `${WS}/${'\u0001'.repeat(200)}`);
    // Le refus vient du schéma (aucune raison de métier : ni références, ni durée), pas d'une règle plus loin.
    const error = await create(s, { answers, reference_paths: paths }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect(error instanceof AppError ? [error.code, error.opts.meta] : null).toEqual([
      'validation_failed',
      undefined,
    ]);
    expect(s.db.jobs.size).toBe(0);
    expect(s.db.balance).toBe(1000);
  });

  it('EC-CRED-01 solde insuffisant : 402, rien n’est écrit', async () => {
    const s = setup();
    s.db.balance = 11;
    expect(await code(create(s))).toBe('insufficient_credits');
    expect(s.db.jobs.size).toBe(0);
    expect(s.db.attempts).toHaveLength(0);
    expect(s.db.balance).toBe(11);
  });

  it('EC-CRED-01 solde insuffisant : meta.credits_missing donne le manque réel, au moins 1', async () => {
    const s = setup();
    s.db.balance = 11;
    const error = await create(s).catch((e: unknown) => e);
    expect(error instanceof AppError ? error.opts.meta : null).toEqual({
      credits_needed: 12,
      credits_available: 11,
      credits_missing: 1,
    });
    // Solde relu après le refus et devenu suffisant (autre achat entre-temps) : jamais 0 ni négatif.
    const stale = setup();
    stale.db.balance = 11;
    stale.db.onInsufficient = () => {
      stale.db.balance = 500;
    };
    const late = await create(stale).catch((e: unknown) => e);
    expect(late instanceof AppError ? late.opts.meta : null).toMatchObject({ credits_missing: 1 });
  });

  it('même Idempotency-Key : la génération existante, une seule réservation (le 409 « corps différent » est dans api_idempotency_keys, route)', async () => {
    const s = setup();
    const a = await create(s, {}, 'same');
    const b = await create(s, {}, 'same');
    expect(b).toEqual({
      generationId: a.generationId,
      created: false,
      designed: true,
      provider: 'fal',
      attempts: [],
    });
    expect(s.db.balance).toBe(1000 - 12);
    expect(s.db.jobs.size).toBe(1);
  });

  it('EC-CRED-11 budget atteint : 503 ; l’estimation d’une création parallèle est comptée', async () => {
    const s = setup();
    s.db.budgetUsd = 0.2; // une création estime 3 × 0,05 = 0,15 $
    await create(s, {}, 'a');
    expect(await code(create(s, {}, 'b'))).toBe('provider_unavailable');
    expect(s.db.jobs.size).toBe(1);
    expect(s.db.balance).toBe(1000 - 12);
  });

  it('refuse : rôle lecteur, espace verrouillé, corps invalide, référence d’un autre espace, trop de références', async () => {
    const s = setup();
    expect(await code(createGeneration(s.member('viewer'), s.deps, REQUEST, 'k'))).toBe(
      'role_insufficient',
    );
    expect(await code(createGeneration(s.member('owner', 'locked'), s.deps, REQUEST, 'k'))).toBe(
      'workspace_locked',
    );
    expect(await code(create(s, { count: 9 }))).toBe('validation_failed');
    expect(await code(create(s, { prix: 1 }))).toBe('validation_failed');
    expect(await code(create(s, { reference_paths: [`${OTHER_WS}/a.png`] }))).toBe(
      'validation_failed',
    );
    expect(
      await code(create(s, { reference_paths: ['11111111-1111-4111-8111-111111111111/../x.png'] })),
    ).toBe('validation_failed');
    const own = '11111111-1111-4111-8111-111111111111';
    expect(
      await code(create(s, { reference_paths: [`${own}/1.png`, `${own}/2.png`, `${own}/3.png`] })),
    ).toBe('validation_failed');
    expect(s.db.jobs.size).toBe(0);
  });

  it('modèle inactif, capacité absente, fournisseur en pause ou configuration invalide : provider_unavailable', async () => {
    const s = setup();
    s.db.models.set(
      'fal:main',
      standardModel({ id: 'fal:main', providerCode: 'fal', status: 'disabled' }),
    );
    expect(await code(create(s))).toBe('provider_unavailable');
    s.db.models.set('fal:main', standardModel({ id: 'fal:main', providerCode: 'fal' }));
    expect(await code(create(s, { capability: 'c3_edit' }))).toBe('provider_unavailable');
    s.db.providerStatus.fal = 'paused';
    expect(await code(create(s))).toBe('provider_unavailable');
    s.db.providerStatus.fal = 'active';
    const bad = standardModel({ id: 'fal:main', providerCode: 'fal' });
    s.db.models.set('fal:main', {
      ...bad,
      level: { ...bad.level, providerParams: { promptField: 'p', inconnu: 1 } },
    });
    expect(await code(create(s))).toBe('provider_unavailable');
    expect(s.db.jobs.size).toBe(0);
  });

  it('un modèle qui livre 2 images par requête fait 2 envois pour 3 visuels', async () => {
    const s = setup();
    const m = standardModel({ id: 'fal:main', providerCode: 'fal' });
    s.db.models.set('fal:main', {
      ...m,
      level: {
        ...m.level,
        providerParams: {
          promptField: 'prompt',
          imageCountField: 'num_images',
          imagesPerRequest: 2,
        },
      },
    });
    const out = await create(s);
    const rows = await s.db.attemptsOfJob(out.generationId, s.member().workspace.id);
    expect(rows.map((r) => [r.slot, r.expectedCount])).toEqual([
      [0, 2],
      [2, 1],
    ]);
  });
});

describe('submitAttempt · envoi, jamais deux fois (TR-MED-10, EC-CRED-05, EC-CRED-10)', () => {
  it('envoie chez le fournisseur : webhook avec les identifiants, corps du modèle, job toujours en file', async () => {
    const s = setup();
    const out = await create(s, { reference_paths: [`${s.member().workspace.id}/ref.png`] });
    const res = await submitAttempt(s.service, s.deps, out.attempts[0]!);
    expect(res.kind).toBe('sent');
    const sent = s.fal.received()[0];
    expect(sent?.webhookUrl).toContain(`attempt=${out.attempts[0]?.attemptId ?? ''}`);
    expect(sent?.input).toMatchObject({
      output_format: 'png',
      prompt:
        'Soft daylight on a wooden table. Leave empty space at the bottom 36% of the frame, for text.',
      image_urls: [expect.stringContaining('/ref/')],
    });
    const job = s.db.jobs.get(out.generationId);
    expect(job?.status).toBe('queued');
    expect(job?.startedAt).toBeNull();
  });

  it('S23 chaque tentative annonce le rang de son visuel au fournisseur (le faux de développement s’en sert)', async () => {
    const s = setup();
    const out = await create(s);
    for (const ref of out.attempts) await submitAttempt(s.service, s.deps, ref);
    expect(s.fal.received().map((r) => r.slot)).toEqual([0, 1, 2]);
  });

  it('TR-MED-10 la même tentative envoyée deux fois n’est envoyée qu’une fois', async () => {
    const s = setup();
    const out = await create(s);
    const ref = out.attempts[0]!;
    const [a, b] = await Promise.all([
      submitAttempt(s.service, s.deps, ref),
      submitAttempt(s.service, s.deps, ref),
    ]);
    expect([a.kind, b.kind].sort()).toEqual(['sent', 'skipped']);
    expect(s.fal.received()).toHaveLength(1);
  });

  it('TR-MED-10 une erreur de configuration AVANT tout appel réseau est un refus certain : crédits rendus tout de suite', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    const bad: typeof s.fal = Object.create(s.fal) as typeof s.fal;
    bad.submit = () => Promise.reject(new ProviderConfigError('endpoint invalide'));
    const res = await submitAttempt(
      s.service,
      { ...s.deps, clients: { fal: bad } },
      out.attempts[0]!,
    );
    expect(res.kind).toBe('rejected');
    expect(s.db.jobs.get(out.generationId)?.status).toBe('failed');
    expect(s.db.balance).toBe(1000);
  });

  it('TR-MED-10 toute autre exception pendant l’envoi reste ambiguë : jamais renvoyée, crédits gardés', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    const odd: typeof s.fal = Object.create(s.fal) as typeof s.fal;
    odd.submit = () => Promise.reject(new Error('imprévu'));
    const res = await submitAttempt(
      s.service,
      { ...s.deps, clients: { fal: odd } },
      out.attempts[0]!,
    );
    expect(res.kind).toBe('ambiguous');
    expect((await attemptOf(s, out.attempts[0]!)).state).toBe('ambiguous');
    expect(s.db.balance).toBe(1000 - 4);
    expect(s.fal.received()).toHaveLength(0);
  });

  it('interrupteur coupé : aucune création, aucun crédit réservé, 503 provider_unavailable (generation_disabled)', async () => {
    const s = setup();
    s.gate.enabled = false;
    const error = await create(s).catch((e: unknown) => e);
    expect(error instanceof AppError ? [error.code, error.opts.meta] : null).toEqual([
      'provider_unavailable',
      { reason: 'generation_disabled' },
    ]);
    expect(s.db.jobs.size).toBe(0);
    expect(s.db.balance).toBe(1000);
  });

  it('interrupteur coupé après la création : l’envoi ne part pas, la génération est abandonnée, crédits rendus', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    s.gate.enabled = false;
    expect((await submitAttempt(s.service, s.deps, out.attempts[0]!)).kind).toBe('unavailable');
    expect(s.fal.received()).toHaveLength(0);
    expect(s.db.jobs.get(out.generationId)?.status).toBe('failed');
    expect(s.db.balance).toBe(1000);
  });

  it('clé du fournisseur absente (aucun client) : modèle indisponible, jamais un plantage', async () => {
    const s = setup();
    const error = await createGeneration(
      s.member(),
      { ...s.deps, clients: {} },
      { ...REQUEST },
      'key-9',
    ).catch((e: unknown) => e);
    expect(error instanceof AppError ? [error.code, error.opts.meta] : null).toEqual([
      'provider_unavailable',
      { reason: 'not_configured' },
    ]);
    expect(s.db.jobs.size).toBe(0);
  });

  it('TR-MED-10 aucune relance d’un envoi ambigu : une seule requête reçue, même après la reprise', async () => {
    const s = setup();
    const out = await create(s);
    const ref = out.attempts[0]!;
    s.fal.script({ kind: 'ambiguous', reason: 'timeout', received: true });
    expect((await submitAttempt(s.service, s.deps, ref)).kind).toBe('ambiguous');
    expect((await submitAttempt(s.service, s.deps, ref)).kind).toBe('skipped');
    expect(s.fal.received()).toHaveLength(1);
    expect((await attemptOf(s, ref)).state).toBe('ambiguous');
  });

  it('EC-CRED-05 la tentative existe avant l’envoi, sans identifiant, et le webhook d’un envoi ambigu le rattache', async () => {
    const s = setup();
    const out = await create(s);
    const ref = out.attempts[0]!;
    expect(await attemptOf(s, ref)).toMatchObject({ state: 'prepared', requestId: null });
    s.fal.script({ kind: 'ambiguous', reason: 'timeout', received: true });
    await submitAttempt(s.service, s.deps, ref);
    expect((await attemptOf(s, ref)).requestId).toBeNull();
    const id = s.fal.received()[0]?.requestId ?? '';
    const stored = await deliver(s, { ...ref }, 'ok').catch((e: unknown) => e);
    expect(stored).toBeInstanceOf(Error); // pas d'identifiant côté base : `deliver` exige un envoi accepté
    s.fal.succeed(id);
    const hook = s.fal.buildWebhook(id);
    const { parseFalWebhookBody } = await import('@pubeka/media');
    const parsed = parseFalWebhookBody(hook.rawBody);
    if (parsed === null) throw new Error('illisible');
    expect((await onProviderResult(s.deps, ref, parsed)).stored).toBe('stored');
    expect(await attemptOf(s, ref)).toMatchObject({ requestId: id, state: 'result_received' });
  });

  it('TR-MED-10 un identifiant de fournisseur déjà pris par une autre génération est refusé', async () => {
    const s = setup();
    const a = await create(s, {}, 'a');
    const b = await create(s, {}, 'b');
    await submitAttempt(s.service, s.deps, a.attempts[0]!);
    const used = (await attemptOf(s, a.attempts[0]!)).requestId ?? '';
    s.fal.script({ kind: 'ambiguous', reason: 'timeout', received: true });
    await submitAttempt(s.service, s.deps, b.attempts[0]!);
    const other = { requestId: used, result: { kind: 'failed' as const } };
    expect(await code(onProviderResult(s.deps, b.attempts[0]!, other))).toBe('conflict');
  });

  it('un résultat qui ne parle pas de cette tentative : not_found, rien ne bouge', async () => {
    const s = setup();
    const out = await create(s);
    await submitAttempt(s.service, s.deps, out.attempts[0]!);
    const res = onProviderResult(s.deps, out.attempts[0]!, {
      requestId: 'autre',
      result: { kind: 'failed' },
    });
    expect(await code(res)).toBe('not_found');
  });

  it('refus certain (4xx) : tentative refusée, génération en échec, crédits rendus', async () => {
    const s = setup();
    const out = await create(s);
    s.fal.script({ kind: 'reject', httpStatus: 422 });
    expect((await submitAttempt(s.service, s.deps, out.attempts[0]!)).kind).toBe('rejected');
    for (const ref of out.attempts.slice(1)) {
      s.fal.script({ kind: 'reject', httpStatus: 422 });
      await submitAttempt(s.service, s.deps, ref);
    }
    expect(s.db.jobs.get(out.generationId)).toMatchObject({ status: 'failed', refunded: 12 });
    expect(s.db.balance).toBe(1000);
  });

  it('EC-CRED-10 modèle retiré avant l’envoi : rien n’est envoyé, la bascule est proposée', async () => {
    const s = setup();
    const out = await create(s);
    s.db.models.set(
      'fal:main',
      standardModel({ id: 'fal:main', providerCode: 'fal', status: 'disabled' }),
    );
    expect(await submitAttempt(s.service, s.deps, out.attempts[0]!)).toEqual({
      kind: 'unavailable',
      fallback: true,
    });
    expect(s.fal.received()).toHaveLength(0);
    expect(s.db.jobs.get(out.generationId)?.fallbackOffered).toBe(true);
  });

  it('EC-CRED-10 fournisseur en panne et aucun secours : rien n’est envoyé, génération annulée, crédits rendus', async () => {
    const s = setup();
    s.db.rules.clear();
    const out = await create(s);
    s.db.providerStatus.fal = 'paused';
    expect(await submitAttempt(s.service, s.deps, out.attempts[0]!)).toEqual({
      kind: 'unavailable',
      fallback: false,
    });
    expect(s.fal.received()).toHaveLength(0);
    expect(s.db.jobs.get(out.generationId)).toMatchObject({ status: 'failed', refunded: 12 });
  });

  it('EC-CRED-10 si la requête sauvegardée manque, l’envoi est refusé avec certitude (rien n’est parti)', async () => {
    const s = setup();
    const out = await create(s);
    const stored = s.db.jobs.get(out.generationId);
    if (stored !== undefined) stored.request = {};
    expect((await submitAttempt(s.service, s.deps, out.attempts[0]!)).kind).toBe('rejected');
    expect(s.fal.received()).toHaveLength(0);
  });
});

describe('résultat et copie (EC-CRED-03, 04, 06, 07, TR-DON-04)', () => {
  it('3 visuels livrés : terminée, tout consommé, rien rendu ; job « running » avant sa fin', async () => {
    const s = setup();
    const out = await create(s);
    await submitAll(s, out);
    for (const ref of out.attempts) await deliverAndCollect(s, ref);
    expect(s.db.jobs.get(out.generationId)).toMatchObject({ status: 'completed', refunded: 0 });
    expect(s.db.consumed).toBe(12);
    expect(s.db.visuals).toHaveLength(3);
    expect(s.db.jobs.get(out.generationId)?.startedAt).not.toBeNull();
    expect(
      [...s.storage.files.keys()].every((p) =>
        p.startsWith(`${s.member().workspace.id}/${out.generationId}/`),
      ),
    ).toBe(true);
  });

  it('EC-CRED-03 2 sur 3 : partial, un visuel rendu (4 crédits), le reste consommé', async () => {
    const s = setup();
    const out = await create(s);
    await submitAll(s, out);
    await deliverAndCollect(s, out.attempts[0]!);
    await deliverAndCollect(s, out.attempts[1]!);
    const last = await deliverAndCollect(s, out.attempts[2]!, 'fail');
    expect(last.collected).toMatchObject({
      kind: 'failed',
      reason: 'provider_failed',
      finalized: true,
    });
    expect(s.db.jobs.get(out.generationId)).toMatchObject({
      status: 'partial',
      refunded: 4,
      error: 'generation_failed',
    });
    expect(s.db.consumed).toBe(8);
  });

  it('EC-CRED-03 arrondi en faveur du client : 7 crédits, 3 visuels, 2 livrés → 3 rendus, 4 consommés', async () => {
    const s = setup();
    const out = await create(s);
    await submitAll(s, out);
    const job = s.db.jobs.get(out.generationId);
    if (job === undefined) throw new Error('génération absente');
    job.reserved = 7;
    job.creditsReserved = 7;
    s.db.balance = 1000 - 7;
    await deliverAndCollect(s, out.attempts[0]!);
    await deliverAndCollect(s, out.attempts[1]!);
    await deliverAndCollect(s, out.attempts[2]!, 'fail');
    expect(s.db.jobs.get(out.generationId)).toMatchObject({ status: 'partial', refunded: 3 });
    expect(s.db.consumed).toBe(4);
    expect(s.db.balance).toBe(1000 - 4);
  });

  it('TR-DON-04 copie de plusieurs fichiers interrompue : les copies déjà faites sont effacées, rien n’est livré', async () => {
    const s = setup();
    const m = standardModel({ id: 'fal:main', providerCode: 'fal' });
    s.db.models.set('fal:main', {
      ...m,
      level: {
        ...m.level,
        providerParams: {
          promptField: 'prompt',
          imageCountField: 'num_images',
          imagesPerRequest: 2,
        },
      },
    });
    const out = await create(s);
    await submitAll(s, out);
    const ref = out.attempts[0]!;
    const att = await attemptOf(s, ref);
    s.fal.succeed(att.requestId ?? '', [
      { url: 'https://v3b.fal.media/a.png', contentType: 'image/png' },
      { url: 'https://v3b.fal.media/b.png', contentType: 'image/png' },
    ]);
    const parsed = parseFalWebhookBody(s.fal.buildWebhook(att.requestId ?? '').rawBody);
    if (parsed === null) throw new Error('webhook illisible');
    await onProviderResult(s.deps, ref, parsed);
    const good = s.deps.fetchFile;
    let calls = 0;
    const flaky: typeof good = (url, policy) => {
      calls += 1;
      return calls === 2
        ? Promise.resolve({ ok: false, reason: 'unreachable' })
        : good(url, policy);
    };
    const out1 = await collectResult(s.service, { ...s.deps, fetchFile: flaky }, ref);
    expect(out1).toMatchObject({ kind: 'retry' });
    expect(calls).toBe(2);
    expect(s.storage.files.size).toBe(0);
    expect(s.db.visuals).toHaveLength(0);
  });

  it('EC-CRED-04 contenu refusé : statut nsfw, tout rendu, rien consommé, aucun texte du fournisseur gardé', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    const r = await deliverAndCollect(s, out.attempts[0]!, 'nsfw');
    expect(r.collected).toMatchObject({ kind: 'failed', reason: 'nsfw' });
    expect(s.db.jobs.get(out.generationId)).toMatchObject({
      status: 'nsfw',
      refunded: 4,
      error: null,
    });
    expect(s.db.consumed).toBe(0);
    expect(JSON.stringify((await attemptOf(s, out.attempts[0]!)).result)).not.toContain(
      'fournisseur',
    );
  });

  it('EC-CRED-06 / TR-MED-10 même résultat deux fois : un visuel, une consommation', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    const ref = out.attempts[0]!;
    const first = await deliverAndCollect(s, ref);
    const again = await deliverAndCollect(s, ref);
    expect(first.collected?.kind).toBe('delivered');
    expect(again.stored.stored).toBe('noop');
    expect(again.collected).toEqual({ kind: 'noop' });
    expect(await collectResult(s.service, s.deps, ref)).toEqual({ kind: 'noop' });
    expect(s.db.visuals).toHaveLength(1);
    expect(s.db.consumed).toBe(4);
    expect(s.db.spentUsd.fal).toBeCloseTo(0.05);
  });

  it('TR-DON-04 la copie précède la livraison : copie en panne, aucun visuel, aucune consommation', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    s.storage.failPut = true;
    const r = await deliverAndCollect(s, out.attempts[0]!);
    expect(r.collected).toEqual({ kind: 'retry', tries: 1 });
    expect(s.db.visuals).toHaveLength(0);
    expect(s.db.consumed).toBe(0);
  });

  it('EC-CRED-07 trois essais espacés puis échec : crédit rendu, coût du fournisseur compté', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    const ref = out.attempts[0]!;
    s.files.fail = true;
    expect((await deliverAndCollect(s, ref)).collected).toEqual({ kind: 'retry', tries: 1 });
    s.clock.advance({ minutes: 2 });
    expect(await collectResult(s.service, s.deps, ref)).toEqual({ kind: 'retry', tries: 2 });
    s.clock.advance({ minutes: 4 });
    expect(await collectResult(s.service, s.deps, ref)).toMatchObject({
      kind: 'failed',
      reason: 'copy_failed',
      finalized: true,
    });
    expect(s.db.jobs.get(out.generationId)).toMatchObject({ status: 'failed', refunded: 4 });
    expect(s.db.spentUsd.fal).toBeCloseTo(0.05);
    expect(s.storage.files.size).toBe(0);
  });

  it('une copie qui réussit au deuxième essai livre normalement', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    s.files.fail = true;
    await deliverAndCollect(s, out.attempts[0]!);
    s.files.fail = false;
    expect((await collectResult(s.service, s.deps, out.attempts[0]!)).kind).toBe('delivered');
  });

  it('copiée mais la tentative a été remplacée : la copie orpheline est supprimée', async () => {
    const s = setup();
    const out = await create(s, { count: 1 });
    await submitAll(s, out);
    const ref = out.attempts[0]!;
    await deliver(s, ref);
    // La bascule remplace la tentative d'origine entre le résultat et la copie.
    const att = s.db.attempts.find((a) => a.id === ref.attemptId);
    if (att === undefined) throw new Error('absente');
    const realFinish = s.db.finishAttempt.bind(s.db);
    s.db.finishAttempt = (...a) => {
      att.state = 'superseded';
      return realFinish(...a);
    };
    att.state = 'result_received';
    expect(await collectResult(s.service, s.deps, ref)).toEqual({ kind: 'ignored' });
    expect(s.storage.files.size).toBe(0);
    expect(s.db.visuals).toHaveLength(0);
  });
});
