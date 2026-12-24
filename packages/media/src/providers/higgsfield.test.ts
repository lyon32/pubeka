import { describe, expect, it } from 'vitest';
import { scriptedFetch, timeoutError } from './client-test-helpers';
import { createHiggsfieldClient } from './higgsfield';

const ARGS = {
  endpoint: 'higgsfield-ai/soul/v2/standard',
  input: { prompt: 'Editorial portrait in soft daylight' },
  webhookUrl:
    'https://app.pubeka.com/api/v1/webhooks/higgsfield?attempt=3d1f0c7e-0000-4000-8000-000000000002',
  attemptId: '3d1f0c7e-0000-4000-8000-000000000002',
};
const ID = 'd7e6c0f3-6699-4f6c-bb45-2ad7fd9158ff';
const REF = { requestId: ID, endpoint: ARGS.endpoint };
const CREDS = 'key-id-test:key-secret-test';

function client(fetchFn: typeof fetch) {
  return createHiggsfieldClient({ credentials: CREDS, fetch: fetchFn });
}

describe('client Higgsfield · envoi (TR-MED-10)', () => {
  it('TR-MED-10 envoie sur api.higgsfield.ai avec webhook et clé d’idempotence = la tentative', async () => {
    const s = scriptedFetch(
      Response.json({
        status: 'queued',
        request_id: ID,
        status_url: 'x',
        cancel_url: 'y',
        expires_after: 604800,
      }),
    );
    expect(await client(s.fetch).submit(ARGS)).toEqual({ kind: 'accepted', requestId: ID });
    const [req] = s.seen;
    expect(req?.method).toBe('POST');
    expect(req?.url).toBe(
      `https://api.higgsfield.ai/higgsfield-ai/soul/v2/standard?hf_webhook=${encodeURIComponent(ARGS.webhookUrl)}`,
    );
    expect(req?.headers.get('authorization')).toBe(`Key ${CREDS}`);
    expect(req?.headers.get('idempotency-key')).toBe(ARGS.attemptId);
    expect(JSON.parse(req?.body ?? '{}')).toEqual(ARGS.input);
  });

  it('TR-MED-10 un 4xx est un refus certain (403 solde, 422 clé réutilisée, 429 file pleine)', async () => {
    for (const status of [400, 401, 403, 404, 422, 423, 429]) {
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

  it('TR-MED-10 délai, réseau, 5xx ou réponse illisible sont ambigus : un seul envoi, jamais de relance', async () => {
    const cases: [Response | Error, string][] = [
      [timeoutError(), 'timeout'],
      [new TypeError('fetch failed'), 'network'],
      [new Response('', { status: 500 }), 'server_error'],
      [new Response('', { status: 503 }), 'server_error'],
      [new Response('ok mais pas du json', { status: 200 }), 'unreadable'],
      [Response.json({ status: 'queued' }), 'unreadable'],
    ];
    for (const [reply, reason] of cases) {
      const s = scriptedFetch(reply);
      expect(await client(s.fetch).submit(ARGS)).toEqual({ kind: 'ambiguous', reason });
      expect(s.seen).toHaveLength(1);
    }
  });

  it('refuse un endpoint qui sortirait du domaine', async () => {
    const s = scriptedFetch();
    await expect(
      client(s.fetch).submit({ ...ARGS, endpoint: 'https://evil.example/x' }),
    ).rejects.toThrow('endpoint invalide');
    expect(s.seen).toHaveLength(0);
  });

  it('SECURITY aucun identifiant ni secret dans l’issue', async () => {
    const s = scriptedFetch(new Error(`échec avec ${CREDS}`));
    expect(JSON.stringify(await client(s.fetch).submit(ARGS))).not.toContain('key-secret-test');
  });
});

describe('client Higgsfield · statut', () => {
  const url = `https://api.higgsfield.ai/requests/${ID}/status`;

  it('queued et in_progress', async () => {
    const s = scriptedFetch(
      Response.json({ status: 'queued', request_id: ID }),
      Response.json({ status: 'in_progress', request_id: ID }),
    );
    const c = client(s.fetch);
    expect(await c.getStatus(REF)).toEqual({
      kind: 'status',
      status: { state: 'queued', position: null },
    });
    expect(await c.getStatus(REF)).toEqual({ kind: 'status', status: { state: 'running' } });
    expect(s.seen[0]?.url).toBe(url);
    expect(s.seen[0]?.headers.get('authorization')).toBe(`Key ${CREDS}`);
  });

  it('completed avec images, puis avec vidéo', async () => {
    const s = scriptedFetch(
      Response.json({
        status: 'completed',
        request_id: ID,
        images: [
          { url: 'https://cdn.example.com/image-1.jpg' },
          { url: 'https://cdn.example.com/image-2.jpg' },
        ],
      }),
      Response.json({
        status: 'completed',
        request_id: ID,
        video: { url: 'https://cdn.example.com/video.mp4' },
      }),
    );
    const c = client(s.fetch);
    expect(await c.getStatus(REF)).toEqual({
      kind: 'status',
      status: {
        state: 'finished',
        result: {
          kind: 'succeeded',
          files: [
            { url: 'https://cdn.example.com/image-1.jpg', contentType: null },
            { url: 'https://cdn.example.com/image-2.jpg', contentType: null },
          ],
        },
      },
    });
    expect(await c.getStatus(REF)).toEqual({
      kind: 'status',
      status: {
        state: 'finished',
        result: {
          kind: 'succeeded',
          files: [{ url: 'https://cdn.example.com/video.mp4', contentType: null }],
        },
      },
    });
  });

  it('EC-CRED-04 nsfw est nsfw ; failed est failed sans le texte du fournisseur ; canceled', async () => {
    const s = scriptedFetch(
      Response.json({ status: 'nsfw', request_id: ID }),
      Response.json({ status: 'failed', request_id: ID, error: 'Generation failed' }),
      Response.json({ status: 'canceled', request_id: ID }),
    );
    const c = client(s.fetch);
    expect(await c.getStatus(REF)).toEqual({
      kind: 'status',
      status: { state: 'finished', result: { kind: 'nsfw' } },
    });
    const failed = await c.getStatus(REF);
    expect(failed).toEqual({
      kind: 'status',
      status: { state: 'finished', result: { kind: 'failed' } },
    });
    expect(JSON.stringify(failed)).not.toContain('Generation failed');
    expect(await c.getStatus(REF)).toEqual({ kind: 'status', status: { state: 'canceled' } });
  });

  it('404 = inconnue ; 5xx, délai ou JSON étranger = lecture impossible', async () => {
    expect(
      await client(scriptedFetch(Response.json({ detail: 'x' }, { status: 404 })).fetch).getStatus(
        REF,
      ),
    ).toEqual({ kind: 'status', status: { state: 'unknown' } });
    for (const reply of [
      new Response('', { status: 500 }),
      timeoutError(),
      Response.json({ status: 'bizarre' }),
    ]) {
      expect(await client(scriptedFetch(reply).fetch).getStatus(REF)).toEqual({
        kind: 'lookup_failed',
      });
    }
  });
});

describe('client Higgsfield · annulation (EC-CRED-08)', () => {
  it('202 = annulée ; POST sur /requests/{id}/cancel', async () => {
    const s = scriptedFetch(new Response(null, { status: 202 }));
    expect(await client(s.fetch).cancel(REF)).toEqual({ kind: 'canceled' });
    expect(s.seen[0]?.method).toBe('POST');
    expect(s.seen[0]?.url).toBe(`https://api.higgsfield.ai/requests/${ID}/cancel`);
  });

  it('EC-CRED-08 400 (traitement commencé) = déjà commencée ; 404 = inconnue ; panne = échec', async () => {
    expect(
      await client(scriptedFetch(Response.json({ detail: 'x' }, { status: 400 })).fetch).cancel(
        REF,
      ),
    ).toEqual({ kind: 'already_started' });
    expect(
      await client(scriptedFetch(Response.json({ detail: 'x' }, { status: 404 })).fetch).cancel(
        REF,
      ),
    ).toEqual({ kind: 'unknown' });
    expect(
      await client(scriptedFetch(new Response('', { status: 500 })).fetch).cancel(REF),
    ).toEqual({ kind: 'failed' });
  });
});
