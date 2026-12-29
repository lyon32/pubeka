import { describe, expect, it } from 'vitest';
import { AppError } from '@pubeka/contracts';
import type { ListCursorCodec } from '../campaigns/sync/campaign-lists';
import { FakeClient } from '../fake-client.test-helper';
import { memberCtx, ok, WS } from '../meta/meta.test-helper';
import { getPayment, listPayments } from './payment-views';

const codec: ListCursorCodec = {
  seal: (key) => JSON.stringify(key),
  open: (token) => {
    try {
      const parsed: unknown = JSON.parse(token);
      return typeof parsed === 'object' &&
        parsed !== null &&
        'id' in parsed &&
        'created_at' in parsed
        ? { id: String(parsed.id), created_at: String(parsed.created_at) }
        : null;
    } catch {
      return null;
    }
  },
};

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const row = (n: number, over: Record<string, unknown> = {}) => ({
  id: ID(n),
  purpose: 'subscription',
  plan_code: 'pro',
  credits_qty: null,
  amount_xaf: 12000,
  fees_xaf: 300,
  debited_xaf: 12300,
  status: 'succeeded',
  paid_at: '2026-10-14T10:00:00Z',
  created_at: `2026-10-${String(10 + n)}T10:00:00Z`,
  ...over,
});
const withDb = (
  db: FakeClient,
  role: 'owner' | 'editor' | 'viewer' = 'owner',
  svc: FakeClient = new FakeClient().reply(ok([])),
) => memberCtx(db, svc, role);
async function codeOf(promise: Promise<unknown>): Promise<AppError> {
  const error = await promise.catch((e: unknown) => e);
  if (!(error instanceof AppError)) throw new Error('AppError attendue');
  return error;
}

describe('TR-SEC-05 : historique et lecture d’un paiement', () => {
  it('succès : frais et total débité d’un paiement confirmé, filtre par espace, liste de colonnes', async () => {
    const db = new FakeClient().reply(ok([row(2), row(1)]));
    const page = await listPayments(withDb(db), {}, codec);
    expect(page.data[0]).toMatchObject({
      id: ID(2),
      fees_xaf: 300,
      debited_xaf: 12300,
      plan_code: 'pro',
    });
    expect(page.next_cursor).toBeNull();
    const ops = db.calls[0]?.ops ?? [];
    expect(ops).toContainEqual(['eq', 'workspace_id', WS]);
    const select = ops.find(([op]) => op === 'select')?.[1];
    expect(String(select)).not.toContain('*');
    for (const secret of [
      'raw_webhook',
      'provider_',
      'idempotency_key',
      'review_reason',
      'checkout_url',
    ]) {
      expect(String(select)).not.toContain(secret);
    }
  });

  it('frais et total débité nuls tant que le paiement n’est pas confirmé (en attente, échoué, expiré, manuel)', async () => {
    for (const status of ['pending', 'failed', 'expired', 'manual']) {
      const db = new FakeClient().reply(
        ok([row(1, { status, fees_xaf: 0, debited_xaf: status === 'manual' ? 12300 : null })]),
      );
      const [view] = (await listPayments(withDb(db), {}, codec)).data;
      expect(view).toMatchObject({ status, fees_xaf: null, debited_xaf: null });
    }
  });

  it('pagination : un curseur scellé reprend après la dernière ligne', async () => {
    const db = new FakeClient().reply(ok([row(3), row(2), row(1)]));
    const page = await listPayments(withDb(db), { limit: 2 }, codec);
    expect(page.data.map((p) => p.id)).toEqual([ID(3), ID(2)]);
    expect(page.next_cursor).not.toBeNull();
    const next = new FakeClient().reply(ok([row(1)]), ok([]));
    await listPayments(withDb(next), { limit: 2, cursor: page.next_cursor ?? '' }, codec);
    expect(next.calls[0]?.ops).toContainEqual(['lt', 'id', ID(2)]);
  });

  it('400 : curseur falsifié, limite hors bornes', async () => {
    for (const input of [{ cursor: 'faux' }, { limit: 0 }, { limit: 101 }]) {
      const error = await codeOf(listPayments(withDb(new FakeClient()), input, codec));
      expect(error).toMatchObject({ code: 'validation_failed' });
    }
  });

  it('403 : éditeur et lecteur ne voient pas les paiements', async () => {
    for (const role of ['editor', 'viewer'] as const) {
      const db = new FakeClient();
      expect(await codeOf(listPayments(withDb(db, role), {}, codec))).toMatchObject({
        code: 'role_insufficient',
      });
      expect(await codeOf(getPayment(withDb(db, role), ID(1)))).toMatchObject({
        code: 'role_insufficient',
      });
      expect(db.calls).toHaveLength(0);
    }
  });

  it('lecture d’un paiement : succès', async () => {
    const db = new FakeClient().reply(ok([row(1)]));
    expect(await getPayment(withDb(db), ID(1))).toMatchObject({ id: ID(1), status: 'succeeded' });
    expect(db.calls[0]?.ops).toContainEqual(['eq', 'workspace_id', WS]);
  });

  it('404 : paiement d’un autre espace, inconnu ou identifiant mal formé', async () => {
    expect(await codeOf(getPayment(withDb(new FakeClient().reply(ok([]))), ID(9)))).toMatchObject({
      code: 'not_found',
    });
    const db = new FakeClient();
    expect(await codeOf(getPayment(withDb(db), 'pas-un-uuid'))).toMatchObject({
      code: 'not_found',
    });
    expect(db.calls).toHaveLength(0);
  });

  it('EC-CAMP-09, EC-TEAM-07 : le résultat du choix (Pages, membres) est relu au nom du serveur, filtré par espace, pour les paiements réglés seulement', async () => {
    const db = new FakeClient().reply(ok([row(2), row(1, { status: 'pending' })]));
    const svc = new FakeClient().reply(
      ok([{ id: ID(2), pages_outcome: 'choice_missing', members_outcome: 'applied' }]),
    );
    const [paid, pending] = (await listPayments(withDb(db, 'owner', svc), {}, codec)).data;
    expect(paid).toMatchObject({ pages_status: 'choice_missing', members_status: 'applied' });
    expect(pending).toMatchObject({ pages_status: null, members_status: null });
    expect(svc.calls[0]?.ops).toContainEqual(['eq', 'workspace_id', WS]);
    expect(svc.calls[0]?.ops).toContainEqual(['in', 'id', [ID(2)]]);
    // Jamais lu au nom du navigateur : la liste de colonnes du client ne contient pas ces colonnes.
    const select = db.calls[0]?.ops.find(([op]) => op === 'select')?.[1];
    expect(String(select)).not.toContain('outcome');
  });

  it('un paiement de crédits réglé : aucun résultat de choix (null)', async () => {
    const db = new FakeClient().reply(ok([row(1, { purpose: 'credits', plan_code: null })]));
    const svc = new FakeClient().reply(
      ok([{ id: ID(1), pages_outcome: null, members_outcome: null }]),
    );
    const view = await getPayment(withDb(db, 'owner', svc), ID(1));
    expect(view).toMatchObject({ pages_status: null, members_status: null });
  });
});
