import { describe, expect, it } from 'vitest';
import {
  parseSaspayWebhook,
  signSaspayWebhook,
  verifySaspayWebhook,
  WEBHOOK_TOLERANCE_SECONDS,
} from './webhook';

const SECRET = 'secret-de-test-factice';
const NOW = new Date('2026-12-27T10:00:00.000Z');
const NOW_S = Math.floor(NOW.getTime() / 1000);
const BODY = '{"event":"transaction.success","data":{"id":"tx_1","reference":"TXN-1"}}';

function check(over: { body?: string; signature?: string; timestamp?: string; secret?: string }) {
  const timestamp = over.timestamp ?? String(NOW_S);
  const body = over.body ?? BODY;
  return verifySaspayWebhook({
    rawBody: body,
    signature: over.signature ?? signSaspayWebhook(SECRET, timestamp, BODY),
    timestamp,
    secret: over.secret ?? SECRET,
    now: NOW,
  });
}

describe('TR-PAY-05 : signature du webhook SasPay (HMAC-SHA256 de « horodatage.corps brut »)', () => {
  it('accepte une signature valide', () => {
    expect(check({})).toEqual({ valid: true });
  });

  it('calcule exactement le HMAC-SHA256 hexadécimal en minuscules de « horodatage.corps » (vecteur calculé avec node:crypto)', () => {
    expect(signSaspayWebhook('cle', '1700000000', '{"a":1}')).toBe(
      'c318ad05a0cc0731601b55c9fbe8e105fce2a54662eb9c1cfc74485a7eee3104',
    );
  });

  it('refuse un corps modifié d’un seul caractère (corps brut, pas re-sérialisé)', () => {
    expect(check({ body: BODY.replace('tx_1', 'tx_2') })).toEqual({
      valid: false,
      reason: 'signature',
    });
    expect(check({ body: ` ${BODY}` })).toEqual({ valid: false, reason: 'signature' });
  });

  it('refuse un autre secret, une signature vide, trop courte, en majuscules ou non hexadécimale', () => {
    const good = signSaspayWebhook(SECRET, String(NOW_S), BODY);
    for (const signature of [
      '',
      good.slice(0, 63),
      good.toUpperCase(),
      'z'.repeat(64),
      `${good}0`,
    ]) {
      expect(check({ signature })).toEqual({ valid: false, reason: 'signature' });
    }
    expect(check({ secret: 'autre' })).toEqual({ valid: false, reason: 'signature' });
  });

  it(`accepte un écart de ${String(WEBHOOK_TOLERANCE_SECONDS)} s et refuse au-delà, dans les deux sens`, () => {
    for (const delta of [-WEBHOOK_TOLERANCE_SECONDS, WEBHOOK_TOLERANCE_SECONDS]) {
      const timestamp = String(NOW_S + delta);
      expect(check({ timestamp, signature: signSaspayWebhook(SECRET, timestamp, BODY) })).toEqual({
        valid: true,
      });
    }
    for (const delta of [-WEBHOOK_TOLERANCE_SECONDS - 1, WEBHOOK_TOLERANCE_SECONDS + 1]) {
      const timestamp = String(NOW_S + delta);
      expect(check({ timestamp, signature: signSaspayWebhook(SECRET, timestamp, BODY) })).toEqual({
        valid: false,
        reason: 'timestamp',
      });
    }
  });

  it('refuse un horodatage absent ou illisible, même avec une signature correcte pour lui', () => {
    for (const timestamp of ['', 'abc', '1e9', '-5', '17.5']) {
      expect(check({ timestamp, signature: signSaspayWebhook(SECRET, timestamp, BODY) })).toEqual({
        valid: false,
        reason: 'timestamp',
      });
    }
  });

  it('refuse un secret vide sans calculer', () => {
    expect(check({ secret: '' })).toEqual({ valid: false, reason: 'signature' });
  });
});

describe('TR-PAY-05 : lecture du webhook (un signal, jamais un montant)', () => {
  it('lit l’événement, l’identifiant de transaction et la référence, et ignore le reste', () => {
    const body = JSON.stringify({
      event: 'transaction.success',
      data: { id: 'tx_1', reference: 'TXN-1', amount: '7000.00', msisdn: '22990000000', extra: 1 },
    });
    const parsed = parseSaspayWebhook(body);
    expect(parsed).toEqual({
      event: 'transaction.success',
      transactionId: 'tx_1',
      reference: 'TXN-1',
      amountXaf: 7000,
    });
    expect(JSON.stringify(parsed)).not.toContain('22990000000');
  });

  it('le montant du corps ne sert qu’à restreindre la recherche : entier seulement, sinon ignoré', () => {
    const of = (amount: unknown) =>
      parseSaspayWebhook(JSON.stringify({ event: 'transaction.success', data: { amount } }));
    expect(of(7000)).toEqual({ event: 'transaction.success', amountXaf: 7000 });
    expect(of('12000.00')).toEqual({ event: 'transaction.success', amountXaf: 12000 });
    expect(of('7000.50')).toEqual({ event: 'transaction.success' });
    expect(of('abc')).toEqual({ event: 'transaction.success' });
    expect(of(-5)).toEqual({ event: 'transaction.success' });
  });

  it('accepte un événement sans données', () => {
    expect(parseSaspayWebhook('{"event":"webhook.test"}')).toEqual({ event: 'webhook.test' });
  });

  it.each(['', 'pas du json', '[]', '{"data":{}}', '{"event":""}', '{"event":42}'])(
    'refuse « %s »',
    (body) => {
      expect(parseSaspayWebhook(body)).toBeUndefined();
    },
  );
});
