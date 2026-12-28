import { FakeSaspay, SaspayError, type SaspayPort } from '@pubeka/billing';
import { describe, expect, it } from 'vitest';
import { AppError } from '@pubeka/contracts';
import { FakeClient } from '../fake-client.test-helper';
import { memberCtx, NOW, ok } from '../meta/meta.test-helper';
import { confirmation, PAY, payRow, testDeps } from './payment.test-helper';
import { readPayment } from './payment-status';

const view = (status: string) => ({
  id: PAY,
  purpose: 'subscription',
  plan_code: 'pro',
  credits_qty: null,
  amount_xaf: 12000,
  fees_xaf: 0,
  debited_xaf: null,
  status,
  paid_at: null,
  created_at: '2026-10-14T09:00:00Z',
});
const input = {
  amountXaf: 12000,
  description: 'Pubeka Pro',
  customerEmail: 'awa@example.com',
  customerName: 'Awa',
  returnUrl: 'https://app.pubeka.test/abonnement/verification',
};
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const names = (c: FakeClient) => c.calls.map((x) => x.target);

describe('EC-PAY-02 : la lecture d’un paiement en attente relit chez SasPay, au plus une fois toutes les 15 secondes', () => {
  it('relue (jamais lue ou lue il y a plus de 15 s) : un paiement payé chez SasPay est confirmé, la réponse montre le nouvel état', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const { checkoutId } = await fake.createCheckout(input);
    fake.pay(checkoutId, 'success');
    const db = new FakeClient().reply(ok([view('pending')]), ok([view('succeeded')]));
    const svc = new FakeClient().reply(
      ok([{ last_checked_at: ago(20_000), provider_checkout_id: checkoutId }]),
      payRow('pending', checkoutId),
      ok(true),
      confirmation(),
      ok(true),
      ok([{ id: PAY, pages_outcome: 'not_needed', members_outcome: 'not_needed' }]), // résultat du choix, relu pour la réponse
    );
    const result = await readPayment(memberCtx(db, svc), testDeps(fake), PAY);
    expect(result.status).toBe('succeeded');
    expect(names(svc)).toContain('rpc:confirm_payment');
  });

  it('lue il y a moins de 15 s : aucun appel à SasPay (l’écran peut interroger sans saturer les 300 requêtes par minute)', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const db = new FakeClient().reply(ok([view('pending')]));
    const svc = new FakeClient().reply(
      ok([{ last_checked_at: ago(5_000), provider_checkout_id: 'fake_checkout_1' }]),
    );
    const result = await readPayment(memberCtx(db, svc), testDeps(fake), PAY);
    expect(result.status).toBe('pending');
    expect(fake.calls).toEqual([]);
  });

  it('déjà réglé ou fermé : aucune relecture', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    for (const status of ['succeeded', 'manual', 'expired', 'failed']) {
      const svc = new FakeClient().reply(ok([]));
      await readPayment(
        memberCtx(new FakeClient().reply(ok([view(status)])), svc),
        testDeps(fake),
        PAY,
      );
      // Aucune relecture ni écriture : le seul appel du serveur est la lecture du résultat du choix, d'un paiement réglé seulement.
      expect(names(svc)).toEqual(status === 'succeeded' ? ['payments'] : []);
    }
    expect(fake.calls).toEqual([]);
  });

  it('SasPay en panne : la lecture rend quand même l’état connu (jamais 502 à l’écran), et la tentative est notée pour espacer la suivante', async () => {
    const down: SaspayPort = {
      createCheckout: () => Promise.reject(new SaspayError('unavailable', 'panne')),
      getCheckoutStatus: () => Promise.reject(new SaspayError('unavailable', 'panne')),
      verifyTransaction: () => Promise.reject(new SaspayError('unavailable', 'panne')),
      cancelCheckout: () => Promise.reject(new SaspayError('unavailable', 'panne')),
    };
    const db = new FakeClient().reply(ok([view('pending')]), ok([view('pending')]));
    const svc = new FakeClient().reply(
      ok([{ last_checked_at: null, provider_checkout_id: 'fake_checkout_1' }]),
      payRow('pending', 'fake_checkout_1'),
      ok(true),
    );
    const result = await readPayment(memberCtx(db, svc), testDeps(down), PAY);
    expect(result.status).toBe('pending');
    expect(names(svc)).toContain('rpc:mark_payment_checked');
  });

  it('autre espace ou rôle : not_found et role_insufficient, avant toute relecture', async () => {
    const fake = new FakeSaspay({ now: () => NOW });
    const svc = new FakeClient();
    const other = await readPayment(
      memberCtx(new FakeClient().reply(ok([])), svc),
      testDeps(fake),
      PAY,
    ).catch((e: unknown) => e);
    expect(other).toBeInstanceOf(AppError);
    expect(other).toMatchObject({ code: 'not_found' });
    const editor = await readPayment(
      memberCtx(new FakeClient(), svc, 'editor'),
      testDeps(fake),
      PAY,
    ).catch((e: unknown) => e);
    expect(editor).toMatchObject({ code: 'role_insufficient' });
    expect(svc.calls).toEqual([]);
  });
});
