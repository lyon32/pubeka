import { FakeSaspay, SaspayError, type SaspayPort } from '@pubeka/billing';
import { describe, expect, it } from 'vitest';
import type { ServiceCtx } from '../context';
import { FakeClient, type FakeResponse } from '../fake-client.test-helper';
import { NOW, ok } from '../meta/meta.test-helper';
import { confirmation, OLD, PAY, payRow, testDeps, WORKSPACE } from './payment.test-helper';
import { sweepPayments } from './payment-sweep';

const ctxOf = (svc: FakeClient): ServiceCtx => ({
  requestId: 'req_TEST',
  svc: svc.asService(),
  now: () => NOW,
});
const names = (svc: FakeClient): string[] => svc.calls.map((c) => c.target);
const argsOf = (svc: FakeClient, target: string): unknown =>
  svc.calls.find((c) => c.target === target)?.ops.find(([op]) => op === 'args')?.[1];
const input = {
  amountXaf: 7000,
  description: 'Pubeka Pro',
  customerEmail: 'awa@example.com',
  customerName: 'Awa',
  returnUrl: 'https://app.pubeka.test/abonnement/verification',
};
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const HOUR = 3_600_000;

/** Copie les méthodes d'une instance dans un objet simple. */
function bindAll(fake: FakeSaspay): SaspayPort {
  return {
    createCheckout: (i) => fake.createCheckout(i),
    getCheckoutStatus: (id) => fake.getCheckoutStatus(id),
    verifyTransaction: (id) => fake.verifyTransaction(id),
    cancelCheckout: (id) => fake.cancelCheckout(id),
  };
}

/** Ordre des lectures d'une passe : en attente, fermés (proches puis lointains), webhooks, reçus, alertes. */
function pass(steps: {
  webhooks?: unknown[];
  pending?: unknown[];
  closedNear?: unknown[];
  closedFar?: unknown[];
  receipts?: unknown[];
  alerts?: unknown[];
}) {
  const stage = (rows: unknown[] | undefined, after: FakeResponse[] = []) => [
    ok(rows ?? []),
    ...after,
  ];
  return {
    ...steps,
    replies: (between: Record<string, FakeResponse[]> = {}): FakeResponse[] => [
      ...stage(steps.pending, between.pending),
      ...stage(steps.closedNear, between.closedNear),
      ...stage(steps.closedFar, between.closedFar),
      ...stage(steps.webhooks, between.webhooks),
      ...stage(steps.receipts, between.receipts),
      ...stage(steps.alerts, between.alerts),
    ],
  };
}
const pendingRow = (over: Record<string, unknown> = {}) => ({
  id: PAY,
  workspace_id: WORKSPACE,
  provider_checkout_id: 'fake_checkout_1',
  checkout_expires_at: null,
  created_at: ago(30 * 60_000),
  ...over,
});

describe('EC-PAY-02 : la tâche des paiements ne laisse rien en suspens', () => {
  it('une passe vide ne fait aucun appel à SasPay et rend un bilan de nombres seulement', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const svc = new FakeClient().reply(...pass({}).replies());
    const report = await sweepPayments(ctxOf(svc), testDeps(fake));
    expect(report).toEqual({
      webhooks: 0,
      webhooksAbandoned: 0,
      reviewed: 0,
      settled: 0,
      closed: 0,
      cancelled: 0,
      expiredWithoutSession: 0,
      closedReread: 0,
      inconsistent: 0,
      receipts: 0,
      alerts: 0,
      more: false,
      failed: {},
    });
    expect(fake.calls).toEqual([]);
  });

  it('un paiement en attente est relu, et confirmé si SasPay dit payé (le webhook s’est perdu)', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'success');
    const deps = testDeps(fake);
    const svc = new FakeClient().reply(
      ...pass({ pending: [pendingRow({ provider_checkout_id: checkoutId })] }).replies({
        pending: [payRow('pending', checkoutId), ok(true), confirmation(), ok(true)],
      }),
    );
    const report = await sweepPayments(ctxOf(svc), deps);
    expect(report).toMatchObject({ reviewed: 1, settled: 1, failed: {} });
    expect(argsOf(svc, 'rpc:confirm_payment')).toMatchObject({ p_payment: PAY });
    expect(deps.receipts).toHaveLength(1);
  });

  it('sans session depuis plus de 10 minutes : expirée (la place est libérée) ; plus récente : laissée', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const svc = new FakeClient().reply(
      ...pass({
        pending: [
          pendingRow({ provider_checkout_id: null, created_at: ago(11 * 60_000) }),
          pendingRow({
            id: '66666666-6666-4666-8666-666666666666',
            provider_checkout_id: null,
            created_at: ago(5 * 60_000),
          }),
        ],
      }).replies({ pending: [ok(true), ok(true)] }),
    );
    const report = await sweepPayments(ctxOf(svc), testDeps(fake));
    expect(report).toMatchObject({ expiredWithoutSession: 1, reviewed: 0 });
    expect(names(svc).filter((n) => n === 'rpc:expire_payment')).toHaveLength(1);
    // La ligne récente est notée comme relue : elle ne reste pas en tête du lot suivant (pas de famine).
    expect(names(svc).filter((n) => n === 'rpc:mark_payment_checked')).toHaveLength(1);
    expect(fake.calls).toEqual([]);
  });

  it('à 24 h : la session est ANNULÉE chez SasPay d’abord, puis seulement la ligne est expirée', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const { checkoutId } = await fake.createCheckout(input);
    const svc = new FakeClient().reply(
      ...pass({
        pending: [pendingRow({ provider_checkout_id: checkoutId, created_at: ago(25 * HOUR) })],
      }).replies({ pending: [ok(true)] }),
    );
    const report = await sweepPayments(ctxOf(svc), testDeps(fake));
    expect(report).toMatchObject({ cancelled: 1, reviewed: 0 });
    expect(fake.calls.map((c) => c.operation)).toEqual(['createCheckout', 'cancelCheckout']);
    expect(fake.session(checkoutId)?.status).toBe('CANCELLED');
    expect(names(svc)).toContain('rpc:expire_payment');
  });

  it('fin de session atteinte avant 24 h (montée) : même chose', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const { checkoutId } = await fake.createCheckout(input);
    const svc = new FakeClient().reply(
      ...pass({
        pending: [
          pendingRow({
            provider_checkout_id: checkoutId,
            created_at: ago(2 * HOUR),
            checkout_expires_at: ago(60_000),
          }),
        ],
      }).replies({ pending: [ok(true)] }),
    );
    expect(await sweepPayments(ctxOf(svc), testDeps(fake))).toMatchObject({ cancelled: 1 });
  });

  it('annulation refusée (le client vient de payer) : on RELIT et on confirme, on n’expire pas', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'success');
    const svc = new FakeClient().reply(
      ...pass({
        pending: [pendingRow({ provider_checkout_id: checkoutId, created_at: ago(25 * HOUR) })],
      }).replies({ pending: [payRow('pending', checkoutId), ok(true), confirmation(), ok(true)] }),
    );
    const report = await sweepPayments(ctxOf(svc), testDeps(fake));
    expect(report).toMatchObject({ cancelled: 0, reviewed: 1, settled: 1 });
    expect(names(svc)).not.toContain('rpc:expire_payment');
    expect(names(svc)).toContain('rpc:confirm_payment');
  });

  it('annulation incertaine (coupure) : rien n’est expiré, l’échec est compté, la passe suivante recommence', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const broken: SaspayPort = {
      createCheckout: (i) => fake.createCheckout(i),
      getCheckoutStatus: (id) => fake.getCheckoutStatus(id),
      verifyTransaction: (id) => fake.verifyTransaction(id),
      cancelCheckout: () => Promise.reject(new SaspayError('uncertain', 'coupure')),
    };
    const svc = new FakeClient().reply(
      // La cause de l'échec est notée comme relue (réponse du marquage) : elle ne repasse pas en tête avant une minute.
      ...pass({ pending: [pendingRow({ created_at: ago(25 * HOUR) })] }).replies({
        pending: [ok(true)],
      }),
    );
    const report = await sweepPayments(ctxOf(svc), testDeps(broken));
    expect(report.failed).toEqual({ 'payment_provider_error:uncertain': 1 });
    expect(names(svc)).not.toContain('rpc:expire_payment');
  });

  it('une session que SasPay ne connaît plus ne revient pas à chaque passe : à 24 h la ligne est fermée (annulation « introuvable »)', async () => {
    const gone: SaspayPort = {
      ...bindAll(new FakeSaspay({ now: () => NOW })),
      cancelCheckout: () => Promise.reject(new SaspayError('not_found', 'inconnue', 404)),
    };
    const svc = new FakeClient().reply(
      ...pass({ pending: [pendingRow({ created_at: ago(25 * HOUR) })] }).replies({
        pending: [ok(true)],
      }),
    );
    const report = await sweepPayments(ctxOf(svc), testDeps(gone));
    expect(report).toMatchObject({ cancelled: 1, failed: {} });
    expect(names(svc)).toContain('rpc:expire_payment');
  });

  it('un seul lot borné par passe : une seule lecture des paiements en attente, sans page ni identifiant de reprise', async () => {
    const svc = new FakeClient().reply(...pass({}).replies());
    await sweepPayments(ctxOf(svc), testDeps(new FakeSaspay({ now: () => NOW })));
    const reads = svc.calls.filter((c) => c.target === 'rpc:payments_to_review');
    expect(reads).toHaveLength(1);
    expect(reads[0]?.ops.find(([op]) => op === 'args')?.[1]).toEqual({
      p_before: ago(60_000),
      p_limit: 30,
    });
    expect(names(svc).filter((n) => n === 'rpc:saspay_webhooks_to_retry')).toHaveLength(1);
  });

  it('EC-PAY-02 : beaucoup de webhooks inconnus : chaque session n’est lue qu’UNE fois par passe, et le paiement en attente payé est activé dans la même passe', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const unpaid1 = (await fake.createCheckout(input)).checkoutId;
    const unpaid2 = (await fake.createCheckout(input)).checkoutId;
    const paid = (await fake.createCheckout(input)).checkoutId;
    fake.pay(paid, 'success');
    const webhook = (n: number) => ({
      id: `w${String(n)}`,
      event: 'transaction.success',
      transaction_id: `inconnue_${String(n)}`,
      reference: null,
      attempts: 0,
    });
    const candidates = ok([
      { id: PAY, provider_checkout_id: unpaid1 },
      { id: OLD, provider_checkout_id: unpaid2 },
    ]);
    const svc = new FakeClient().reply(
      ...pass({
        pending: [pendingRow({ provider_checkout_id: paid })],
        webhooks: [1, 2, 3, 4, 5].map(webhook),
      }).replies({
        pending: [payRow('pending', paid), ok(true), confirmation(), ok(true)],
        // par webhook : transaction liée ? non ; candidats ; clôture en échec (rien trouvé)
        webhooks: [1, 2, 3, 4, 5].flatMap(() => [ok([]), candidates, ok(true)]),
      }),
    );
    const report = await sweepPayments(ctxOf(svc), testDeps(fake));
    expect(report).toMatchObject({ reviewed: 1, settled: 1, failed: {} });
    const reads = fake.calls.filter((c) => c.operation === 'getCheckoutStatus');
    // 1 (le paiement en attente) + 2 (les sessions candidates, lues une fois pour les cinq webhooks) : jamais 5 × 2.
    expect(reads).toHaveLength(3);
  });

  it('argent reçu APRÈS la fermeture : un paiement expiré chez nous est relu (72 h) et confirmé', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'success');
    const svc = new FakeClient().reply(
      // Les deux lectures (proches, lointains) précèdent les relectures : les réponses des relectures suivent la seconde.
      ...pass({ closedNear: [{ id: PAY }] }).replies({
        closedFar: [payRow('expired', checkoutId), ok(true), confirmation(), ok(true)],
      }),
    );
    const report = await sweepPayments(ctxOf(svc), testDeps(fake));
    expect(report).toMatchObject({ closedReread: 1, failed: {} });
    expect(argsOf(svc, 'rpc:confirm_payment')).toMatchObject({ p_payment: PAY });
  });

  it('les fermés sont cherchés en deux bandes : 30 min d’écart jusqu’à 36 h, 3 h jusqu’à 72 h', async () => {
    const svc = new FakeClient().reply(...pass({}).replies());
    await sweepPayments(ctxOf(svc), testDeps(new FakeSaspay({ now: () => NOW })));
    const closed = svc.calls.filter((c) => c.target === 'payments').slice(0, 2);
    expect(closed[0]?.ops).toContainEqual(['gte', 'created_at', ago(36 * HOUR)]);
    expect(closed[0]?.ops).toContainEqual([
      'or',
      `last_checked_at.is.null,last_checked_at.lte.${ago(30 * 60_000)}`,
    ]);
    expect(closed[1]?.ops).toContainEqual(['gte', 'created_at', ago(72 * HOUR)]);
    expect(closed[1]?.ops).toContainEqual(['lt', 'created_at', ago(36 * HOUR)]);
    expect(closed[1]?.ops).toContainEqual([
      'or',
      `last_checked_at.is.null,last_checked_at.lte.${ago(3 * HOUR)}`,
    ]);
  });

  it('un webhook gardé est retraité, puis clos ; sans paiement trouvé il reste à reprendre, puis est abandonné après 50 essais', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'success');
    const tx = fake.session(checkoutId)?.transactionId ?? '';
    const row = (id: string, attempts: number, transaction: string) => ({
      id,
      event: 'transaction.success',
      transaction_id: transaction,
      reference: null,
      attempts,
    });
    const svc = new FakeClient().reply(
      ...pass({
        webhooks: [row('w1', 1, tx), row('w2', 3, 'inconnue'), row('w3', 49, 'inconnue')],
      }).replies({
        webhooks: [
          // w1 : transaction liée, relue, confirmée, close
          ok([{ id: PAY }]),
          payRow('pending', checkoutId),
          ok(true),
          confirmation(),
          ok(true),
          ok(true),
          // w2 : introuvable → reste à reprendre (échec compté en base)
          ok([]),
          ok([]),
          ok(true),
          // w3 : introuvable après 50 essais → abandonné
          ok([]),
          ok([]),
          ok(true),
        ],
      }),
    );
    const report = await sweepPayments(ctxOf(svc), testDeps(fake));
    expect(report).toMatchObject({ webhooks: 1, webhooksAbandoned: 1, failed: {} });
    const finishes = svc.calls
      .filter((c) => c.target === 'rpc:finish_saspay_webhook')
      .map((c) => c.ops.find(([op]) => op === 'args')?.[1]);
    expect(finishes).toMatchObject([
      { p_id: 'w1', p_ok: true },
      { p_id: 'w2', p_ok: false, p_error: 'no_candidate' },
      { p_id: 'w3', p_ok: true },
    ]);
  });

  it('EC-PAY-12 : reçus et alertes non partis sont renvoyés puis marqués', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const deps = testDeps(fake);
    const svc = new FakeClient().reply(
      ...pass({
        receipts: [{ id: PAY, workspace_id: WORKSPACE }],
        alerts: [
          {
            id: '66666666-6666-4666-8666-666666666666',
            workspace_id: WORKSPACE,
            review_reason: 'amount_mismatch: attendu 7000, relu 5000',
          },
        ],
      }).replies({ receipts: [], alerts: [] }),
    );
    // Les marquages (un par envoi) viennent après les deux lectures : on les programme à la fin.
    svc.reply(ok(true), ok(true));
    const report = await sweepPayments(ctxOf(svc), deps);
    expect(report).toMatchObject({ receipts: 1, alerts: 1, failed: {} });
    expect(deps.receipts).toEqual([{ paymentId: PAY, workspaceId: WORKSPACE }]);
    expect(deps.alerts).toEqual([
      {
        paymentId: '66666666-6666-4666-8666-666666666666',
        workspaceId: WORKSPACE,
        reason: 'amount_mismatch',
        notifyCustomer: false,
      },
    ]);
  });

  it('un envoi qui échoue n’est pas compté, n’est pas marqué, et n’arrête pas la passe', async () => {
    const deps = testDeps(new FakeSaspay({ now: () => NOW }));
    deps.sendReceipt = () => Promise.reject(new Error('Resend : statut 500'));
    const svc = new FakeClient().reply(
      ...pass({ receipts: [{ id: PAY, workspace_id: WORKSPACE }] }).replies(),
    );
    const report = await sweepPayments(ctxOf(svc), deps);
    expect(report.receipts).toBe(0);
    expect(report.failed).toEqual({ receipt_not_sent: 1 });
    expect(names(svc)).not.toContain('rpc:mark_payment_notified');
  });

  it('un échec n’arrête pas les autres paiements ; une limite de débit SasPay arrête les lectures de la passe', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const a = await fake.createCheckout(input);
    const b = await fake.createCheckout(input);
    let reads = 0;
    const limited: SaspayPort = {
      createCheckout: (i) => fake.createCheckout(i),
      verifyTransaction: (id) => fake.verifyTransaction(id),
      cancelCheckout: (id) => fake.cancelCheckout(id),
      getCheckoutStatus: (id) => {
        reads += 1;
        return reads === 1
          ? Promise.reject(new SaspayError('unavailable', 'panne'))
          : fake.getCheckoutStatus(id);
      },
    };
    const svc = new FakeClient().reply(
      ...pass({
        pending: [
          pendingRow({ provider_checkout_id: a.checkoutId }),
          pendingRow({
            id: '66666666-6666-4666-8666-666666666666',
            provider_checkout_id: b.checkoutId,
          }),
        ],
      }).replies({
        pending: [
          payRow('pending', a.checkoutId),
          ok(true),
          payRow('pending', b.checkoutId),
          ok(true),
        ],
      }),
    );
    const report = await sweepPayments(ctxOf(svc), testDeps(limited));
    expect(report.failed).toEqual({ 'payment_provider_error:unavailable': 1 });
    expect(report.reviewed).toBe(1);

    const tooMany: SaspayPort = {
      ...limited,
      getCheckoutStatus: () => Promise.reject(new SaspayError('rate_limited', '429', 429)),
    };
    const svc2 = new FakeClient().reply(
      ...pass({
        pending: [
          pendingRow({ provider_checkout_id: a.checkoutId }),
          pendingRow({
            id: '66666666-6666-4666-8666-666666666666',
            provider_checkout_id: b.checkoutId,
          }),
        ],
      }).replies({ pending: [payRow('pending', a.checkoutId), ok(true)] }),
    );
    const limitedReport = await sweepPayments(ctxOf(svc2), testDeps(tooMany));
    expect(limitedReport.failed).toEqual({ 'payment_provider_error:rate_limited': 1 });
    expect(limitedReport.more).toBe(true);
    expect(names(svc2).filter((n) => n === 'payments').length).toBeLessThan(10);
  });

  it('EC-PAY-04 : session payée mais transaction non confirmée : comptée ; au-delà d’une heure depuis la création, un échec bruyant', async () => {
    const base = new FakeSaspay({ now: () => NOW });
    const { checkoutId } = await base.createCheckout(input);
    base.pay(checkoutId, 'success');
    const notSuccess: SaspayPort = {
      ...bindAll(base),
      verifyTransaction: (id) =>
        base.verifyTransaction(id).then((v) => ({ ...v, status: 'PENDING' as const })),
    };
    const run = async (createdAgo: number) =>
      sweepPayments(
        ctxOf(
          new FakeClient().reply(
            ...pass({
              pending: [
                pendingRow({ provider_checkout_id: checkoutId, created_at: ago(createdAgo) }),
              ],
            }).replies({ pending: [payRow('pending', checkoutId), ok(true)] }),
          ),
        ),
        testDeps(notSuccess),
      );
    const recent = await run(30 * 60_000);
    expect(recent).toMatchObject({ inconsistent: 1, failed: {} });
    const old = await run(2 * HOUR);
    expect(old).toMatchObject({ inconsistent: 1, failed: { payment_inconsistent: 1 } });
  });

  it('une alerte qui ne part pas est comptée en échec (alert_not_sent)', async () => {
    const deps = testDeps(new FakeSaspay({ now: () => NOW }));
    deps.sendAlert = () => Promise.reject(new Error('Resend : statut 500'));
    const svc = new FakeClient().reply(
      ...pass({
        alerts: [{ id: PAY, workspace_id: WORKSPACE, review_reason: 'amount_mismatch: 1' }],
      }).replies(),
    );
    const report = await sweepPayments(ctxOf(svc), deps);
    expect(report.alerts).toBe(0);
    expect(report.failed).toEqual({ alert_not_sent: 1 });
  });

  it('EC-PAY-02 : un fermé dont la relecture échoue est noté relu (il ne reste pas en tête) ; une limite de débit ne note rien', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const { checkoutId } = await fake.createCheckout(input);
    const down: SaspayPort = {
      ...bindAll(fake),
      getCheckoutStatus: () => Promise.reject(new SaspayError('unavailable', 'panne')),
    };
    const run = async (port: SaspayPort) => {
      const svc = new FakeClient().reply(
        ...pass({ closedNear: [{ id: PAY, created_at: ago(2 * HOUR) }] }).replies({
          closedFar: [payRow('expired', checkoutId), ok(true)],
        }),
      );
      const report = await sweepPayments(ctxOf(svc), testDeps(port));
      return { report, marks: names(svc).filter((n) => n === 'rpc:mark_payment_checked').length };
    };
    const failing = await run(down);
    expect(failing.report.failed).toEqual({ 'payment_provider_error:unavailable': 1 });
    expect(failing.marks).toBe(1);
    const limited = await run({
      ...down,
      getCheckoutStatus: () => Promise.reject(new SaspayError('rate_limited', '429', 429)),
    });
    expect(limited.marks).toBe(0);
  });

  it('EC-PAY-12 : les messages sont triés sur le dernier essai (jamais essayés d’abord) puis sur paid_at, et un essai raté est noté', async () => {
    const deps = testDeps(new FakeSaspay({ now: () => NOW }));
    deps.sendReceipt = () => Promise.reject(new Error('Resend : statut 422'));
    const svc = new FakeClient().reply(
      ...pass({ receipts: [{ id: PAY, workspace_id: WORKSPACE }] }).replies({ receipts: [] }),
      ok(true),
    );
    await sweepPayments(ctxOf(svc), deps);
    const reads = svc.calls.filter((c) => c.target === 'payments');
    const orders = reads
      .flatMap((c) => c.ops.filter(([op]) => op === 'order'))
      .map((o) => JSON.stringify(o));
    expect(orders.join('|')).toContain('notice_attempted_at');
    const note = svc.calls.find(
      (c) => c.target === 'payments' && c.ops.some(([op]) => op === 'update'),
    );
    expect(JSON.stringify(note?.ops)).toContain('notice_attempted_at');
  });

  it('une base qui échoue sur une étape n’empêche pas les suivantes', async () => {
    const deps = testDeps(new FakeSaspay({ now: () => NOW }));
    const svc = new FakeClient().reply(
      { data: null, error: { message: 'base indisponible' } },
      ...pass({
        receipts: [{ id: PAY, workspace_id: WORKSPACE }],
      })
        .replies()
        .slice(1),
      ok(true),
    );
    const report = await sweepPayments(ctxOf(svc), deps);
    expect(report.failed).toEqual({ internal_error: 1 });
    expect(report.receipts).toBe(1);
  });
});
