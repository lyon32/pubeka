// GET /workspaces/{ws}/payments et /payments/{id} : l'historique et l'état d'un paiement (propriétaire, S25). Lecture au nom du client
// (la RLS s'applique en plus du filtre par espace) avec une LISTE de colonnes : jamais `raw_webhook`, identifiants SasPay, clé
// d'idempotence, motif de revue ni date d'envoi. Frais et total débité restent nuls tant que le paiement n'est pas confirmé.
import { AppError } from '@pubeka/contracts';
import { unwrap } from '@pubeka/db';
import type { MemberCtx } from '../context';
import {
  LIST_DEFAULT_LIMIT,
  LIST_MAX_LIMIT,
  type ListCursorCodec,
  type ListCursorKey,
} from '../campaigns/sync/campaign-lists';
import { assertRole } from '../workspaces/guards';

export interface PaymentView {
  id: string;
  purpose: 'subscription' | 'upgrade' | 'credits';
  plan_code: 'starter' | 'pro' | 'business' | null;
  credits_qty: number | null;
  amount_xaf: number;
  fees_xaf: number | null;
  debited_xaf: number | null;
  status: 'pending' | 'succeeded' | 'failed' | 'expired' | 'manual';
  paid_at: string | null;
  created_at: string;
}

export interface PaymentListView {
  data: PaymentView[];
  next_cursor: string | null;
}

export interface ListPaymentsInput {
  limit?: number | undefined;
  cursor?: string | undefined;
}

const COLUMNS =
  'id, purpose, plan_code, credits_qty, amount_xaf, fees_xaf, debited_xaf, status, paid_at, created_at';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface PaymentRow {
  id: string;
  purpose: PaymentView['purpose'];
  plan_code: string | null;
  credits_qty: number | null;
  amount_xaf: number;
  fees_xaf: number;
  debited_xaf: number | null;
  status: PaymentView['status'];
  paid_at: string | null;
  created_at: string;
}

function planCodeOf(code: string | null): PaymentView['plan_code'] {
  if (code === null) return null;
  if (code === 'starter' || code === 'pro' || code === 'business') return code;
  throw new AppError('internal_error');
}

function toView(row: PaymentRow): PaymentView {
  const confirmed = row.status === 'succeeded';
  return {
    id: row.id,
    purpose: row.purpose,
    plan_code: planCodeOf(row.plan_code),
    credits_qty: row.credits_qty,
    amount_xaf: row.amount_xaf,
    fees_xaf: confirmed ? row.fees_xaf : null,
    debited_xaf: confirmed ? row.debited_xaf : null,
    status: row.status,
    paid_at: row.paid_at,
    created_at: row.created_at,
  };
}

function invalid(field: string, code: string, message: string): AppError {
  return new AppError('validation_failed', { errors: [{ field, code, message }] });
}

function decodeCursor(cursor: string, codec: ListCursorCodec): ListCursorKey {
  const key = codec.open(cursor);
  if (key === null || Number.isNaN(Date.parse(key.created_at)) || !UUID.test(key.id)) {
    throw invalid('cursor', 'invalid_cursor', 'Curseur invalide');
  }
  return key;
}

export async function listPayments(
  ctx: MemberCtx,
  input: ListPaymentsInput,
  codec: ListCursorCodec,
): Promise<PaymentListView> {
  assertRole(ctx, ['owner']);
  const limit = input.limit ?? LIST_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX_LIMIT) {
    throw invalid('limit', 'out_of_range', `Entier de 1 à ${String(LIST_MAX_LIMIT)} attendu`);
  }
  const key = input.cursor === undefined ? null : decodeCursor(input.cursor, codec);
  const base = () => ctx.db.from('payments').select(COLUMNS).eq('workspace_id', ctx.workspace.id);
  const newest = (query: ReturnType<typeof base>, count: number) =>
    query.order('created_at', { ascending: false }).order('id', { ascending: false }).limit(count);

  // Reprise par la clé (created_at, id) : les lignes du MÊME instant avec un identifiant plus petit, puis les plus anciennes.
  let rows = unwrap(
    await newest(
      key === null ? base() : base().eq('created_at', key.created_at).lt('id', key.id),
      limit + 1,
    ),
  );
  if (key !== null && rows.length < limit + 1) {
    const older = unwrap(
      await newest(base().lt('created_at', key.created_at), limit + 1 - rows.length),
    );
    rows = [...rows, ...older];
  }
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    data: page.map(toView),
    next_cursor:
      rows.length > limit && last !== undefined
        ? codec.seal({ created_at: last.created_at, id: last.id })
        : null,
  };
}

/** Un paiement d'un autre espace, ou inconnu, ou un identifiant mal formé : `not_found`, sans rien dire de plus. */
export async function getPayment(ctx: MemberCtx, paymentId: string): Promise<PaymentView> {
  assertRole(ctx, ['owner']);
  if (!UUID.test(paymentId)) throw new AppError('not_found');
  const rows = unwrap(
    await ctx.db
      .from('payments')
      .select(COLUMNS)
      .eq('workspace_id', ctx.workspace.id)
      .eq('id', paymentId)
      .limit(1),
  );
  const row = rows[0];
  if (row === undefined) throw new AppError('not_found');
  return toView(row);
}
