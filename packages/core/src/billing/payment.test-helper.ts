// Matériel commun aux tests du paiement SasPay : faux SasPay, envois espionnés, réponses programmées de la base.
import { FakeSaspay, type SaspayPort } from '@pubeka/billing';
import type { FakeResponse } from '../fake-client.test-helper';
import { ok } from '../meta/meta.test-helper';
import type { PaymentAlert, PaymentDeps, PaymentReceipt } from './payment-deps';

export const PAY = '77777777-7777-4777-8777-777777777777';
export const OLD = '88888888-8888-4888-8888-888888888888';
export const KEY = '99999999-9999-4999-8999-999999999999';

export interface TestDeps extends PaymentDeps {
  receipts: PaymentReceipt[];
  alerts: PaymentAlert[];
}

export function testDeps(saspay: SaspayPort = new FakeSaspay()): TestDeps {
  const receipts: PaymentReceipt[] = [];
  const alerts: PaymentAlert[] = [];
  return {
    saspay,
    appUrl: 'https://app.pubeka.test',
    receipts,
    alerts,
    sendReceipt: (r) => {
      receipts.push(r);
      return Promise.resolve();
    },
    sendAlert: (a) => {
      alerts.push(a);
      return Promise.resolve();
    },
  };
}

export const WORKSPACE = '44444444-4444-4444-8444-444444444444';

/** Ligne lue par `onPaymentConfirmed` ; `sent` : dates d'envoi du reçu et de l'alerte (nul = pas parti). */
export const payRow = (
  status: string,
  checkoutId: string | null,
  reviewReason: string | null = null,
  sent: { receipt?: string | null; alert?: string | null } = {},
) =>
  ok([
    {
      id: PAY,
      status,
      workspace_id: WORKSPACE,
      provider_checkout_id: checkoutId,
      review_reason: reviewReason,
      receipt_sent_at: sent.receipt ?? null,
      alert_sent_at: sent.alert ?? null,
    },
  ]);

export function confirmation(over: Record<string, unknown> = {}): FakeResponse {
  return ok([
    {
      outcome: 'applied',
      changed: true,
      reason: null,
      workspace_id: '44444444-4444-4444-8444-444444444444',
      payment_status: 'succeeded',
      effect: 'subscribed',
      plan_code: 'pro',
      period_start: '2026-10-14T10:00:00Z',
      period_end: '2026-11-14T10:00:00Z',
      credits_added: 15,
      pages_status: 'not_needed',
      pages_deactivated: [],
      members_status: 'not_needed',
      members_removed: [],
      ...over,
    },
  ]);
}

export function reservation(over: Record<string, unknown> = {}): FakeResponse {
  return ok([
    {
      outcome: 'created',
      reason: null,
      payment_id: PAY,
      payment_status: 'pending',
      checkout_id: null,
      checkout_url: null,
      checkout_expires_at: null,
      ...over,
    },
  ]);
}
