// Appel HTTP des clients : aucune redirection suivie, lecture du corps bornée EN FLUX (jamais tout en mémoire).
import { describe, expect, it } from 'vitest';
import { scriptedFetch } from './client-test-helpers';
import { createHttp, MAX_BODY_BYTES } from './http';

const INIT = { method: 'POST', headers: {}, body: '{}' } as const;

describe('createHttp', () => {
  it('TR-MED-10 ne suit jamais une redirection : `redirect: manual`, une seule requête, résultat ambigu', async () => {
    const s = scriptedFetch(
      new Response(null, { status: 307, headers: { location: 'https://autre.example/x' } }),
    );
    const res = await createHttp(s.fetch)('https://queue.fal.run/fal-ai/x', INIT);
    expect(s.seen).toHaveLength(1);
    expect(s.seen[0]?.redirect).toBe('manual');
    expect(res).toMatchObject({ kind: 'response', status: 307 });
  });

  it('lit le corps en flux et s’arrête à la limite : le reste n’est jamais tiré ni gardé', async () => {
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const s = scriptedFetch(new Response(body, { status: 200 }));
    const res = await createHttp(s.fetch)('https://queue.fal.run/fal-ai/x', INIT);
    expect(res).toEqual({ kind: 'response', status: 200, json: undefined });
    expect(cancelled).toBe(true);
    expect(pulled * chunk.length).toBeLessThanOrEqual(MAX_BODY_BYTES + 2 * chunk.length);
  });

  it('un corps JSON normal est lu en entier', async () => {
    const s = scriptedFetch(Response.json({ request_id: 'abc' }));
    expect(await createHttp(s.fetch)('https://queue.fal.run/x', INIT)).toEqual({
      kind: 'response',
      status: 200,
      json: { request_id: 'abc' },
    });
  });
});
