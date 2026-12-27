// Heure du dernier ESSAI de synchronisation, réussi ou non (migration 0032). Écrite AVANT de lire Meta : une campagne en échec
// permanent passe derrière les autres à la passe suivante, sans jamais paraître « synchronisée » (les dates montrées au client,
// `status_synced_at` et `stats_synced_at`, ne bougent que sur un succès).
import { AppError } from '@pubeka/contracts';
import type { ServiceCtx } from '../../context';

export async function markAttempt(
  ctx: ServiceCtx,
  row: { id: string; workspace_id: string },
  column: 'status_attempted_at' | 'stats_attempted_at',
): Promise<void> {
  const at = ctx.now().toISOString();
  const written = await ctx.svc
    .from('campaigns')
    .update(
      column === 'status_attempted_at' ? { status_attempted_at: at } : { stats_attempted_at: at },
    )
    .eq('workspace_id', row.workspace_id)
    .eq('id', row.id);
  if (written.error !== null) throw new AppError('internal_error', { cause: written.error });
}
