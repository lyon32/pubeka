import { describe, expect, it } from 'vitest';
import { FakeClient } from '../fake-client.test-helper';
import { ok } from '../meta/meta.test-helper';
import {
  alertMessage,
  createPaymentSenders,
  lateUpgradeMessage,
  MAIL_TIMEOUT_MS,
  receiptMessage,
  resendTransport,
  type MailMessage,
  type PaymentFacts,
} from './payment-mail';
import { PAY, WORKSPACE } from './payment.test-helper';

const facts: PaymentFacts = {
  paymentId: PAY,
  workspaceId: WORKSPACE,
  purpose: 'subscription',
  planCode: 'pro',
  creditsQty: null,
  amountXaf: 7000,
  feesXaf: 175,
  debitedXaf: 7175,
  paidAt: '2026-12-27T10:30:00Z',
  periodEnd: '2027-01-27T10:30:00Z',
};

describe('E-mails du paiement (S25)', () => {
  it('reçu FR : objet, prix, frais SasPay exacts, total débité, date, fin de l’abonnement, référence, aucune TVA', () => {
    const mail = receiptMessage(facts, 'awa@example.com', 'fr');
    expect(mail.to).toBe('awa@example.com');
    expect(mail.subject).toContain('7\u202f175 F');
    for (const part of [
      'Abonnement Pro, un mois',
      'Prix : 7\u202f000 F',
      'Frais de paiement SasPay : 175 F',
      'Total débité : 7\u202f175 F',
      'Date : 27 décembre 2026',
      'Ton abonnement finit le 27 janvier 2027.',
      `Référence : ${PAY}`,
    ]) {
      expect(mail.text).toContain(part);
    }
    expect(mail.text.toLowerCase()).not.toContain('tva');
    expect(mail.idempotencyKey).toBe(`payment-receipt/${PAY}`);
  });

  it('reçu EN, et crédits ajoutés au lieu de la fin d’abonnement', () => {
    const mail = receiptMessage(
      { ...facts, purpose: 'credits', planCode: null, creditsQty: 20, periodEnd: null },
      'awa@example.com',
      'en',
    );
    expect(mail.text).toContain('Item: 20 credits');
    expect(mail.text).toContain('SasPay payment fees: 175 F');
    expect(mail.text).toContain('Total charged: 7,175 F');
    expect(mail.text).toContain('Credits added: 20.');
    expect(mail.text).not.toContain('ends on');
  });

  it('compte SasPay qui a ignoré ADD_ON : le reçu dit 0 frais et le total égale le prix', () => {
    const mail = receiptMessage(
      { ...facts, feesXaf: 0, debitedXaf: 7000 },
      'awa@example.com',
      'fr',
    );
    expect(mail.text).toContain('Frais de paiement SasPay : 0 F');
    expect(mail.text).toContain('Total débité : 7\u202f000 F');
  });

  it('message de montée tardive : le paiement est noté, l’équipe contacte, AUCUNE promesse de remboursement ni de délai', () => {
    for (const locale of ['fr', 'en'] as const) {
      const mail = lateUpgradeMessage({ ...facts, purpose: 'upgrade' }, 'awa@example.com', locale);
      expect(mail.text.toLowerCase()).not.toMatch(/rembours|refund|jours|days|heures|hours|sous /);
      expect(mail.text).toContain(PAY);
      expect(mail.idempotencyKey).toBe(`payment-notice/${PAY}`);
    }
    expect(lateUpgradeMessage(facts, 'a@b.c', 'fr').text).toContain(
      'rien n’a été activé'.replace('’', "'"),
    );
  });

  it('alerte : identifiants, motif en français simple, montants ; ni numéro de téléphone ni adresse du client', () => {
    const mail = alertMessage(facts, 'amount_mismatch', 'gestion@example.com');
    expect(mail.subject).toContain('amount_mismatch');
    expect(mail.text).toContain("Le montant payé n'est pas celui qui était demandé.");
    expect(mail.text).toContain(`Paiement : ${PAY}`);
    expect(mail.text).toContain(`Espace : ${WORKSPACE}`);
    const withoutIds = mail.text.replaceAll(PAY, '').replaceAll(WORKSPACE, '');
    expect(withoutIds).not.toMatch(/msisdn|\+?\d{9,}/);
    expect(alertMessage(facts, 'autre_chose', 'x@y.z').text).toContain(
      'motif inconnu (autre_chose)',
    );
  });
});

describe('createPaymentSenders', () => {
  const paymentRow = {
    id: PAY,
    workspace_id: WORKSPACE,
    purpose: 'subscription',
    plan_code: 'pro',
    credits_qty: null,
    amount_xaf: 7000,
    fees_xaf: 175,
    debited_xaf: 7175,
    paid_at: '2026-12-27T10:30:00Z',
  };
  const owner = (language: string) => [
    ok([paymentRow]),
    ok([{ period_end: '2027-01-27T10:30:00Z' }]),
    ok([{ profile_id: 'u1' }]),
    ok([{ email: 'awa@example.com', ui_language: language }]),
  ];

  it('le reçu part à l’adresse du propriétaire, dans SA langue', async () => {
    const sent: MailMessage[] = [];
    const senders = createPaymentSenders(new FakeClient().reply(...owner('en')).asService(), {
      transport: (m) => {
        sent.push(m);
        return Promise.resolve();
      },
      alertTo: 'gestion@example.com',
    });
    await senders.sendReceipt({ paymentId: PAY, workspaceId: WORKSPACE });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe('awa@example.com');
    expect(sent[0]?.text).toContain('Total charged');
  });

  it('une erreur du fournisseur remonte (le paiement ne sera pas marqué, la tâche reprendra)', async () => {
    const senders = createPaymentSenders(new FakeClient().reply(...owner('fr')).asService(), {
      transport: () => Promise.reject(new Error('Resend : statut 500')),
      alertTo: undefined,
    });
    await expect(senders.sendReceipt({ paymentId: PAY, workspaceId: WORKSPACE })).rejects.toThrow(
      'Resend : statut 500',
    );
  });

  it('adresse d’alerte absente : rien ne part, une erreur est levée (alerte gardée non partie), jamais d’adresse en dur', async () => {
    const sent: MailMessage[] = [];
    const senders = createPaymentSenders(new FakeClient().reply(...owner('fr')).asService(), {
      transport: (m) => {
        sent.push(m);
        return Promise.resolve();
      },
      alertTo: undefined,
    });
    await expect(
      senders.sendAlert({
        paymentId: PAY,
        workspaceId: WORKSPACE,
        reason: 'amount_mismatch',
        notifyCustomer: false,
      }),
    ).rejects.toThrow('PAYMENT_ALERT_EMAIL absente');
    expect(sent).toEqual([]);
  });

  it('montée tardive : l’alerte part à la personne ET le message au client, chacun avec sa clé', async () => {
    const sent: MailMessage[] = [];
    const senders = createPaymentSenders(
      new FakeClient()
        .reply(
          ok([{ ...paymentRow, purpose: 'upgrade' }]),
          ok([{ period_end: '2026-12-01T00:00:00Z' }]),
          ok([{ profile_id: 'u1' }]),
          ok([{ email: 'awa@example.com', ui_language: 'fr' }]),
        )
        .asService(),
      {
        transport: (m) => {
          sent.push(m);
          return Promise.resolve();
        },
        alertTo: 'gestion@example.com',
      },
    );
    await senders.sendAlert({
      paymentId: PAY,
      workspaceId: WORKSPACE,
      reason: 'upgrade_after_period_end',
      notifyCustomer: true,
    });
    expect(sent.map((m) => [m.to, m.idempotencyKey])).toEqual([
      ['gestion@example.com', `payment-alert/${PAY}`],
      ['awa@example.com', `payment-notice/${PAY}`],
    ]);
  });
});

describe('resendTransport', () => {
  it('envoie avec la clé d’idempotence en en-tête ; une erreur du fournisseur ne rend que le statut', async () => {
    const seen: { headers: Record<string, string>; body: string }[] = [];
    const fake = (status: number): typeof fetch =>
      ((_url: string, init: { headers: Record<string, string>; body: string }) => {
        seen.push({ headers: init.headers, body: init.body });
        return Promise.resolve(new Response('{"message":"secret du fournisseur"}', { status }));
      }) as unknown as typeof fetch;
    const message = receiptMessage(facts, 'awa@example.com', 'fr');
    await resendTransport({ apiKey: 're_test', from: 'Pubeka <a@b.c>' }, fake(200))(message);
    expect(seen[0]?.headers['idempotency-key']).toBe(`payment-receipt/${PAY}`);
    const error: unknown = await resendTransport(
      { apiKey: 're_test', from: 'x' },
      fake(422),
    )(message).catch((e: unknown) => e);
    expect((error as Error).message).toBe('Resend : statut 422');
  });

  it('EC-PAY-12 : l’appel a un délai maximal (le webhook ne reste jamais bloqué par l’e-mail)', () => {
    let signal: AbortSignal | null | undefined;
    const hanging = ((_url: string, init: { signal?: AbortSignal | null }) => {
      signal = init.signal;
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new Error('délai dépassé'));
        });
      });
    }) as unknown as typeof fetch;
    const pending = resendTransport(
      { apiKey: 're_test', from: 'x' },
      hanging,
    )(receiptMessage(facts, 'awa@example.com', 'fr'));
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    expect(MAIL_TIMEOUT_MS).toBe(10_000);
    pending.catch(() => undefined);
  });
});
