import { describe, expect, it } from 'vitest';
import { FakeSaspay, type FakeOutcomeCommand } from './fake-saspay';
import { SaspayError } from './types';
import { parseSaspayWebhook, verifySaspayWebhook } from './webhook';

const NOW = new Date('2026-12-27T10:00:00.000Z');
const input = {
  amountXaf: 7000,
  description: 'Pubeka Pro',
  customerEmail: 'awa@example.com',
  customerName: 'Awa',
  returnUrl: 'https://app.pubeka.com/abonnement/verification',
};

function setup(over: { now?: () => Date; feeRatePerThousand?: number } = {}) {
  return new FakeSaspay({ now: () => NOW, ...over });
}

describe('TESTING §6 : faux SasPay pilotable', () => {
  it('crée une session en attente, au bon montant, avec une adresse de paiement', async () => {
    const fake = setup();
    const session = await fake.createCheckout(input);
    expect(session.checkoutUrl).toMatch(/^https:\/\//);
    expect(fake.session(session.checkoutId)).toMatchObject({ amountXaf: 7000, status: 'PENDING' });
    expect(await fake.getCheckoutStatus(session.checkoutId)).toMatchObject({
      status: 'PENDING',
      transactionId: null,
      transactionStatus: null,
    });
  });

  it('paiement réussi : session payée, frais à la charge du client, montant relu par verify', async () => {
    const fake = setup();
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'success');
    const status = await fake.getCheckoutStatus(checkoutId);
    expect(status).toMatchObject({ status: 'PAID', transactionStatus: 'SUCCESS' });
    const tx = await fake.verifyTransaction(status.transactionId ?? '');
    expect(tx).toMatchObject({
      status: 'SUCCESS',
      requestedAmount: 7000,
      debitedAmount: 7175,
      currency: 'XAF',
      feeChargeMode: 'ADD_ON',
    });
  });

  it('EC-PAY-05 : paiement échoué dans une session encore en attente, puis réessai sur place qui réussit', async () => {
    const fake = setup();
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'failed');
    const failed = await fake.getCheckoutStatus(checkoutId);
    expect(failed).toMatchObject({ status: 'PENDING', transactionStatus: 'FAILED' });
    fake.pay(checkoutId, 'success');
    const paid = await fake.getCheckoutStatus(checkoutId);
    expect(paid).toMatchObject({ status: 'PAID', transactionStatus: 'SUCCESS' });
    expect(paid.transactionId).not.toBe(failed.transactionId);
  });

  it('paiement qui reste en attente', async () => {
    const fake = setup();
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'pending');
    expect(await fake.getCheckoutStatus(checkoutId)).toMatchObject({
      status: 'PENDING',
      transactionStatus: 'PENDING',
    });
  });

  it('EC-PAY-04 : montant différent relu chez SasPay', async () => {
    const fake = setup();
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'success', { requestedAmountXaf: 5000 });
    const tx = await fake.verifyTransaction(
      (await fake.getCheckoutStatus(checkoutId)).transactionId ?? '',
    );
    expect(tx.requestedAmount).toBe(5000);
  });

  it('ADD_ON ignoré par le compte SasPay : le client paie le prix, sans frais', async () => {
    const fake = setup();
    fake.ignoreAddOn = true;
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'success');
    const tx = await fake.verifyTransaction(
      (await fake.getCheckoutStatus(checkoutId)).transactionId ?? '',
    );
    expect(tx).toMatchObject({
      requestedAmount: 7000,
      debitedAmount: 7000,
      feeChargeMode: 'DEDUCTED',
    });
  });

  it('EC-PAY-02 : annulation refusée quand la session est payée, acceptée quand elle est en attente', async () => {
    const fake = setup();
    const a = await fake.createCheckout(input);
    expect(await fake.cancelCheckout(a.checkoutId)).toEqual({ cancelled: true });
    expect(fake.session(a.checkoutId)?.status).toBe('CANCELLED');
    const b = await fake.createCheckout(input);
    fake.pay(b.checkoutId, 'success');
    expect(await fake.cancelCheckout(b.checkoutId)).toEqual({ cancelled: false });
    expect(fake.session(b.checkoutId)?.status).toBe('PAID');
    await expect(fake.cancelCheckout('inconnue')).rejects.toMatchObject({ kind: 'not_found' });
  });

  it('EC-PAY-01 : création incertaine, avec ou sans session réellement créée, jamais relancée', async () => {
    const fake = setup();
    fake.uncertainNextCreate('created');
    await expect(fake.createCheckout(input)).rejects.toMatchObject({ kind: 'uncertain' });
    expect(fake.sessions()).toHaveLength(1);
    fake.uncertainNextCreate('lost');
    await expect(fake.createCheckout(input)).rejects.toBeInstanceOf(SaspayError);
    expect(fake.sessions()).toHaveLength(1);
    await fake.createCheckout(input);
    expect(fake.sessions()).toHaveLength(2);
  });

  it('refus de création et lecture en panne, à la demande', async () => {
    const fake = setup();
    fake.rejectNextCreate('api_key_scope_forbidden');
    await expect(fake.createCheckout(input)).rejects.toMatchObject({
      kind: 'rejected',
      providerCode: 'api_key_scope_forbidden',
    });
    const { checkoutId } = await fake.createCheckout(input);
    fake.breakReads(1);
    await expect(fake.getCheckoutStatus(checkoutId)).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(fake.getCheckoutStatus(checkoutId)).resolves.toBeDefined();
    await expect(fake.verifyTransaction('inconnue')).rejects.toMatchObject({ kind: 'not_found' });
    await expect(fake.getCheckoutStatus('inconnue')).rejects.toMatchObject({ kind: 'not_found' });
  });

  it('une session expire à l’heure donnée tant qu’elle n’est pas payée', async () => {
    let now = NOW;
    const fake = setup({ now: () => now });
    const { checkoutId } = await fake.createCheckout({
      ...input,
      expiresAt: new Date('2026-12-27T11:00:00.000Z'),
    });
    now = new Date('2026-12-27T11:00:01.000Z');
    expect((await fake.getCheckoutStatus(checkoutId)).status).toBe('EXPIRED');
    expect(await fake.cancelCheckout(checkoutId)).toEqual({ cancelled: false });
  });

  it('pilote une expiration immédiate', async () => {
    const fake = setup();
    const { checkoutId } = await fake.createCheckout(input);
    fake.expire(checkoutId);
    expect((await fake.getCheckoutStatus(checkoutId)).status).toBe('EXPIRED');
  });

  it('TR-PAY-05 : le webhook signé du faux est accepté par la vérification, et ne porte ni session ni metadata', async () => {
    const fake = setup();
    const { checkoutId } = await fake.createCheckout({ ...input, paymentId: 'pay_1' });
    fake.pay(checkoutId, 'success');
    const hook = fake.signedWebhook(checkoutId, { secret: 'secret-factice', at: NOW });
    expect(
      verifySaspayWebhook({
        rawBody: hook.body,
        signature: hook.headers['x-webhook-signature'],
        timestamp: hook.headers['x-webhook-timestamp'],
        secret: 'secret-factice',
        now: NOW,
      }),
    ).toEqual({ valid: true });
    expect(hook.headers['x-webhook-event']).toBe('transaction.success');
    const status = await fake.getCheckoutStatus(checkoutId);
    expect(parseSaspayWebhook(hook.body)).toMatchObject({
      event: 'transaction.success',
      transactionId: status.transactionId,
    });
    expect(hook.body).not.toContain(checkoutId);
    expect(hook.body).not.toContain('pay_1');
  });

  it('envoie le webhook signé à une adresse, avec le fetch donné', async () => {
    const fake = setup();
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'success');
    const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
    const status = await fake.deliverWebhook(
      'https://app.pubeka.com/api/v1/webhooks/saspay',
      checkoutId,
      {
        secret: 'secret-factice',
        at: NOW,
        fetch: (url, init) => {
          seen.push({
            url,
            headers: Object.fromEntries(new Headers(init?.headers).entries()),
            body: typeof init?.body === 'string' ? init.body : '',
          });
          return Promise.resolve(new Response('', { status: 200 }));
        },
      },
    );
    expect(status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers['x-webhook-signature']).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuse de payer une session qui n’est plus en attente et un webhook sans paiement', async () => {
    const fake = setup();
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'success');
    expect(() => {
      fake.pay(checkoutId, 'success');
    }).toThrow();
    expect(() => {
      fake.pay('inconnue', 'success');
    }).toThrow();
    const other = await fake.createCheckout(input);
    expect(() => {
      fake.signedWebhook(other.checkoutId, { secret: 's' });
    }).toThrow();
  });

  it('garde la liste des appels, sans clé ni donnée personnelle', async () => {
    const fake = setup();
    const { checkoutId } = await fake.createCheckout(input);
    await fake.getCheckoutStatus(checkoutId);
    expect(fake.calls.map((c) => c.operation)).toEqual(['createCheckout', 'getCheckoutStatus']);
    expect(JSON.stringify(fake.calls)).not.toContain('awa@example.com');
  });

  it('un préfixe d’identifiants garde les sessions et transactions de deux instances distinctes (base de test qui garde les paiements)', async () => {
    const a = new FakeSaspay({ idPrefix: 'aa_' });
    const b = new FakeSaspay({ idPrefix: 'bb_' });
    const input = {
      amountXaf: 5000,
      description: 'x',
      customerEmail: 'a@b.c',
      customerName: 'A',
      returnUrl: 'https://app.test/r',
    };
    const sa = await a.createCheckout(input);
    const sb = await b.createCheckout(input);
    expect(sa.checkoutId).toBe('fake_cs_aa_1');
    expect(sb.checkoutId).not.toBe(sa.checkoutId);
    a.pay(sa.checkoutId, 'success');
    expect(a.session(sa.checkoutId)?.transactionId).toBe('fake_tx_aa_2');
  });
});

describe('S25 P4 : issues posées de l’extérieur (source d’issues injectée)', () => {
  function withSource(): { fake: FakeSaspay; set: (c: FakeOutcomeCommand | undefined) => void } {
    let current: FakeOutcomeCommand | undefined;
    const fake = new FakeSaspay({ now: () => NOW, outcomeSource: () => current });
    return { fake, set: (c) => (current = c) };
  }

  it('applique l’issue « success » avant la lecture, avec l’identifiant de transaction demandé, une seule fois', async () => {
    const { fake, set } = withSource();
    const { checkoutId } = await fake.createCheckout(input);
    set({ key: 'a', outcome: 'success', transactionId: 'tx_p4_1' });
    expect(await fake.getCheckoutStatus(checkoutId)).toMatchObject({
      status: 'PAID',
      transactionId: 'tx_p4_1',
      transactionStatus: 'SUCCESS',
    });
    expect(await fake.verifyTransaction('tx_p4_1')).toMatchObject({
      status: 'SUCCESS',
      requestedAmount: 7000,
    });
    await fake.getCheckoutStatus(checkoutId);
    expect(fake.sessions()).toHaveLength(1);
    expect(fake.signedWebhook(checkoutId, { secret: 's' }).body).toContain('tx_p4_1');
  });

  it('un échec puis un succès sur la même session (« Réessayer » sur place)', async () => {
    const { fake, set } = withSource();
    const { checkoutId } = await fake.createCheckout(input);
    set({ key: 'f', outcome: 'failed', transactionId: 'tx_fail' });
    expect(await fake.getCheckoutStatus(checkoutId)).toMatchObject({
      status: 'PENDING',
      transactionStatus: 'FAILED',
    });
    set({ key: 's', outcome: 'success', transactionId: 'tx_ok' });
    expect(await fake.getCheckoutStatus(checkoutId)).toMatchObject({
      status: 'PAID',
      transactionId: 'tx_ok',
    });
  });

  it('« expired » expire la session ; « pending » laisse une transaction en attente', async () => {
    const a = withSource();
    const first = await a.fake.createCheckout(input);
    a.set({ key: 'e', outcome: 'expired' });
    expect(await a.fake.getCheckoutStatus(first.checkoutId)).toMatchObject({ status: 'EXPIRED' });
    const b = withSource();
    const second = await b.fake.createCheckout(input);
    b.set({ key: 'p', outcome: 'pending' });
    expect(await b.fake.getCheckoutStatus(second.checkoutId)).toMatchObject({
      status: 'PENDING',
      transactionStatus: 'PENDING',
    });
  });

  it('une source qui échoue rejette la lecture et ne paie rien', async () => {
    const fake = new FakeSaspay({
      now: () => NOW,
      outcomeSource: () => {
        throw new Error('fichier invalide');
      },
    });
    const { checkoutId } = await fake.createCheckout(input);
    await expect(fake.getCheckoutStatus(checkoutId)).rejects.toThrow('fichier invalide');
    expect(fake.session(checkoutId)?.status).toBe('PENDING');
  });

  it('sans source, rien ne change', async () => {
    const fake = setup();
    const { checkoutId } = await fake.createCheckout(input);
    expect(await fake.getCheckoutStatus(checkoutId)).toMatchObject({
      status: 'PENDING',
      transactionId: null,
    });
  });
});
