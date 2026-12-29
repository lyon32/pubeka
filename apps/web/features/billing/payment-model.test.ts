// Modèle des paiements (S25) : quantité de crédits, messages d'erreur, référence, identifiant lu dans l'adresse.
import { describe, expect, it } from 'vitest';
import { ApiError, ApiTimeoutError } from '../../lib/api';
import { UnsafeCheckoutUrlError, safeCheckoutUrl } from './api';
import {
  CHECKOUT_REASONS,
  checkoutErrorKind,
  isRetryable,
  parseCreditsQty,
  parsePaymentId,
  referenceOf,
} from './payment-model';

function problem(status: number, code: string, reason?: string): ApiError {
  return new ApiError(status, {
    type: 'x',
    title: 't',
    status,
    code,
    request_id: 'r',
    ...(reason === undefined ? {} : { meta: { reason } }),
  } as never);
}

describe('quantité de crédits (1 à 1 000)', () => {
  it('accepte un entier de 1 à 1000', () => {
    expect(parseCreditsQty('1')).toBe(1);
    expect(parseCreditsQty(' 20 ')).toBe(20);
    expect(parseCreditsQty('1000')).toBe(1000);
  });
  it.each(['', '0', '1001', '-5', '2,5', '2.5', 'abc', '1e3', '00001000000'])(
    'refuse « %s »',
    (text) => {
      expect(parseCreditsQty(text)).toBeNull();
    },
  );
});

describe('erreur de paiement → message', () => {
  it('aucune réponse du serveur : message « pas de réponse », on peut réessayer avec la même demande', () => {
    expect(checkoutErrorKind(new ApiTimeoutError(true))).toBe('no_answer');
    expect(isRetryable('no_answer')).toBe(true);
  });
  it.each(CHECKOUT_REASONS)('409 avec meta.reason %s a son message', (reason) => {
    expect(checkoutErrorKind(problem(409, 'conflict', reason))).toBe(reason);
  });
  it('409 sans motif connu : message générique', () => {
    expect(checkoutErrorKind(problem(409, 'conflict', 'inconnu'))).toBe('conflict');
    expect(checkoutErrorKind(problem(409, 'conflict'))).toBe('conflict');
  });
  it('502 SasPay, 403, 429, suspendu', () => {
    expect(checkoutErrorKind(problem(502, 'payment_provider_error'))).toBe('provider');
    expect(checkoutErrorKind(problem(403, 'forbidden'))).toBe('forbidden');
    expect(checkoutErrorKind(problem(403, 'workspace_suspended'))).toBe('suspended');
    expect(checkoutErrorKind(problem(429, 'rate_limited'))).toBe('too_many');
    expect(checkoutErrorKind(problem(500, 'internal_error'))).toBe('unknown');
  });
  it('coupure réseau et lien refusé', () => {
    expect(checkoutErrorKind(new TypeError('Failed to fetch'))).toBe('network');
    expect(checkoutErrorKind(new UnsafeCheckoutUrlError())).toBe('link');
  });
  it('seules les erreurs de coupure ou de panne se réessaient avec la même demande', () => {
    expect(isRetryable('network')).toBe(true);
    expect(isRetryable('provider')).toBe(true);
    expect(isRetryable('period_in_progress')).toBe(false);
    expect(isRetryable('checkout_expired')).toBe(false);
  });
});

describe('lien de paiement (https vers SasPay seulement)', () => {
  it.each([
    ['https://pay.saspay.me/checkout/kZ2v9rT4bQxL8mNpYw==', true],
    ['https://saspay.me/x', true],
    ['https://pay.saspay.test/checkout/abc', true],
    ['http://pay.saspay.me/checkout/abc', false],
    ['https://evil.example/pay.saspay.me', false],
    ['https://saspay.me.evil.example/x', false],
    ['https://notsaspay.me/x', false],
    ['https://user:pw@pay.saspay.me/x', false],
    ['https://pay.saspay.me:8443/x', false],
    ['javascript:alert(1)', false],
    ['//pay.saspay.me/x', false],
    ['pas une adresse', false],
  ])('%s → %s', (url, ok) => {
    expect(safeCheckoutUrl(url) !== null).toBe(ok);
  });
});

describe('référence et identifiant', () => {
  it('référence courte, en majuscules', () => {
    expect(referenceOf({ id: '3f9a1c2b-0000-4000-8000-000000000000' })).toBe('3F9A1C2B');
  });
  it('identifiant : un UUID, sinon rien', () => {
    expect(parsePaymentId('3f9a1c2b-0000-4000-8000-000000000000')).toBe(
      '3f9a1c2b-0000-4000-8000-000000000000',
    );
    expect(parsePaymentId('abc')).toBeNull();
    expect(parsePaymentId('')).toBeNull();
    expect(parsePaymentId(null)).toBeNull();
    expect(parsePaymentId(undefined)).toBeNull();
  });
});
