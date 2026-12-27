import { describe, expect, it } from 'vitest';
import {
  parseCheckoutStatus,
  parseCreatedCheckout,
  parseVerifiedTransaction,
  unwrapEnvelope,
} from './schemas';

describe('TR-SEC-05 : lecture stricte des réponses de SasPay', () => {
  it('lit l’enveloppe de succès, l’objet nu, et refuse l’enveloppe d’erreur avec son code', () => {
    expect(unwrapEnvelope({ success: true, data: { a: 1 }, code: 200 })).toEqual({
      ok: true,
      data: { a: 1 },
    });
    expect(unwrapEnvelope({ a: 1 })).toEqual({ ok: true, data: { a: 1 } });
    expect(unwrapEnvelope(null)).toEqual({ ok: true, data: null });
    expect(
      unwrapEnvelope({ success: false, error: { code: 'x', message: 'm' }, code: 409 }),
    ).toEqual({
      ok: false,
      code: 'x',
    });
    expect(unwrapEnvelope({ success: false, error: { champ: ['m'] }, code: 400 })).toEqual({
      ok: false,
      code: undefined,
    });
    expect(unwrapEnvelope({ success: true })).toEqual({ ok: false, code: undefined });
  });

  it('refuse une date d’expiration illisible et une adresse de paiement non https', () => {
    expect(
      parseCreatedCheckout({ id: 's', checkout_url: 'https://pay.saspay.me/c', expires_at: 'hier' })
        .ok,
    ).toBe(false);
    expect(parseCreatedCheckout({ id: 's', checkout_url: 'http://pay.saspay.me/c' }).ok).toBe(
      false,
    );
    expect(parseCreatedCheckout({ id: 's', checkout_url: 'https://pay.saspay.me/c' })).toEqual({
      ok: true,
      value: { checkoutId: 's', checkoutUrl: 'https://pay.saspay.me/c', expiresAt: null },
    });
  });

  it('refuse un statut de session ou de transaction inconnu, et une devise qui n’a pas 3 lettres', () => {
    expect(
      parseCheckoutStatus({ id: 's', status: 'PENDING', transaction_status: 'BIZARRE' }).ok,
    ).toBe(false);
    expect(
      parseVerifiedTransaction({
        id: 't',
        status: 'SUCCESS',
        requested_amount: '1.00',
        debited_amount: '1.00',
        currency: 'XA',
      }).ok,
    ).toBe(false);
  });
});
