// GET /workspaces/{ws}/payments et /payments/{id} : l'historique et l'état d'un paiement (propriétaire, S25). Lecture au nom du client
// (la RLS s'applique en plus du filtre par espace) avec une LISTE de colonnes : jamais `raw_webhook`, identifiants SasPay, clé
// d'idempotence, motif de revue ni date d'envoi. Frais et total débité restent nuls tant que le paiement n'est pas confirmé.
import { AppError } from '@pubeka/contracts';
import { unwrap, type ChoiceStatus } from '@pubeka/db';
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
  /** Formule payée seulement : ce que le paiement a fait des Pages (`choice_missing` : l'écran demande le choix). `null` sinon. */
  pages_status: ChoiceStatus | null;
  members_status: ChoiceStatus | null;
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

const NO_OUTCOME = { pages_status: null, members_status: null } as const;

function toView(row: PaymentRow, outcome: Outcome = NO_OUTCOME): PaymentView {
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
    ...(confirmed ? outcome : NO_OUTCOME),
  };
}

type Outcome = Pick<PaymentView, 'pages_status' | 'members_status'>;

function choiceOf(value: string | null): ChoiceStatus | null {
  return value === 'not_needed' || value === 'applied' || value === 'choice_missing' ? value : null;
}

/**
 * Le résultat du choix (Pages, membres) n'est pas lisible par le navigateur (colonnes hors de son droit) : relu au nom du serveur, pour des
 * paiements DÉJÀ lus de cet espace (propriétaire vérifié), filtrés par espace.
 */
async function outcomesOf(ctx: MemberCtx, ids: readonly string[]): Promise<Map<string, Outcome>> {
  const out = new Map<string, Outcome>();
  if (ids.length === 0) return out;
  const rows = unwrap(
    await ctx.svc
      .from('payments')
      .select('id, pages_outcome, members_outcome')
      .eq('workspace_id', ctx.workspace.id)
      .in('id', [...ids]),
  );
  for (const row of rows) {
    out.set(row.id, {
      pages_status: choiceOf(row.pages_outcome),
      members_status: choiceOf(row.members_outcome),
    });
  }
  return out;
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
  const outcomes = await outcomesOf(
    ctx,
    page.filter((row) => row.status === 'succeeded').map((row) => row.id),
  );
  return {
    data: page.map((row) => toView(row, outcomes.get(row.id))),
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
  const outcomes = await outcomesOf(ctx, row.status === 'succeeded' ? [row.id] : []);
  return toView(row, outcomes.get(row.id));
}
