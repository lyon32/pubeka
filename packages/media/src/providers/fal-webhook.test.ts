import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createFalWebhookVerifier, FAL_JWKS_URL } from './fal-webhook';

const BODY = '{"request_id":"r1","status":"OK","payload":{"images":[]}}';
const TS = 1_800_000_000;
const NOW = new Date(TS * 1000);

function keypair(): { priv: KeyObject; x: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  if (typeof jwk.x !== 'string') throw new Error('jwk sans x');
  return { priv: privateKey, x: jwk.x };
}

function signed(priv: KeyObject, over: { ts?: number; body?: string } = {}): Headers {
  const ts = over.ts ?? TS;
  const body = over.body ?? BODY;
  const message = [
    'req-1',
    'user-1',
    String(ts),
    createHash('sha256').update(body).digest('hex'),
  ].join('\n');
  return new Headers({
    'x-fal-webhook-request-id': 'req-1',
    'x-fal-webhook-user-id': 'user-1',
    'x-fal-webhook-timestamp': String(ts),
    'x-fal-webhook-signature': sign(null, Buffer.from(message), priv).toString('hex'),
  });
}

function jwksFetch(keys: string[]): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fn: typeof fetch = (input) => {
    calls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return Promise.resolve(
      Response.json({ keys: keys.map((x) => ({ kty: 'OKP', crv: 'Ed25519', x })) }),
    );
  };
  return { fetch: fn, calls };
}

describe('fal · signature ED25519 (TR-SEC-04)', () => {
  it('TR-SEC-04 accepte une signature valide', async () => {
    const k = keypair();
    const { fetch: f, calls } = jwksFetch([k.x]);
    const v = createFalWebhookVerifier({ fetch: f, now: () => NOW });
    expect(await v.verify({ headers: signed(k.priv), rawBody: BODY })).toEqual({ ok: true });
    expect(calls).toEqual([FAL_JWKS_URL]);
  });

  it('TR-SEC-04 refuse un corps modifié', async () => {
    const k = keypair();
    const v = createFalWebhookVerifier({ fetch: jwksFetch([k.x]).fetch, now: () => NOW });
    expect(await v.verify({ headers: signed(k.priv), rawBody: `${BODY} ` })).toEqual({
      ok: false,
      reason: 'signature',
    });
  });

  it('TR-SEC-04 refuse une signature d’une clé inconnue', async () => {
    const mine = keypair();
    const other = keypair();
    const v = createFalWebhookVerifier({ fetch: jwksFetch([other.x]).fetch, now: () => NOW });
    expect(await v.verify({ headers: signed(mine.priv), rawBody: BODY })).toEqual({
      ok: false,
      reason: 'signature',
    });
  });

  it('TR-SEC-04 accepte la bonne clé parmi plusieurs', async () => {
    const a = keypair();
    const b = keypair();
    const v = createFalWebhookVerifier({ fetch: jwksFetch([a.x, b.x]).fetch, now: () => NOW });
    expect((await v.verify({ headers: signed(b.priv), rawBody: BODY })).ok).toBe(true);
  });

  it('TR-SEC-04 refuse une horloge hors de ±300 s, sans même lire les clés', async () => {
    const k = keypair();
    const { fetch: f, calls } = jwksFetch([k.x]);
    const v = createFalWebhookVerifier({ fetch: f, now: () => new Date((TS + 301) * 1000) });
    expect(await v.verify({ headers: signed(k.priv), rawBody: BODY })).toEqual({
      ok: false,
      reason: 'timestamp',
    });
    const v2 = createFalWebhookVerifier({ fetch: f, now: () => new Date((TS - 301) * 1000) });
    expect((await v2.verify({ headers: signed(k.priv), rawBody: BODY })).ok).toBe(false);
    expect(calls).toEqual([]);
    const edge = createFalWebhookVerifier({ fetch: f, now: () => new Date((TS + 300) * 1000) });
    expect((await edge.verify({ headers: signed(k.priv), rawBody: BODY })).ok).toBe(true);
  });

  it('TR-SEC-04 refuse un en-tête manquant', async () => {
    const k = keypair();
    const h = signed(k.priv);
    h.delete('x-fal-webhook-user-id');
    const v = createFalWebhookVerifier({ fetch: jwksFetch([k.x]).fetch, now: () => NOW });
    expect(await v.verify({ headers: h, rawBody: BODY })).toEqual({
      ok: false,
      reason: 'missing_header',
    });
  });

  it('TR-SEC-04 refuse une signature qui n’est pas en hexadécimal', async () => {
    const k = keypair();
    const h = signed(k.priv);
    h.set('x-fal-webhook-signature', 'zz-pas-de-l-hexa');
    const v = createFalWebhookVerifier({ fetch: jwksFetch([k.x]).fetch, now: () => NOW });
    expect((await v.verify({ headers: h, rawBody: BODY })).ok).toBe(false);
  });

  it('TR-SEC-04 garde les clés 24 h au plus, puis les relit', async () => {
    const k = keypair();
    const { fetch: f, calls } = jwksFetch([k.x]);
    let at = NOW.getTime();
    const v = createFalWebhookVerifier({ fetch: f, now: () => new Date(at) });
    await v.verify({ headers: signed(k.priv), rawBody: BODY });
    at += 23 * 3_600_000;
    await v.verify({ headers: signed(k.priv, { ts: Math.floor(at / 1000) }), rawBody: BODY });
    expect(calls).toHaveLength(1);
    at += 2 * 3_600_000;
    await v.verify({ headers: signed(k.priv, { ts: Math.floor(at / 1000) }), rawBody: BODY });
    expect(calls).toHaveLength(2);
  });

  it('TR-SEC-04 refuse quand les clés sont illisibles ou injoignables', async () => {
    const k = keypair();
    const broken: typeof fetch = () =>
      Promise.resolve(new Response('pas du json', { status: 200 }));
    const down: typeof fetch = () => Promise.reject(new Error('réseau'));
    const bad: typeof fetch = () => Promise.resolve(Response.json({ keys: [{ x: 'a' }] }));
    for (const f of [broken, down, bad]) {
      const v = createFalWebhookVerifier({ fetch: f, now: () => NOW });
      expect(await v.verify({ headers: signed(k.priv), rawBody: BODY })).toEqual({
        ok: false,
        reason: 'unknown_key',
      });
    }
  });

  it('TR-SEC-04 panne des clés sans cache : au plus une lecture toutes les 5 min, même sous des signatures fausses', async () => {
    const k = keypair();
    let up = false;
    const calls: number[] = [];
    const f: typeof fetch = () => {
      calls.push(1);
      return up
        ? Promise.resolve(Response.json({ keys: [{ x: k.x }] }))
        : Promise.reject(new Error('réseau'));
    };
    let at = NOW.getTime();
    const v = createFalWebhookVerifier({ fetch: f, now: () => new Date(at) });
    const ts = (): number => Math.floor(at / 1000);
    for (let i = 0; i < 20; i += 1) {
      at += 1000;
      expect((await v.verify({ headers: signed(k.priv, { ts: ts() }), rawBody: BODY })).ok).toBe(
        false,
      );
    }
    expect(calls).toHaveLength(1);
    // la panne est finie, mais la fenêtre de 5 min n'est pas écoulée : encore refusé, sans appel
    up = true;
    expect((await v.verify({ headers: signed(k.priv, { ts: ts() }), rawBody: BODY })).ok).toBe(
      false,
    );
    expect(calls).toHaveLength(1);
    at += 5 * 60_000;
    expect((await v.verify({ headers: signed(k.priv, { ts: ts() }), rawBody: BODY })).ok).toBe(
      true,
    );
    expect(calls).toHaveLength(2);
  });

  it('TR-SEC-04 un cache de moins de 24 h reste utilisable quand les clés tombent en panne', async () => {
    const k = keypair();
    let up = true;
    const calls: number[] = [];
    const f: typeof fetch = () => {
      calls.push(1);
      return up
        ? Promise.resolve(Response.json({ keys: [{ x: k.x }] }))
        : Promise.reject(new Error('réseau'));
    };
    let at = NOW.getTime();
    const v = createFalWebhookVerifier({ fetch: f, now: () => new Date(at) });
    expect((await v.verify({ headers: signed(k.priv), rawBody: BODY })).ok).toBe(true);
    up = false;
    at += 20 * 3_600_000;
    const other = keypair();
    for (let i = 0; i < 5; i += 1) {
      const ts = Math.floor(at / 1000);
      expect((await v.verify({ headers: signed(other.priv, { ts }), rawBody: BODY })).ok).toBe(
        false,
      );
      expect((await v.verify({ headers: signed(k.priv, { ts }), rawBody: BODY })).ok).toBe(true);
    }
    expect(calls.length).toBeLessThanOrEqual(2);
  });

  it('TR-SEC-04 rotation : relit les clés une fois si la signature échoue, au plus toutes les 5 minutes', async () => {
    const oldK = keypair();
    const newK = keypair();
    let served = oldK.x;
    const calls: number[] = [];
    const f: typeof fetch = () => {
      calls.push(1);
      return Promise.resolve(Response.json({ keys: [{ x: served }] }));
    };
    let at = NOW.getTime();
    const v = createFalWebhookVerifier({ fetch: f, now: () => new Date(at) });
    expect((await v.verify({ headers: signed(oldK.priv), rawBody: BODY })).ok).toBe(true);
    served = newK.x;
    // moins de 5 minutes après la dernière lecture : pas de relecture, refus
    at += 4 * 60_000;
    const ts = (): number => Math.floor(at / 1000);
    expect((await v.verify({ headers: signed(newK.priv, { ts: ts() }), rawBody: BODY })).ok).toBe(
      false,
    );
    expect(calls).toHaveLength(1);
    // plus de 5 minutes : une relecture, puis la nouvelle clé est acceptée
    at += 2 * 60_000;
    expect((await v.verify({ headers: signed(newK.priv, { ts: ts() }), rawBody: BODY })).ok).toBe(
      true,
    );
    expect(calls).toHaveLength(2);
    // une signature fausse ne déclenche qu'une relecture par fenêtre
    at += 6 * 60_000;
    const other = keypair();
    expect((await v.verify({ headers: signed(other.priv, { ts: ts() }), rawBody: BODY })).ok).toBe(
      false,
    );
    expect((await v.verify({ headers: signed(other.priv, { ts: ts() }), rawBody: BODY })).ok).toBe(
      false,
    );
    expect(calls).toHaveLength(3);
  });
});
