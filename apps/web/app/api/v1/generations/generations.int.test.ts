// Routes « générations » et webhook des fournisseurs contre la pile Supabase locale (vraie base, vraie RLS, vrai stockage privé).
// Fournisseurs : FAUX (PUBEKA_FAKE_PROVIDERS contient `media`) ; aucune dépense, aucun réseau. Tâches : mode `inline` (la route lance
// `media.submit`, le webhook lance `media.collect`, dans le même processus). Chaque test crée ses propres espaces.
import { randomUUID } from 'node:crypto';
import { describeRoute, na, seedWorkspace, type SeededWorkspace } from '@pubeka/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  attemptsOf,
  balance,
  body,
  cancel,
  create,
  created,
  dropModels,
  fakeFal,
  fakeHiggsfield,
  finish,
  fund,
  jobRow,
  json,
  read,
  seedModels,
  svc,
  visualRows,
  webhook,
} from './generations-support';

let s: SeededWorkspace;
beforeAll(async () => {
  await seedModels();
  s = await seedWorkspace();
  await fund(s.workspace.id, 400);
});
afterAll(async () => {
  await dropModels();
});

interface View {
  id: string;
  status: string;
  credits_reserved: number;
  credits_refunded: number;
  error_code: string | null;
  queue_position: number | null;
  eta_seconds: number | null;
  visuals: { id: string; status: string; formats: Record<string, string> }[];
}
const view = async (res: Response): Promise<View> => (await json(res)) as unknown as View;
const problem = async (res: Response) =>
  (await json(res)) as unknown as { code: string; meta?: Record<string, unknown> };

describeRoute('createGeneration', {
  success: async () => {
    const before = await balance(s.workspace.id);
    const res = await create(s, s.owner, body({ count: 2 }));
    expect(res.status).toBe(202);
    const v = await view(res);
    expect(v).toMatchObject({ status: 'queued', credits_reserved: 8, credits_refunded: 0 });
    expect(await balance(s.workspace.id)).toBe(before - 8);
    // La route a lancé les envois (inline) : une tentative par visuel, envoyée chez le (faux) fournisseur.
    const attempts = await attemptsOf(s, v.id);
    expect(attempts.map((a) => a.state)).toEqual(['sent', 'sent']);
    expect(
      fakeFal()
        .received()
        .filter((r) => attempts.some((a) => a.id === r.attemptId)),
    ).toHaveLength(2);
    // Un éditeur peut aussi lancer.
    expect((await create(s, s.editor)).status).toBe(202);
  },
  unauthenticated: async () => {
    expect((await create(s, { headers: {} })).status).toBe(401);
  },
  otherWorkspace: async () => {
    // Un membre d'un autre espace qui vise CET espace : 404, jamais 403.
    expect((await create(s, s.stranger)).status).toBe(404);
  },
  forbiddenRole: async () => {
    const res = await create(s, s.viewer);
    expect(res.status).toBe(403);
    expect((await problem(res)).code).toBe('role_insufficient');
  },
  invalidBody: async () => {
    for (const bad of [
      {},
      body({ count: 0 }),
      body({ count: 7 }),
      body({ level: 'ultra' }),
      body({ capability: 'c99' }),
      body({ credits: 1 }), // aucun montant ne vient du navigateur
      body({ cost_usd: 0.0001 }),
    ]) {
      expect((await create(s, s.owner, bad)).status).toBe(400);
    }
    expect((await create(s, s.owner, body(), null)).status).toBe(400); // Idempotency-Key absente
    expect((await create(s, s.owner, body(), 'pas-un-uuid')).status).toBe(400);
  },
  extra: {
    'EC-CRED-02 même Idempotency-Key, même corps : même génération, une seule réservation ; autre corps : 409 idempotency_key_reused':
      async () => {
        const key = randomUUID();
        const before = await balance(s.workspace.id);
        const first = await create(s, s.owner, body({ count: 2 }), key);
        const again = await create(s, s.owner, body({ count: 2 }), key);
        expect(first.status).toBe(202);
        expect(again.status).toBe(202);
        expect((await view(again)).id).toBe((await view(first)).id);
        expect(await balance(s.workspace.id)).toBe(before - 8);
        const other = await create(s, s.owner, body({ count: 3 }), key);
        expect(other.status).toBe(409);
        expect((await problem(other)).code).toBe('idempotency_key_reused');
        expect(await balance(s.workspace.id)).toBe(before - 8);
      },
    'EC-CRED-01 solde insuffisant : 402, rien n’est écrit ni envoyé': async () => {
      const poor = await seedWorkspace();
      await fund(poor.workspace.id, 3);
      const before = await balance(poor.workspace.id);
      const res = await create(poor, poor.owner, body({ count: 1 }));
      expect(res.status).toBe(402);
      expect((await problem(res)).code).toBe('insufficient_credits');
      expect(await balance(poor.workspace.id)).toBe(before);
      const jobs = await svc
        .from('generation_jobs')
        .select('id')
        .eq('workspace_id', poor.workspace.id);
      expect(jobs.data).toEqual([]);
    },
    'EC-CRED-01 deux créations au même instant, crédits pour une seule : une passe, une refusée, solde exact':
      async () => {
        const two = await seedWorkspace();
        await fund(two.workspace.id, 4);
        const before = await balance(two.workspace.id);
        const results = await Promise.all([create(two, two.owner), create(two, two.owner)]);
        expect(results.map((r) => r.status).sort()).toEqual([202, 402]);
        expect(await balance(two.workspace.id)).toBe(before - 4);
        const jobs = await svc
          .from('generation_jobs')
          .select('id')
          .eq('workspace_id', two.workspace.id);
        expect(jobs.data?.length).toBe(1);
      },
    'référence hors de l’espace : 400 validation_failed, rien n’est réservé': async () => {
      const before = await balance(s.workspace.id);
      const res = await create(s, s.owner, body({ reference_paths: [`${randomUUID()}/x.png`] }));
      expect(res.status).toBe(400);
      expect(await balance(s.workspace.id)).toBe(before);
    },
  },
});

describeRoute('getGeneration', {
  success: async () => {
    const id = await created(s);
    const res = await read(s, s.viewer, id); // tout membre lit
    expect(res.status).toBe(200);
    expect(await view(res)).toMatchObject({ id, status: 'queued', eta_seconds: 30, visuals: [] });
  },
  unauthenticated: async () => {
    const id = await created(s);
    expect((await read(s, { headers: {} }, id)).status).toBe(401);
  },
  otherWorkspace: async () => {
    const id = await created(s);
    expect((await read(s, s.stranger, id)).status).toBe(404);
    // Un identifiant de génération d'un autre espace, lu depuis CET espace : 404.
    const other = await seedWorkspace();
    await fund(other.workspace.id, 10);
    const foreign = await created(other);
    expect((await read(s, s.owner, foreign)).status).toBe(404);
  },
  forbiddenRole: na('lecture ouverte à tout membre de l’espace, lecteur compris'),
  invalidBody: na('route de lecture sans corps ; un identifiant mal formé est testé ci-dessous'),
  extra: {
    'identifiant mal formé : 400': async () => {
      expect((await read(s, s.owner, 'pas-un-uuid')).status).toBe(400);
    },
  },
});

describeRoute('cancelGeneration', {
  success: async () => {
    const before = await balance(s.workspace.id);
    const id = await created(s, body({ count: 2 }));
    expect(await balance(s.workspace.id)).toBe(before - 8);
    const res = await cancel(s, s.owner, id);
    expect(res.status).toBe(200);
    expect(await view(res)).toMatchObject({ status: 'canceled', credits_refunded: 8 });
    expect(await balance(s.workspace.id)).toBe(before);
    // Les requêtes sont annulées chez le (faux) fournisseur ; une seconde annulation ne rend rien de plus.
    const sentIds = (await attemptsOf(s, id)).map((a) => a.id);
    expect(
      fakeFal()
        .received()
        .filter((r) => sentIds.includes(r.attemptId))
        .every((r) => r.state === 'canceled'),
    ).toBe(true);
    expect((await cancel(s, s.owner, id)).status).toBe(200);
    expect(await balance(s.workspace.id)).toBe(before);
  },
  unauthenticated: async () => {
    const id = await created(s);
    expect((await cancel(s, { headers: {} }, id)).status).toBe(401);
  },
  otherWorkspace: async () => {
    const id = await created(s);
    expect((await cancel(s, s.stranger, id)).status).toBe(404);
    expect((await jobRow(id))?.status).toBe('queued');
  },
  forbiddenRole: async () => {
    const id = await created(s);
    expect((await cancel(s, s.viewer, id)).status).toBe(403);
    expect((await jobRow(id))?.status).toBe('queued');
  },
  invalidBody: na('route sans corps ; identifiant mal formé testé ci-dessous'),
  extra: {
    'EC-CRED-08 le fournisseur a commencé : 409, rien n’est rendu, aucune annulation envoyée':
      async () => {
        const before = await balance(s.workspace.id);
        const id = await created(s);
        const [attempt] = await attemptsOf(s, id);
        const request = fakeFal()
          .received()
          .find((r) => r.attemptId === attempt?.id);
        if (request === undefined) throw new Error('requête absente');
        fakeFal().start(request.requestId);
        const res = await cancel(s, s.owner, id);
        expect(res.status).toBe(409);
        expect((await problem(res)).code).toBe('conflict');
        expect(fakeFal().request(request.requestId)?.state).toBe('running');
        expect(await balance(s.workspace.id)).toBe(before - 4);
        expect((await jobRow(id))?.status).toBe('queued');
      },
    'identifiant mal formé : 400': async () => {
      expect((await cancel(s, s.owner, 'pas-un-uuid')).status).toBe(400);
    },
  },
});

describe('cycle complet : de la route au visuel copié (TR-DON-04, EC-CRED-03, EC-CRED-06)', () => {
  it('TR-DON-04 deux visuels livrés : fichiers dans le stockage privé, lisibles par l’espace, illisibles par un autre', async () => {
    const before = await balance(s.workspace.id);
    const id = await created(s, body({ count: 2 }));
    const attempts = await attemptsOf(s, id);
    for (const a of attempts) expect((await finish(a.id)).status).toBe(200);

    const job = await jobRow(id);
    expect(job).toMatchObject({ status: 'completed' });
    expect(await balance(s.workspace.id)).toBe(before - 8);
    const visuals = await visualRows(id);
    expect(visuals).toHaveLength(2);
    for (const v of visuals) {
      const path = v.scene_path ?? '';
      expect(path.startsWith(`${s.workspace.id}/${id}/`)).toBe(true);
      // Le fichier est VRAIMENT dans le stockage privé : l'espace le lit, un autre espace non.
      const mine = await s.owner.db.storage.from('visuals').download(path);
      expect(mine.error).toBeNull();
      expect(
        new Uint8Array(await (mine.data?.arrayBuffer() ?? Promise.resolve(new ArrayBuffer(0))))[0],
      ).toBe(0x89);
      const theirs = await s.stranger.db.storage.from('visuals').download(path);
      expect(theirs.error).not.toBeNull();
      expect(theirs.data).toBeNull();
    }
    // La vue rend des adresses signées qui fonctionnent.
    const v = await view(await read(s, s.owner, id));
    expect(v.status).toBe('completed');
    expect(v.visuals).toHaveLength(2);
    const url = v.visuals[0]?.formats.scene ?? '';
    const file = await fetch(url);
    expect(file.status).toBe(200);
    expect(new Uint8Array(await file.arrayBuffer())[0]).toBe(0x89);
  });

  it('EC-CRED-06 deux livraisons du même résultat : 200 les deux fois, un seul visuel, un seul coût', async () => {
    const id = await created(s);
    const [attempt] = await attemptsOf(s, id);
    if (attempt === undefined) throw new Error('tentative absente');
    const request = fakeFal()
      .received()
      .find((r) => r.attemptId === attempt.id);
    if (request === undefined) throw new Error('requête absente');
    fakeFal().succeed(request.requestId);
    const hook = fakeFal().buildWebhook(request.requestId);
    expect((await webhook('fal', hook, attempt.id)).status).toBe(200);
    const second = await webhook('fal', hook, attempt.id);
    expect(second.status).toBe(200);
    expect(await visualRows(id)).toHaveLength(1);
    const after = (await attemptsOf(s, id))[0];
    expect(after?.state).toBe('done');
    expect(after?.costUsd).toBeCloseTo(0.01, 6);
    expect((await jobRow(id))?.status).toBe('completed');
  });

  it('EC-CRED-03 un visuel livré sur deux : partial, crédits rendus au prorata, un seul visuel', async () => {
    const before = await balance(s.workspace.id);
    const id = await created(s, body({ count: 2 }));
    const [a, b] = await attemptsOf(s, id);
    expect((await finish(a?.id ?? '')).status).toBe(200);
    expect((await finish(b?.id ?? '', 'fail')).status).toBe(200);
    expect(await jobRow(id)).toMatchObject({ status: 'partial' });
    expect(await visualRows(id)).toHaveLength(1);
    expect(await balance(s.workspace.id)).toBe(before - 4);
  });

  it('une tâche non mise en file ne fait pas échouer la réponse : 202, envoi laissé à la reprise', async () => {
    const { overrideMedia } = await import('./services');
    overrideMedia({
      jobs: { enqueue: () => Promise.reject(new Error('file indisponible')) },
    });
    try {
      const res = await create(s, s.owner);
      expect(res.status).toBe(202);
      const v = await view(res);
      expect((await attemptsOf(s, v.id)).map((a) => a.state)).toEqual(['prepared']);
      expect(
        fakeFal()
          .received()
          .some((r) => r.attemptId === v.id),
      ).toBe(false);
    } finally {
      overrideMedia(undefined);
    }
  });
});

describeRoute('providerWebhook', {
  success: async () => {
    const id = await created(s);
    const [attempt] = await attemptsOf(s, id);
    expect((await finish(attempt?.id ?? '')).status).toBe(200);
    expect((await jobRow(id))?.status).toBe('completed');
  },
  unauthenticated: async () => {
    const id = await created(s);
    const [attempt] = await attemptsOf(s, id);
    const request = fakeFal()
      .received()
      .find((r) => r.attemptId === attempt?.id);
    if (request === undefined) throw new Error('requête absente');
    fakeFal().succeed(request.requestId);
    const hook = fakeFal().buildWebhook(request.requestId);
    // Signature fausse, absente, ou corps modifié : 401, rien n'est enregistré.
    const forged = new Headers(hook.headers);
    forged.set('x-fal-webhook-signature', 'ab'.repeat(64));
    expect((await webhook('fal', hook, attempt?.id, { headers: forged })).status).toBe(401);
    const none = new Headers(hook.headers);
    none.delete('x-fal-webhook-signature');
    expect((await webhook('fal', hook, attempt?.id, { headers: none })).status).toBe(401);
    expect(
      (await webhook('fal', hook, attempt?.id, { rawBody: hook.rawBody.replace('OK', 'ERROR') }))
        .status,
    ).toBe(401);
    const hfHook = { headers: new Headers({ 'content-type': 'application/json' }), rawBody: '{}' };
    expect((await webhook('higgsfield', hfHook, attempt?.id)).status).toBe(401);
    expect((await attemptsOf(s, id))[0]?.state).toBe('sent');
    expect(await visualRows(id)).toHaveLength(0);
  },
  otherWorkspace: na('route de fournisseur, sans espace ni session : la signature fait foi'),
  forbiddenRole: na('route de fournisseur, sans rôle : la signature fait foi'),
  invalidBody: async () => {
    // Corps SIGNÉ mais illisible : ignoré avec 200 (comme Meta), jamais une erreur qui ferait réessayer le fournisseur.
    const fake = fakeFal();
    const id = await created(s);
    const [attempt] = await attemptsOf(s, id);
    const request = fake.received().find((r) => r.attemptId === attempt?.id);
    if (request === undefined) throw new Error('requête absente');
    fake.succeed(request.requestId);
    const hook = fake.buildWebhook(request.requestId);
    const garbage = JSON.stringify({ inconnu: true });
    const res = await webhook('fal', hook, attempt?.id, { rawBody: garbage });
    // Le corps a changé : la signature ne correspond plus (401). Un corps illisible mais bien signé est couvert par les tests unitaires.
    expect(res.status).toBe(401);
  },
  extra: {
    'EC-CRED-05 tentative inconnue : 404 chez fal, 503 chez Higgsfield, rien n’est enregistré':
      async () => {
        for (const [provider, fake, expected] of [
          ['fal', fakeFal(), 404],
          ['higgsfield', fakeHiggsfield(), 503],
        ] as const) {
          const unknown = randomUUID();
          const out = await fake.submit({
            endpoint: 'fal-ai/inconnu',
            input: {},
            webhookUrl: `https://app.pubeka.test/api/v1/webhooks/${provider}?attempt=${unknown}`,
            attemptId: unknown,
          });
          if (out.kind !== 'accepted') throw new Error('envoi du faux refusé');
          fake.succeed(out.requestId);
          const res = await webhook(provider, fake.buildWebhook(out.requestId), unknown);
          expect(res.status).toBe(expected);
        }
      },
    'byteplus, resend et un fournisseur inconnu : 404': async () => {
      for (const provider of ['byteplus', 'resend', 'saspay-x']) {
        const hook = { headers: new Headers(), rawBody: '{}' };
        expect((await webhook(provider, hook)).status).toBe(404);
      }
    },
    'TR-MED-10 envoi ambigu : le webhook retrouve la tentative par l’adresse, rattache l’identifiant, le visuel est livré':
      async () => {
        fakeFal().script({ kind: 'ambiguous', reason: 'timeout', received: true });
        const id = await created(s);
        const [attempt] = await attemptsOf(s, id);
        expect(attempt?.state).toBe('ambiguous');
        expect(attempt?.requestId).toBeNull();
        const request = fakeFal()
          .received()
          .find((r) => r.attemptId === attempt?.id);
        if (request === undefined) throw new Error('requête absente');
        fakeFal().succeed(request.requestId);
        const res = await webhook('fal', fakeFal().buildWebhook(request.requestId), attempt?.id);
        expect(res.status).toBe(200);
        expect((await jobRow(id))?.status).toBe('completed');
        expect(
          fakeFal()
            .received()
            .filter((r) => r.attemptId === attempt?.id),
        ).toHaveLength(1);
      },
    'EC-CRED-06 un identifiant de requête appartient à une seule tentative : l’adresse d’une autre tentative n’y change rien':
      async () => {
        const id = await created(s, body({ count: 2 }));
        const [a, b] = await attemptsOf(s, id);
        const request = fakeFal()
          .received()
          .find((r) => r.attemptId === a?.id);
        if (request === undefined) throw new Error('requête absente');
        fakeFal().succeed(request.requestId);
        // Le corps signé nomme la tentative A ; l'adresse prétend B : le corps signé fait foi.
        expect(
          (await webhook('fal', fakeFal().buildWebhook(request.requestId), b?.id)).status,
        ).toBe(200);
        const after = await attemptsOf(s, id);
        expect(after.find((x) => x.id === a?.id)?.state).toBe('done');
        expect(after.find((x) => x.id === b?.id)?.state).toBe('sent');
      },
  },
});

it('la route statique webhooks/meta reste prioritaire sur webhooks/[provider]', async () => {
  const { existsSync } = await import('node:fs');
  expect(existsSync(new URL('../webhooks/meta/route.ts', import.meta.url))).toBe(true);
  expect(existsSync(new URL('../webhooks/[provider]/route.ts', import.meta.url))).toBe(true);
});
