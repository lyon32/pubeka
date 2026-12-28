import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createSaspayPort, sharedFakeSaspay } from './saspay-factory';

const dir = mkdtempSync(join(tmpdir(), 'pubeka-saspay-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('S25 P4 : PUBEKA_FAKE_SASPAY_DIR et le faux SasPay du processus', () => {
  it('avec un faux SasPay, le fichier du dossier paie la session au prochain contrôle', async () => {
    const env = {
      PUBEKA_FAKE_PROVIDERS: 'saspay',
      PUBEKA_FAKE_SASPAY_DIR: dir,
      SASPAY_API_URL: undefined,
      SASPAY_SECRET_KEY: undefined,
    };
    const port = createSaspayPort(env);
    expect(port).toBe(sharedFakeSaspay());
    const { checkoutId } = await port.createCheckout({
      amountXaf: 7000,
      description: 'Pubeka Pro',
      customerEmail: 'awa@example.com',
      customerName: 'Awa',
      returnUrl: 'https://app.pubeka.com/abonnement/verification',
    });
    writeFileSync(join(dir, `${checkoutId}.json`), '{"outcome":"success","transactionId":"tx_p4"}');
    expect(await port.getCheckoutStatus(checkoutId)).toMatchObject({
      status: 'PAID',
      transactionId: 'tx_p4',
    });
  });

  it('le vrai SasPay ignore le dossier : un vrai client, jamais le faux', () => {
    const port = createSaspayPort({
      PUBEKA_FAKE_PROVIDERS: undefined,
      PUBEKA_FAKE_SASPAY_DIR: dir,
      SASPAY_API_URL: 'https://sandbox-api.saspay.me/api/v1',
      SASPAY_SECRET_KEY: 'sk_test_cle-factice',
    });
    expect(port).not.toBe(sharedFakeSaspay());
  });
});
