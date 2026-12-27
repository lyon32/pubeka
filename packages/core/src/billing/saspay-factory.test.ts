import { FakeSaspay } from '@pubeka/billing';
import { describe, expect, it } from 'vitest';
import { createSaspayPort, sharedFakeSaspay, usesFakeSaspay } from './saspay-factory';

const SANDBOX = 'https://sandbox-api.saspay.me/api/v1';

describe('TESTING §6 : le client SasPay vient de l’environnement', () => {
  it.each([
    ['all', true],
    ['saspay', true],
    ['meta, saspay ,ai', true],
    ['meta,media', false],
    [undefined, false],
  ])('PUBEKA_FAKE_PROVIDERS=%s → faux : %s', (list, expected) => {
    expect(usesFakeSaspay({ PUBEKA_FAKE_PROVIDERS: list })).toBe(expected);
  });

  it('un faux fournisseur donne le même faux SasPay à chaque appel, même sans clé', () => {
    const env = {
      PUBEKA_FAKE_PROVIDERS: 'saspay',
      SASPAY_API_URL: undefined,
      SASPAY_SECRET_KEY: undefined,
    };
    expect(createSaspayPort(env)).toBe(createSaspayPort(env));
    expect(createSaspayPort(env)).toBe(sharedFakeSaspay());
    expect(sharedFakeSaspay()).toBeInstanceOf(FakeSaspay);
  });

  it('sans faux fournisseur ni clé : provider_unavailable (503), jamais un appel', () => {
    expect(() =>
      createSaspayPort({
        PUBEKA_FAKE_PROVIDERS: undefined,
        SASPAY_API_URL: undefined,
        SASPAY_SECRET_KEY: undefined,
      }),
    ).toThrow(expect.objectContaining({ code: 'provider_unavailable' }));
  });

  it('TR-SEC-05 : le vrai client refuse une clé de test envoyée à l’adresse réelle avant tout appel', async () => {
    const port = createSaspayPort({
      PUBEKA_FAKE_PROVIDERS: undefined,
      SASPAY_API_URL: 'https://api.saspay.me/api/v1',
      SASPAY_SECRET_KEY: 'sk_test_cle-factice',
    });
    await expect(port.getCheckoutStatus('abc')).rejects.toMatchObject({ kind: 'config' });
    const ok = createSaspayPort({
      PUBEKA_FAKE_PROVIDERS: undefined,
      SASPAY_API_URL: SANDBOX,
      SASPAY_SECRET_KEY: 'sk_test_cle-factice',
    });
    expect(ok).toBeDefined();
  });
});
