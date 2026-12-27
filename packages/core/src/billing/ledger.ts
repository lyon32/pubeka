// GET /workspaces/{ws}/credits/ledger : mouvements de crédits du plus récent au plus ancien (propriétaire). Curseur signé (même codec que
// les listes de campagnes) : un curseur falsifié → 400 `validation_failed`. N'expose que les champs de `LedgerEntry`. Les crédits du mois
// sont réglés avant la lecture, pour que l'expiration et l'attribution du jour apparaissent.
import { AppError } from '@pubeka/contracts';
import { settleWorkspaceCredits, unwrap } from '@pubeka/db';
import type { MemberCtx } from '../context';
import {
  LIST_DEFAULT_LIMIT,
  LIST_MAX_LIMIT,
  type ListCursorCodec,
} from '../campaigns/sync/campaign-lists';
import { assertRole } from '../workspaces/guards';

export interface LedgerEntryView {
  id: number;
  bucket: 'monthly' | 'bonus' | 'purchased';
  kind: string;
  amount: number;
  reason: string | null;
  created_at: string;
}

export interface LedgerListView {
  data: LedgerEntryView[];
  next_cursor: string | null;
}

export interface ListLedgerInput {
  limit?: number | undefined;
  cursor?: string | undefined;
}

function invalid(field: string, code: string, message: string): AppError {
  return new AppError('validation_failed', { errors: [{ field, code, message }] });
}

/** Le curseur porte l'identifiant du dernier mouvement lu (croissant avec le temps) : on reprend juste en dessous. */
function decodeCursor(cursor: string, codec: ListCursorCodec): number {
  const key = codec.open(cursor);
  if (
    key === null ||
    Number.isNaN(Date.parse(key.created_at)) ||
    !/^[1-9][0-9]{0,15}$/.test(key.id)
  ) {
    throw invalid('cursor', 'invalid_cursor', 'Curseur invalide');
  }
  return Number(key.id);
}

export async function listCreditLedger(
  ctx: MemberCtx,
  input: ListLedgerInput,
  codec: ListCursorCodec,
): Promise<LedgerListView> {
  assertRole(ctx, ['owner']);
  const limit = input.limit ?? LIST_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX_LIMIT) {
    throw invalid('limit', 'out_of_range', `Entier de 1 à ${String(LIST_MAX_LIMIT)} attendu`);
  }
  const before = input.cursor === undefined ? null : decodeCursor(input.cursor, codec);
  await settleWorkspaceCredits(ctx.svc, ctx.workspace.id, ctx.now().toISOString());
  let query = ctx.db
    .from('credit_ledger')
    .select('id, bucket, kind, amount, reason, created_at')
    .eq('workspace_id', ctx.workspace.id);
  if (before !== null) query = query.lt('id', before);
  const rows = unwrap(await query.order('id', { ascending: false }).limit(limit + 1));
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    data: page.map((row) => ({
      id: row.id,
      bucket: row.bucket,
      kind: row.kind,
      amount: row.amount,
      reason: row.reason,
      created_at: row.created_at,
    })),
    next_cursor:
      rows.length > limit && last !== undefined
        ? codec.seal({ created_at: last.created_at, id: String(last.id) })
        : null,
  };
}
