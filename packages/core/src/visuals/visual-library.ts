// L'atelier des visuels : liste, détail et choix. Toute la mise en forme passe par `presentVisual` (jamais un chemin de stockage).
// Liste et choix lisent avec le client de l'utilisateur (RLS), le détail avec le client service filtré par espace.
import { AppError } from '@pubeka/contracts';
import {
  listVisuals,
  setVisualChosen,
  type ListVisualsFilter,
  type VisualCursor,
  type VisualRow,
} from '@pubeka/db';
import { z } from 'zod';
import type { MemberCtx } from '../context';
import type { GenerationDeps, VisualRecord } from '../generations/ports';
import { assertCanEdit } from './editable';
import { presentVisual, type PublicVisual, type VisualSource } from './visual-view';

/** « Bientôt expirés » : fichiers non utilisés qui échoient dans les 48 heures. */
export const EXPIRING_SOON_MS = 48 * 3600 * 1000;

export const VISUAL_FILTERS = ['chosen', 'used', 'expiring', 'video'] as const;
export type VisualFilter = (typeof VISUAL_FILTERS)[number];

function stringRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string'),
  );
}

export function sourceOfRow(row: VisualRow): VisualSource {
  return {
    id: row.id,
    kind: row.kind === 'video' ? 'video' : 'image',
    scenePath: row.scene_path,
    chosen: row.chosen,
    usedInCampaign: row.used_in_campaign,
    filesExpireAt: row.files_expire_at,
    filesDeleted: row.files_deleted_at !== null,
    purgeClaimed: row.files_purge_claimed_at !== null,
    slot: row.slot,
    createdAt: row.created_at,
    spec: row.spec,
    layers: row.layers,
    renderPaths: stringRecord(row.render_paths),
  };
}

export function sourceOfRecord(r: VisualRecord): VisualSource {
  return {
    id: r.id,
    kind: r.kind,
    scenePath: r.scenePath,
    chosen: r.chosen,
    usedInCampaign: r.usedInCampaign,
    filesExpireAt: r.filesExpireAt,
    filesDeleted: r.filesDeleted,
    purgeClaimed: r.filesPurgeClaimed,
    slot: r.slot,
    createdAt: r.createdAt,
    spec: r.spec,
    layers: r.layers,
    renderPaths: stringRecord(r.renderPaths),
  };
}

// ------------------------------------------------------------------------------------------------------------------ curseur

const cursorSchema = z.strictObject({ c: z.string().min(1).max(64), i: z.string().min(1).max(64) });

export function encodeCursor(cursor: VisualCursor): string {
  return Buffer.from(JSON.stringify({ c: cursor.createdAt, i: cursor.id })).toString('base64url');
}

/** Opaque pour le client. Illisible ou mal formé : `validation_failed`. */
export function decodeCursor(raw: string): VisualCursor {
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    return { createdAt: parsed.c, id: parsed.i };
  } catch {
    throw new AppError('validation_failed', { meta: { reason: 'invalid_cursor' } });
  }
}

// ------------------------------------------------------------------------------------------------------------------- liste

export interface VisualListQuery {
  filter?: VisualFilter;
  includeExpired?: boolean;
  limit?: number;
  cursor?: string;
}

export async function listVisualsView(
  ctx: MemberCtx,
  deps: Pick<GenerationDeps, 'storage'>,
  query: VisualListQuery,
): Promise<{ data: PublicVisual[]; next_cursor: string | null }> {
  const now = ctx.now();
  const filter: ListVisualsFilter = {
    ...(query.filter === 'chosen' ? { chosen: true } : {}),
    ...(query.filter === 'used' ? { used: true } : {}),
    ...(query.filter === 'video' ? { kind: 'video' as const } : {}),
    ...(query.filter === 'expiring'
      ? { expiringBefore: new Date(now.getTime() + EXPIRING_SOON_MS).toISOString() }
      : {}),
    ...(query.includeExpired === true ? { includeGone: true } : {}),
  };
  const page = await listVisuals(ctx.db, {
    workspaceId: ctx.workspace.id,
    ...(query.limit === undefined ? {} : { limit: query.limit }),
    ...(query.cursor === undefined ? {} : { cursor: decodeCursor(query.cursor) }),
    filter,
  });
  const data: PublicVisual[] = [];
  for (const row of page.items) data.push(await presentVisual(deps.storage, sourceOfRow(row), now));
  return { data, next_cursor: page.nextCursor === null ? null : encodeCursor(page.nextCursor) };
}

// ----------------------------------------------------------------------------------------------------------------- détail

/** Un visuel de CET espace, mis en forme. Inconnu ou autre espace : `not_found`. */
export async function presentStored(
  ctx: MemberCtx,
  deps: Pick<GenerationDeps, 'db' | 'storage'>,
  visualId: string,
  options: { download?: boolean } = {},
): Promise<PublicVisual> {
  const record = await deps.db.getVisual(visualId, ctx.workspace.id);
  if (record === null) throw new AppError('not_found');
  return presentVisual(deps.storage, sourceOfRecord(record), ctx.now(), options);
}

/** Détail : fichiers supprimés, réservés par le ménage ou échus : `gone` (410). Tout membre. */
export async function getVisualView(
  ctx: MemberCtx,
  deps: Pick<GenerationDeps, 'db' | 'storage'>,
  visualId: string,
): Promise<PublicVisual> {
  const view = await presentStored(ctx, deps, visualId, { download: true });
  if (view.status === 'expired') throw new AppError('gone');
  return view;
}

// ------------------------------------------------------------------------------------------------------------------- choix

/** Propriétaire ou éditeur, espace en écriture. Idempotent. */
export async function chooseVisual(
  ctx: MemberCtx,
  deps: Pick<GenerationDeps, 'storage'>,
  visualId: string,
  chosen: boolean,
): Promise<PublicVisual> {
  assertCanEdit(ctx);
  const result = await setVisualChosen(ctx.db, ctx.workspace.id, visualId, chosen);
  if (result.outcome === 'not_found') throw new AppError('not_found');
  if (result.outcome === 'gone') throw new AppError('gone');
  return presentVisual(deps.storage, sourceOfRow(result.visual), ctx.now());
}
