import { FakeSaspay, type SaspayPort } from '@pubeka/billing';
import { describe, expect, it } from 'vitest';
import { AppError } from '@pubeka/contracts';
import type { ServiceCtx } from '../context';
import { FakeClient } from '../fake-client.test-helper';
import { NOW, ok } from '../meta/meta.test-helper';
import { onPaymentConfirmed } from './on-payment-confirmed';
import { confirmation, PAY, payRow, testDeps } from './payment.test-helper';

const WS = '44444444-4444-4444-8444-444444444444';
const input = {
  amountXaf: 7000,
  description: 'Pubeka Pro',
  customerEmail: 'awa@example.com',
  customerName: 'Awa',
  returnUrl: 'https://app.pubeka.test/abonnement/verification',
};

const ctxOf = (svc: FakeClient): ServiceCtx => ({
  requestId: 'req_TEST',
  svc: svc.asService(),
  now: () => NOW,
});
const names = (svc: FakeClient): string[] => svc.calls.map((c) => c.target);
const argsOf = (svc: FakeClient, target: string): unknown =>
  svc.calls.find((c) => c.target === target)?.ops.find(([op]) => op === 'args')?.[1];

async function paidSession(fake: FakeSaspay, over: Parameters<FakeSaspay['pay']>[2] = {}) {
  const { checkoutId } = await fake.createCheckout(input);
  fake.pay(checkoutId, 'success', over);
  return checkoutId;
}

describe('TR-PAY-05 : on confirme d’après la relecture chez SasPay, jamais d’après le webhook', () => {
  it('relit la session puis la transaction, confirme avec les valeurs relues et envoie UN reçu', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const checkoutId = await paidSession(fake);
    const svc = new FakeClient().reply(
      payRow('pending', checkoutId),
      ok(true),
      confirmation(),
      ok(true),
    );
    const review = await onPaymentConfirmed(ctxOf(svc), deps, PAY);
    expect(review).toEqual({
      state: 'settled',
      outcome: 'applied',
      reason: null,
      effect: 'subscribed',
    });
    expect(fake.calls.map((c) => c.operation)).toEqual([
      'createCheckout',
      'getCheckoutStatus',
      'verifyTransaction',
    ]);
    expect(argsOf(svc, 'rpc:confirm_payment')).toEqual({
      p_payment: PAY,
      p_transaction_id: 'fake_tx_2',
      p_requested_amount: 7000,
      p_currency: 'XAF',
      p_debited_amount: 7175,
      p_at: NOW.toISOString(),
      p_fee_mode: 'ADD_ON',
    });
    expect(deps.receipts).toEqual([{ paymentId: PAY, workspaceId: WS }]);
    expect(deps.alerts).toEqual([]);
    expect(argsOf(svc, 'rpc:mark_payment_notified')).toEqual({
      p_payment: PAY,
      p_kind: 'receipt',
      p_at: NOW.toISOString(),
    });
  });

  it('TR-SEC-05 : le montant envoyé à la base est celui relu chez SasPay, même s’il diffère de la demande', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const checkoutId = await paidSession(fake, { requestedAmountXaf: 5000 });
    const svc = new FakeClient().reply(
      payRow('pending', checkoutId),
      ok(true),
      confirmation({ outcome: 'manual', reason: 'amount_mismatch', effect: 'none' }),
      ok(true),
    );
    const review = await onPaymentConfirmed(ctxOf(svc), deps, PAY);
    expect(review).toMatchObject({
      state: 'settled',
      outcome: 'manual',
      reason: 'amount_mismatch',
    });
    expect(argsOf(svc, 'rpc:confirm_payment')).toMatchObject({ p_requested_amount: 5000 });
    expect(deps.receipts).toEqual([]);
  });

  it('EC-PAY-04 : un paiement en revue manuelle déclenche UNE alerte, sans prévenir le client', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const checkoutId = await paidSession(fake, { currency: 'USD' });
    const svc = new FakeClient().reply(
      payRow('pending', checkoutId),
      ok(true),
      confirmation({ outcome: 'manual', reason: 'currency_mismatch', effect: 'none' }),
      ok(true),
    );
    await onPaymentConfirmed(ctxOf(svc), deps, PAY);
    expect(deps.alerts).toEqual([
      { paymentId: PAY, workspaceId: WS, reason: 'currency_mismatch', notifyCustomer: false },
    ]);
    expect(argsOf(svc, 'rpc:mark_payment_notified')).toMatchObject({ p_kind: 'alert' });
  });

  it('EC-PAY-06 : montée payée après la fin de l’abonnement : alerte ET client prévenu, rien d’activé', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const checkoutId = await paidSession(fake);
    const svc = new FakeClient().reply(
      payRow('pending', checkoutId),
      ok(true),
      confirmation({ outcome: 'manual', reason: 'upgrade_after_period_end', effect: 'none' }),
      ok(true),
    );
    const review = await onPaymentConfirmed(ctxOf(svc), deps, PAY);
    expect(review).toMatchObject({ outcome: 'manual', effect: 'none' });
    expect(deps.alerts).toEqual([
      { paymentId: PAY, workspaceId: WS, reason: 'upgrade_after_period_end', notifyCustomer: true },
    ]);
  });

  it('EC-PAY-03 : rejeu, ni second reçu ni seconde alerte (le droit d’envoyer n’est donné qu’une fois)', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const checkoutId = await paidSession(fake);
    const replay = confirmation({ outcome: 'already_succeeded', changed: false, effect: 'none' });
    const svc = new FakeClient().reply(payRow('pending', checkoutId), ok(true), replay, ok(false));
    const review = await onPaymentConfirmed(ctxOf(svc), deps, PAY);
    expect(review).toMatchObject({ state: 'settled', outcome: 'already_succeeded' });
    expect(deps.receipts).toEqual([]);
    expect(deps.alerts).toEqual([]);
  });

  it('un paiement déjà confirmé ou déjà en revue n’appelle plus SasPay', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const done = await onPaymentConfirmed(
      ctxOf(new FakeClient().reply(payRow('succeeded', 'x'))),
      deps,
      PAY,
    );
    expect(done).toMatchObject({ state: 'settled', outcome: 'already_succeeded' });
    const manual = await onPaymentConfirmed(
      ctxOf(
        new FakeClient().reply(payRow('manual', 'x', 'amount_mismatch: attendu 7000, relu 5000')),
      ),
      deps,
      PAY,
    );
    expect(manual).toMatchObject({
      state: 'settled',
      outcome: 'manual',
      reason: 'amount_mismatch',
    });
    expect(fake.calls).toEqual([]);
  });

  it('paiement inconnu : not_found, sans appeler SasPay ; sans session : rien à relire', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    expect(await onPaymentConfirmed(ctxOf(new FakeClient().reply(ok([]))), deps, PAY)).toEqual({
      state: 'not_found',
    });
    expect(
      await onPaymentConfirmed(ctxOf(new FakeClient().reply(payRow('pending', null))), deps, PAY),
    ).toEqual({
      state: 'open',
      detail: 'no_session',
    });
    expect(fake.calls).toEqual([]);
  });
});

describe('EC-PAY-05 : un essai échoué ne ferme pas le paiement, le client réessaie sur place', () => {
  it('session encore en attente avec une transaction échouée : ouverte, rien n’est confirmé ni fermé', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'failed');
    const svc = new FakeClient().reply(payRow('pending', checkoutId), ok(true));
    expect(await onPaymentConfirmed(ctxOf(svc), deps, PAY)).toEqual({
      state: 'open',
      detail: 'attempt_failed',
    });
    expect(names(svc)).toEqual(['payments', 'rpc:mark_payment_checked']);
  });

  it('puis le réessai réussit : le paiement est confirmé', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'failed');
    fake.pay(checkoutId, 'success');
    const svc = new FakeClient().reply(
      payRow('pending', checkoutId),
      ok(true),
      confirmation(),
      ok(true),
    );
    expect(await onPaymentConfirmed(ctxOf(svc), deps, PAY)).toMatchObject({ outcome: 'applied' });
  });

  it('en attente de validation sur le téléphone : in_progress ; sans transaction : waiting', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const a = await fake.createCheckout(input);
    expect(
      await onPaymentConfirmed(
        ctxOf(new FakeClient().reply(payRow('pending', a.checkoutId), ok(true))),
        deps,
        PAY,
      ),
    ).toEqual({
      state: 'open',
      detail: 'waiting',
    });
    fake.pay(a.checkoutId, 'pending');
    expect(
      await onPaymentConfirmed(
        ctxOf(new FakeClient().reply(payRow('pending', a.checkoutId), ok(true))),
        deps,
        PAY,
      ),
    ).toEqual({
      state: 'open',
      detail: 'in_progress',
    });
  });
});

describe('EC-PAY-02 : une session expirée ou annulée sans paiement ferme la ligne', () => {
  it('expirée : expire_payment ; annulée chez SasPay : fail_payment', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const a = await fake.createCheckout(input);
    fake.expire(a.checkoutId);
    const svcA = new FakeClient().reply(payRow('pending', a.checkoutId), ok(true), ok(true));
    expect(await onPaymentConfirmed(ctxOf(svcA), deps, PAY)).toEqual({
      state: 'closed',
      detail: 'expired',
    });
    expect(names(svcA)).toContain('rpc:expire_payment');
    const b = await fake.createCheckout(input);
    await fake.cancelCheckout(b.checkoutId);
    const svcB = new FakeClient().reply(payRow('pending', b.checkoutId), ok(true), ok(true));
    expect(await onPaymentConfirmed(ctxOf(svcB), deps, PAY)).toEqual({
      state: 'closed',
      detail: 'cancelled',
    });
    expect(names(svcB)).toContain('rpc:fail_payment');
  });

  it('un paiement expiré chez nous mais payé chez SasPay est confirmé : l’argent n’est jamais perdu', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const checkoutId = await paidSession(fake);
    const svc = new FakeClient().reply(
      payRow('expired', checkoutId),
      ok(true),
      confirmation(),
      ok(true),
    );
    expect(await onPaymentConfirmed(ctxOf(svc), deps, PAY)).toMatchObject({ outcome: 'applied' });
  });
});

describe('TR-PAY-05 : SasPay se contredit ou tombe en panne', () => {
  it('session payée mais transaction non réussie, ou relue non réussie : rien n’est confirmé', async () => {
    const base = new FakeSaspay({ now: () => NOW });
    const checkoutId = await paidSession(base);
    const paidButFailed: SaspayPort = {
      ...bindAll(base),
      getCheckoutStatus: () =>
        Promise.resolve({
          checkoutId,
          status: 'PAID',
          transactionId: 't',
          transactionStatus: 'FAILED',
        }),
    };
    const svc1 = new FakeClient().reply(payRow('pending', checkoutId), ok(true));
    expect(await onPaymentConfirmed(ctxOf(svc1), testDeps(paidButFailed), PAY)).toEqual({
      state: 'inconsistent',
    });
    expect(names(svc1)).not.toContain('rpc:confirm_payment');
    const verifyPending: SaspayPort = {
      ...bindAll(base),
      verifyTransaction: (id) =>
        base.verifyTransaction(id).then((v) => ({ ...v, status: 'PENDING' as const })),
    };
    const svc2 = new FakeClient().reply(payRow('pending', checkoutId), ok(true));
    expect(await onPaymentConfirmed(ctxOf(svc2), testDeps(verifyPending), PAY)).toEqual({
      state: 'inconsistent',
    });
    expect(names(svc2)).not.toContain('rpc:confirm_payment');
  });

  it('EC-PAY-01 : SasPay en panne pendant la relecture : 502 payment_provider_error, rien d’écrit', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const checkoutId = await paidSession(fake);
    fake.breakReads(1);
    const svc = new FakeClient().reply(payRow('pending', checkoutId));
    const error = await onPaymentConfirmed(ctxOf(svc), testDeps(fake), PAY).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'payment_provider_error', status: 502 });
    expect(names(svc)).toEqual(['payments']);
  });

  it('ADD_ON ignoré par le compte SasPay : le prix seul est débité, le paiement est quand même confirmé', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    fake.ignoreAddOn = true;
    const deps = testDeps(fake);
    const checkoutId = await paidSession(fake);
    const svc = new FakeClient().reply(
      payRow('pending', checkoutId),
      ok(true),
      confirmation(),
      ok(true),
    );
    expect(await onPaymentConfirmed(ctxOf(svc), deps, PAY)).toMatchObject({ outcome: 'applied' });
    expect(argsOf(svc, 'rpc:confirm_payment')).toMatchObject({
      p_requested_amount: 7000,
      p_debited_amount: 7000,
      p_fee_mode: 'DEDUCTED',
    });
    expect(deps.receipts).toHaveLength(1);
  });
});

/** Copie les méthodes d'une instance dans un objet simple (le spread d'une classe ne les emporte pas). */
function bindAll(fake: FakeSaspay): SaspayPort {
  return {
    createCheckout: (i) => fake.createCheckout(i),
    getCheckoutStatus: (id) => fake.getCheckoutStatus(id),
    verifyTransaction: (id) => fake.verifyTransaction(id),
    cancelCheckout: (id) => fake.cancelCheckout(id),
  };
}
