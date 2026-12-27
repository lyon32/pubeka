import { FakeSaspay, type SaspayPort } from '@pubeka/billing';
import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import type { ServiceCtx } from '../context';
import { FakeClient } from '../fake-client.test-helper';
import { NOW, ok } from '../meta/meta.test-helper';
import { confirmation, PAY, payRow, testDeps } from './payment.test-helper';
import { receiveSaspayWebhook, resolveAndReview } from './saspay-webhook';

const ctxOf = (svc: FakeClient): ServiceCtx => ({
  requestId: 'req_TEST',
  svc: svc.asService(),
  now: () => NOW,
});
const names = (svc: FakeClient): string[] => svc.calls.map((c) => c.target);
const argsOf = (svc: FakeClient, target: string): unknown =>
  svc.calls.find((c) => c.target === target)?.ops.find(([op]) => op === 'args')?.[1];
const opOf = (svc: FakeClient, table: string, op: string): unknown[] | undefined =>
  svc.calls
    .find((c) => c.target === table)
    ?.ops.find(([name]) => name === op)
    ?.slice(1);

const input = {
  amountXaf: 7000,
  description: 'Pubeka Pro',
  customerEmail: 'awa@example.com',
  customerName: 'Awa',
  returnUrl: 'https://app.pubeka.test/abonnement/verification',
};
const BODY =
  '{"event":"transaction.success","data":{"id":"fake_tx_2","reference":"TXN-1","amount":"7000.00"}}';
const signal = { event: 'transaction.success', transactionId: 'fake_tx_2', amountXaf: 7000 };
const received = ok([{ id: 'w1', state: 'received', is_new: true }]);

async function paid(fake: FakeSaspay): Promise<string> {
  const { checkoutId } = await fake.createCheckout(input);
  fake.pay(checkoutId, 'success');
  return checkoutId;
}

describe('TR-PAY-05 : le webhook SasPay est un signal, jamais une preuve', () => {
  it('webhook.test et événements inconnus : rien n’est enregistré, rien n’est lu chez SasPay, 200 sans effet', async () => {
    for (const event of ['webhook.test', 'transaction.refunded', 'autre']) {
      const svc = new FakeClient();
      const fake = new FakeSaspay({ now: () => NOW });
      const result = await receiveSaspayWebhook(ctxOf(svc), testDeps(fake), BODY, { event });
      expect(result).toEqual({ status: 'ignored' });
      expect(svc.calls).toEqual([]);
      expect(fake.calls).toEqual([]);
    }
  });

  it('une réception déjà traitée ne fait rien : ni lecture chez SasPay ni nouvel effet (EC-PAY-03)', async () => {
    const svc = new FakeClient().reply(ok([{ id: 'w1', state: 'processed', is_new: false }]));
    const fake = new FakeSaspay({ now: () => NOW });
    const result = await receiveSaspayWebhook(ctxOf(svc), testDeps(fake), BODY, signal);
    expect(result).toEqual({ status: 'duplicate' });
    expect(names(svc)).toEqual(['rpc:record_saspay_webhook']);
    expect(fake.calls).toEqual([]);
  });

  it('la réception ne garde que l’empreinte du corps, l’événement, la transaction et la référence : ni numéro de téléphone ni corps', async () => {
    const svc = new FakeClient().reply(received, ok([]), ok([]), ok(true));
    await receiveSaspayWebhook(ctxOf(svc), testDeps(new FakeSaspay({ now: () => NOW })), BODY, {
      ...signal,
      reference: 'TXN-1',
    });
    const sent = argsOf(svc, 'rpc:record_saspay_webhook') as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(
      ['p_at', 'p_body_sha256', 'p_event', 'p_reference', 'p_transaction_id'].sort(),
    );
    expect(sent.p_body_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(svc.calls)).not.toContain('msisdn');
  });

  it('transaction déjà liée à un paiement : c’est lui qui est relu et confirmé, puis la réception est close', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const checkoutId = await paid(fake);
    const svc = new FakeClient().reply(
      received,
      ok([{ id: PAY }]),
      payRow('pending', checkoutId),
      ok(true),
      confirmation(),
      ok(true),
      ok(true),
    );
    const result = await receiveSaspayWebhook(ctxOf(svc), deps, BODY, signal);
    expect(result).toEqual({ status: 'processed' });
    expect(argsOf(svc, 'rpc:confirm_payment')).toMatchObject({ p_payment: PAY });
    expect(argsOf(svc, 'rpc:finish_saspay_webhook')).toMatchObject({ p_id: 'w1', p_ok: true });
    expect(deps.receipts).toHaveLength(1);
  });

  it('transaction inconnue : candidats récents du même montant, la session qui porte CETTE transaction est relue et confirmée', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const other = await fake.createCheckout(input);
    const checkoutId = await paid(fake);
    const theirs = { ...signal, transactionId: fake.session(checkoutId)?.transactionId ?? '' };
    const svc = new FakeClient().reply(
      received,
      ok([]),
      ok([
        { id: '11111111-1111-4111-8111-111111111111', provider_checkout_id: other.checkoutId },
        { id: PAY, provider_checkout_id: checkoutId },
      ]),
      payRow('pending', checkoutId),
      ok(true),
      confirmation(),
      ok(true),
      ok(true),
    );
    const result = await receiveSaspayWebhook(ctxOf(svc), deps, BODY, theirs);
    expect(result).toEqual({ status: 'processed' });
    expect(opOf(svc, 'payments', 'eq')).toEqual(['provider_payment_id', theirs.transactionId]);
    // La recherche est bornée (budget) et restreinte au montant annoncé ; le corps ne sert à rien d'autre.
    const candidates = svc.calls.filter((c) => c.target === 'payments')[1];
    expect(candidates?.ops).toContainEqual(['eq', 'amount_xaf', 7000]);
    expect(candidates?.ops).toContainEqual(['limit', 8]);
    expect(argsOf(svc, 'rpc:confirm_payment')).toMatchObject({
      p_payment: PAY,
      p_transaction_id: theirs.transactionId,
    });
  });

  it('aucun candidat, ou aucune session ne porte cette transaction : réception gardée (200), reprise par la tâche, rien d’activé', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const svcNone = new FakeClient().reply(received, ok([]), ok([]), ok(true));
    expect(await receiveSaspayWebhook(ctxOf(svcNone), deps, BODY, signal)).toEqual({
      status: 'deferred',
    });
    expect(argsOf(svcNone, 'rpc:finish_saspay_webhook')).toMatchObject({
      p_ok: false,
      p_error: 'no_candidate',
    });

    const unrelated = await fake.createCheckout(input);
    const svcOther = new FakeClient().reply(
      received,
      ok([]),
      ok([{ id: PAY, provider_checkout_id: unrelated.checkoutId }]),
      ok(true),
    );
    expect(await receiveSaspayWebhook(ctxOf(svcOther), deps, BODY, signal)).toEqual({
      status: 'deferred',
    });
    expect(names(svcOther)).not.toContain('rpc:confirm_payment');
  });

  it('SasPay en panne pendant la recherche : la réception reste à reprendre et l’erreur remonte (SasPay réessaie)', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const checkoutId = await paid(fake);
    fake.breakReads(5);
    const svc = new FakeClient().reply(
      received,
      ok([]),
      ok([{ id: PAY, provider_checkout_id: checkoutId }]),
      ok(true),
    );
    const error = await receiveSaspayWebhook(ctxOf(svc), testDeps(fake), BODY, signal).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'payment_provider_error', status: 502 });
    expect(argsOf(svc, 'rpc:finish_saspay_webhook')).toMatchObject({ p_ok: false });
  });

  it('une réception échouée relivrée est retraitée (le même corps)', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const checkoutId = await paid(fake);
    const svc = new FakeClient().reply(
      ok([{ id: 'w1', state: 'failed', is_new: false }]),
      ok([{ id: PAY }]),
      payRow('pending', checkoutId),
      ok(true),
      confirmation(),
      ok(true),
      ok(true),
    );
    expect(await receiveSaspayWebhook(ctxOf(svc), testDeps(fake), BODY, signal)).toEqual({
      status: 'processed',
    });
  });

  it('SasPay en panne alors que la transaction est déjà liée : même chose, réception à reprendre', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const checkoutId = await paid(fake);
    fake.breakReads(1);
    const svc = new FakeClient().reply(
      received,
      ok([{ id: PAY }]),
      payRow('pending', checkoutId),
      ok(true),
    );
    await expect(
      receiveSaspayWebhook(ctxOf(svc), testDeps(fake), BODY, signal),
    ).rejects.toMatchObject({ code: 'payment_provider_error' });
    expect(argsOf(svc, 'rpc:finish_saspay_webhook')).toMatchObject({ p_ok: false });
  });
});

describe('resolveAndReview : la même recherche pour le webhook et pour la tâche', () => {
  it('un budget plus grand pour la tâche, sans identifiant de transaction : toute session PAYÉE trouvée est confirmée', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const checkoutId = await paid(fake);
    const svc = new FakeClient().reply(
      ok([{ id: PAY, provider_checkout_id: checkoutId }]),
      payRow('pending', checkoutId),
      ok(true),
      confirmation(),
      ok(true),
    );
    const outcome = await resolveAndReview(ctxOf(svc), deps, {}, 40);
    expect(outcome).toBe('processed');
    const candidates = svc.calls.find((c) => c.target === 'payments');
    expect(candidates?.ops).toContainEqual(['limit', 40]);
    expect(candidates?.ops.some(([op]) => op === 'eq')).toBe(false);
  });

  it('lecture impossible d’une seule session parmi d’autres, la bonne trouvée : confirmée (une panne n’efface pas un succès)', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const checkoutId = await paid(fake);
    const flaky: SaspayPort = {
      createCheckout: (i) => fake.createCheckout(i),
      verifyTransaction: (id) => fake.verifyTransaction(id),
      cancelCheckout: (id) => fake.cancelCheckout(id),
      getCheckoutStatus: (id) =>
        id === 'fake_checkout_broken'
          ? Promise.reject(new Error('coupure'))
          : fake.getCheckoutStatus(id),
    };
    const svc = new FakeClient().reply(
      ok([
        {
          id: '11111111-1111-4111-8111-111111111111',
          provider_checkout_id: 'fake_checkout_broken',
        },
        { id: PAY, provider_checkout_id: checkoutId },
      ]),
      payRow('pending', checkoutId),
      ok(true),
      confirmation(),
      ok(true),
    );
    expect(
      await resolveAndReview(
        ctxOf(svc),
        testDeps(flaky),
        { transactionId: fake.session(checkoutId)?.transactionId ?? '' },
        8,
      ),
    ).toBe('processed');
  });
});
