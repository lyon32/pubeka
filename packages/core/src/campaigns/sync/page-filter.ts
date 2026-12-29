// Filtre par Page du menu (29/12/2026) : la liste et l'accueil montrent les campagnes de la Page choisie ET les brouillons sans Page
// (ils n'appartiennent encore à aucune Page : ils restent visibles quelle que soit la Page). Sans filtre, rien ne change.
import { AppError } from '@pubeka/contracts';
import { unwrap } from '@pubeka/db';
import type { MemberCtx } from '../../context';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Condition PostgREST (`.or(...)`) : les campagnes de la Page, plus les brouillons sans Page. Appeler `assertPageOfWorkspace` d'abord :
 * c'est lui qui garantit que `pageId` est un identifiant, jamais un morceau de filtre.
 */
export function pageFilterClause(pageId: string): string {
  return `page_id.eq.${pageId},and(page_id.is.null,status.eq.draft)`;
}

/** 400 pour un identifiant mal formé, 404 pour une Page inconnue ou d'un autre espace (on ne confirme rien d'un autre espace). */
export async function assertPageOfWorkspace(ctx: MemberCtx, pageId: string): Promise<void> {
  if (!UUID.test(pageId)) {
    throw new AppError('validation_failed', {
      errors: [
        { field: 'page_id', code: 'invalid_value', message: 'Identifiant de Page invalide' },
      ],
    });
  }
  const found = unwrap<{ id: string } | null>(
    await ctx.db
      .from('pages')
      .select('id')
      .eq('workspace_id', ctx.workspace.id)
      .eq('id', pageId)
      .maybeSingle(),
  );
  if (found === null) throw new AppError('not_found');
}
