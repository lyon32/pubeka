import { describe, expect, it } from 'vitest';
import { scriptedFetch, timeoutError } from './client-test-helpers';
import { createFalClient, FAL_FILE_EXPIRATION_S } from './fal';
import { ProviderConfigError } from './types';

const ARGS = {
  endpoint: 'fal-ai/flux/dev',
  input: { prompt: 'a cat' },
  webhookUrl:
    'https://app.pubeka.com/api/v1/webhooks/fal?attempt=3d1f0c7e-0000-4000-8000-000000000001',
  attemptId: '3d1f0c7e-0000-4000-8000-000000000001',
};
const REF = { requestId: '764cabcf-b745-4b3e-ae38-1200304cf45b', endpoint: 'fal-ai/flux/dev' };
const KEY = 'fal-test-key-not-real:secret-part';

function client(fetchFn: typeof fetch) {
  return createFalClient({ apiKey: KEY, fetch: fetchFn });
}

describe('client fal · envoi (TR-MED-10)', () => {
  it('TR-MED-10 envoie sur queue.fal.run avec le webhook, sans relance fal ni fichier public durable', async () => {
    const s = scriptedFetch(
      Response.json({ request_id: REF.requestId, status_url: 'x', cancel_url: 'y' }),
    );
    const out = await client(s.fetch).submit(ARGS);
    expect(out).toEqual({ kind: 'accepted', requestId: REF.requestId });
    const [req] = s.seen;
    expect(req?.method).toBe('POST');
    expect(req?.url).toBe(
      `https://queue.fal.run/fal-ai/flux/dev?fal_webhook=${encodeURIComponent(ARGS.webhookUrl)}`,
    );
    expect(req?.headers.get('authorization')).toBe(`Key ${KEY}`);
    expect(req?.headers.get('x-fal-no-retry')).toBe('1');
    expect(JSON.parse(req?.headers.get('x-fal-object-lifecycle-preference') ?? '{}')).toEqual({
      expiration_duration_seconds: FAL_FILE_EXPIRATION_S,
    });
    expect(JSON.parse(req?.body ?? '{}')).toEqual({ prompt: 'a cat' });
  });

  it('S22 sans webhook (détourage lu par son statut), l’adresse ne porte pas fal_webhook', async () => {
    const s = scriptedFetch(Response.json({ request_id: REF.requestId }));
    const withoutWebhook = {
      endpoint: ARGS.endpoint,
      input: ARGS.input,
      attemptId: ARGS.attemptId,
    };
    expect(await client(s.fetch).submit(withoutWebhook)).toEqual({
      kind: 'accepted',
      requestId: REF.requestId,
    });
    expect(s.seen[0]?.url).toBe('https://queue.fal.run/fal-ai/flux/dev');
  });

  it('TR-PRF-07 la position de la réponse d’envoi remonte (0 = prochaine place)', async () => {
    for (const position of [0, 3]) {
      const s = scriptedFetch(
        Response.json({ request_id: REF.requestId, queue_position: position }),
      );
      expect(await client(s.fetch).submit(ARGS)).toEqual({
        kind: 'accepted',
        requestId: REF.requestId,
        queuePosition: position,
      });
    }
  });

  it('TR-PRF-07 sans position, l’envoi reste accepté et ne porte aucune position', async () => {
    const s = scriptedFetch(Response.json({ request_id: REF.requestId }));
    const out = await client(s.fetch).submit(ARGS);
    expect(out).toEqual({ kind: 'accepted', requestId: REF.requestId });
    expect(out).not.toHaveProperty('queuePosition');
  });

  it('TR-PRF-07 une position invalide est ignorée : l’envoi payant reste accepté, jamais ambigu', async () => {
    for (const bad of [-1, 1.5, '2', null, {}]) {
      const s = scriptedFetch(Response.json({ request_id: REF.requestId, queue_position: bad }));
      const out = await client(s.fetch).submit(ARGS);
      expect(out).toEqual({ kind: 'accepted', requestId: REF.requestId });
      expect(out).not.toHaveProperty('queuePosition');
    }
  });

  it('TR-MED-10 un 4xx est un refus certain', async () => {
    for (const status of [400, 401, 403, 422, 429]) {
      const s = scriptedFetch(Response.json({ detail: 'texte du fournisseur' }, { status }));
      expect(await client(s.fetch).submit(ARGS)).toEqual({ kind: 'rejected', httpStatus: status });
    }
  });

  it('TR-MED-10 408 (délai côté fournisseur) est ambigu, pas un refus', async () => {
    const s = scriptedFetch(new Response('', { status: 408 }));
    expect(await client(s.fetch).submit(ARGS)).toEqual({
      kind: 'ambiguous',
      reason: 'server_error',
    });
  });

  it('TR-MED-10 délai, réseau, 5xx, 3xx ou réponse illisible sont ambigus et jamais renvoyés', async () => {
    const cases: [Response | Error, string][] = [
      [timeoutError(), 'timeout'],
      [new TypeError('fetch failed'), 'network'],
      [new Response('boom', { status: 500 }), 'server_error'],
      [new Response('', { status: 503 }), 'server_error'],
      [
        new Response(null, { status: 302, headers: { location: 'https://evil.example' } }),
        'server_error',
      ],
      [new Response('<html>', { status: 200 }), 'unreadable'],
      [Response.json({ no_id: true }), 'unreadable'],
    ];
    for (const [reply, reason] of cases) {
      const s = scriptedFetch(reply);
      expect(await client(s.fetch).submit(ARGS)).toEqual({ kind: 'ambiguous', reason });
      expect(s.seen).toHaveLength(1);
    }
  });

  it('refuse un endpoint qui sortirait du domaine', async () => {
    const s = scriptedFetch();
    await expect(client(s.fetch).submit({ ...ARGS, endpoint: '../evil/x' })).rejects.toThrow(
      'endpoint invalide',
    );
    await expect(client(s.fetch).submit({ ...ARGS, endpoint: 'a@evil.com/x' })).rejects.toThrow(
      'endpoint invalide',
    );
    await expect(client(s.fetch).submit({ ...ARGS, endpoint: '../evil/x' })).rejects.toBeInstanceOf(
      ProviderConfigError,
    );
    expect(s.seen).toHaveLength(0);
  });

  it('SECURITY aucune clé ni message du fournisseur dans les erreurs', async () => {
    const s = scriptedFetch(new Error(`échec avec ${KEY}`));
    const out = await client(s.fetch).submit(ARGS);
    expect(JSON.stringify(out)).not.toContain(KEY);
  });
});

describe('client fal · statut', () => {
  it('lit la file avec sa position', async () => {
    const s = scriptedFetch(
      Response.json({ status: 'IN_QUEUE', request_id: REF.requestId, queue_position: 2 }),
    );
    expect(await client(s.fetch).getStatus(REF)).toEqual({
      kind: 'status',
      status: { state: 'queued', position: 2 },
    });
    expect(s.seen[0]?.url).toBe(
      `https://queue.fal.run/fal-ai/flux/requests/${REF.requestId}/status`,
    );
    expect(s.seen[0]?.method).toBe('GET');
  });

  it('IN_PROGRESS devient running', async () => {
    const s = scriptedFetch(
      Response.json({ status: 'IN_PROGRESS', request_id: REF.requestId, logs: [] }),
    );
    expect(await client(s.fetch).getStatus(REF)).toEqual({
      kind: 'status',
      status: { state: 'running' },
    });
  });

  it('COMPLETED lit ensuite le résultat', async () => {
    const s = scriptedFetch(
      Response.json({
        status: 'COMPLETED',
        request_id: REF.requestId,
        metrics: { inference_time: 3.4 },
      }),
      Response.json({ images: [{ url: 'https://v3.fal.media/a.png', content_type: 'image/png' }] }),
    );
    expect(await client(s.fetch).getStatus(REF)).toEqual({
      kind: 'status',
      status: {
        state: 'finished',
        result: {
          kind: 'succeeded',
          files: [{ url: 'https://v3.fal.media/a.png', contentType: 'image/png' }],
        },
      },
    });
    expect(s.seen[1]?.url).toBe(`https://queue.fal.run/fal-ai/flux/requests/${REF.requestId}`);
  });

  it('COMPLETED avec erreur est un échec neutre, sans lire le résultat', async () => {
    const s = scriptedFetch(Response.json({ status: 'COMPLETED', error: 'secret du fournisseur' }));
    const out = await client(s.fetch).getStatus(REF);
    expect(out).toEqual({
      kind: 'status',
      status: { state: 'finished', result: { kind: 'failed' } },
    });
    expect(s.seen).toHaveLength(1);
  });

  it('EC-CRED-04 un résultat refusé par la politique de contenu est nsfw', async () => {
    const s = scriptedFetch(
      Response.json({ status: 'COMPLETED' }),
      Response.json(
        { detail: [{ type: 'content_policy_violation', msg: 'x', loc: ['body'] }] },
        { status: 422 },
      ),
    );
    expect(await client(s.fetch).getStatus(REF)).toEqual({
      kind: 'status',
      status: { state: 'finished', result: { kind: 'nsfw' } },
    });
  });

  it('404 = inconnue ; panne, délai ou réponse illisible = lecture impossible', async () => {
    expect(
      await client(
        scriptedFetch(Response.json({ status: 'NOT_FOUND' }, { status: 404 })).fetch,
      ).getStatus(REF),
    ).toEqual({
      kind: 'status',
      status: { state: 'unknown' },
    });
    for (const reply of [
      timeoutError(),
      new Response('', { status: 502 }),
      new Response('<html>'),
    ]) {
      expect(await client(scriptedFetch(reply).fetch).getStatus(REF)).toEqual({
        kind: 'lookup_failed',
      });
    }
  });

  it('un identifiant de requête piégé n’atteint jamais une URL', async () => {
    const s = scriptedFetch();
    expect(await client(s.fetch).getStatus({ ...REF, requestId: '../../x' })).toEqual({
      kind: 'lookup_failed',
    });
    expect(s.seen).toHaveLength(0);
  });
});

describe('client fal · annulation (EC-CRED-08)', () => {
  it('200 = annulée ; PUT sur le chemin owner/app', async () => {
    const s = scriptedFetch(Response.json({ status: 'OK' }));
    expect(await client(s.fetch).cancel(REF)).toEqual({ kind: 'canceled' });
    expect(s.seen[0]?.method).toBe('PUT');
    expect(s.seen[0]?.url).toBe(
      `https://queue.fal.run/fal-ai/flux/requests/${REF.requestId}/cancel`,
    );
  });

  it('EC-CRED-08 202 (déjà commencée) et 400 (déjà finie) = déjà commencée', async () => {
    expect(
      await client(
        scriptedFetch(Response.json({ status: 'CANCELLATION_REQUESTED' }, { status: 202 })).fetch,
      ).cancel(REF),
    ).toEqual({ kind: 'already_started' });
    expect(
      await client(
        scriptedFetch(Response.json({ status: 'ALREADY_COMPLETED' }, { status: 400 })).fetch,
      ).cancel(REF),
    ).toEqual({ kind: 'already_started' });
  });

  it('404 = inconnue ; panne ou délai = échec, sans relance', async () => {
    expect(
      await client(
        scriptedFetch(Response.json({ status: 'NOT_FOUND' }, { status: 404 })).fetch,
      ).cancel(REF),
    ).toEqual({ kind: 'unknown' });
    const s = scriptedFetch(timeoutError());
    expect(await client(s.fetch).cancel(REF)).toEqual({ kind: 'failed' });
    expect(s.seen).toHaveLength(1);
  });
});
