import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyStandardWebhook } from './standard-webhook';

// Clé fabriquée à partir d'un texte lisible : aucune valeur secrète. La signature attendue vient d'openssl,
// calculée hors de ce code sur `{id}.{horodatage}.{corps}` (documentation Higgsfield, « Verify manually »).
const SECRET = `whsec_${Buffer.from('cle-de-test-pubeka-sans-valeur').toString('base64')}`;
const ID = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
const TS = 1614265330;
const BODY = '{"test": 2432232314}';
const SIG = 'v1,8pTBDhxzZHjj9+uBYws5QBwfIBoRNjFavuUualhflrQ=';
const NOW = new Date(TS * 1000);

function headers(over: Record<string, string> = {}): Headers {
  return new Headers({
    'webhook-id': ID,
    'webhook-timestamp': String(TS),
    'webhook-signature': SIG,
    ...over,
  });
}

function sign(secret: string, id: string, ts: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return `v1,${createHmac('sha256', key)
    .update(`${id}.${String(ts)}.${body}`)
    .digest('base64')}`;
}

describe('Higgsfield · Standard Webhooks (TR-SEC-04)', () => {
  it('TR-SEC-04 accepte une signature calculée par un outil indépendant (openssl)', () => {
    expect(
      verifyStandardWebhook({ secret: SECRET, headers: headers(), rawBody: BODY, now: NOW }),
    ).toEqual({ ok: true });
  });

  it('TR-SEC-04 refuse un corps modifié', () => {
    const r = verifyStandardWebhook({
      secret: SECRET,
      headers: headers(),
      rawBody: BODY.replace('2432', '9999'),
      now: NOW,
    });
    expect(r).toEqual({ ok: false, reason: 'signature' });
  });

  it('TR-SEC-04 refuse un mauvais secret', () => {
    const other = `whsec_${Buffer.from('autre-secret-de-test').toString('base64')}`;
    const r = verifyStandardWebhook({ secret: other, headers: headers(), rawBody: BODY, now: NOW });
    expect(r).toEqual({ ok: false, reason: 'signature' });
  });

  it('TR-SEC-04 accepte deux signatures pendant la rotation, la bonne étant la seconde', () => {
    const h = headers({
      'webhook-signature': `v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= ${SIG}`,
    });
    expect(verifyStandardWebhook({ secret: SECRET, headers: h, rawBody: BODY, now: NOW }).ok).toBe(
      true,
    );
  });

  it('TR-SEC-04 ignore une entrée v2 même si elle est bien formée', () => {
    const h = headers({ 'webhook-signature': SIG.replace('v1,', 'v2,') });
    expect(verifyStandardWebhook({ secret: SECRET, headers: h, rawBody: BODY, now: NOW }).ok).toBe(
      false,
    );
  });

  it('TR-SEC-04 refuse un horodatage hors de 5 minutes, dans les deux sens', () => {
    const late = new Date((TS + 301) * 1000);
    const early = new Date((TS - 301) * 1000);
    const edge = new Date((TS + 300) * 1000);
    const args = { secret: SECRET, headers: headers(), rawBody: BODY };
    expect(verifyStandardWebhook({ ...args, now: late })).toEqual({
      ok: false,
      reason: 'timestamp',
    });
    expect(verifyStandardWebhook({ ...args, now: early })).toEqual({
      ok: false,
      reason: 'timestamp',
    });
    expect(verifyStandardWebhook({ ...args, now: edge }).ok).toBe(true);
  });

  it('TR-SEC-04 refuse une livraison non signée, même sans secret posé', () => {
    const unsigned = new Headers({ 'webhook-id': ID, 'webhook-timestamp': String(TS) });
    expect(
      verifyStandardWebhook({ secret: SECRET, headers: unsigned, rawBody: BODY, now: NOW }),
    ).toEqual({ ok: false, reason: 'missing_header' });
    expect(
      verifyStandardWebhook({ secret: undefined, headers: unsigned, rawBody: BODY, now: NOW }),
    ).toEqual({ ok: false, reason: 'secret_missing' });
  });

  it('TR-SEC-04 refuse tout quand le secret est absent ou vide', () => {
    for (const secret of [undefined, '', 'whsec_']) {
      expect(
        verifyStandardWebhook({ secret, headers: headers(), rawBody: BODY, now: NOW }),
      ).toEqual({
        ok: false,
        reason: 'secret_missing',
      });
    }
  });

  it('TR-SEC-04 refuse un horodatage illisible', () => {
    const h = headers({ 'webhook-timestamp': 'hier' });
    expect(verifyStandardWebhook({ secret: SECRET, headers: h, rawBody: BODY, now: NOW })).toEqual({
      ok: false,
      reason: 'timestamp',
    });
  });

  it('TR-SEC-04 valide une signature produite par notre propre HMAC (corps accentué)', () => {
    const body = '{"note":"é"}';
    const h = headers({ 'webhook-signature': sign(SECRET, ID, TS, body) });
    expect(verifyStandardWebhook({ secret: SECRET, headers: h, rawBody: body, now: NOW }).ok).toBe(
      true,
    );
  });
});
