// Règlement quotidien des crédits du mois (S24, tâche `credits.settle`) : pour chaque espace qui a des crédits à expirer ou un mois à
// attribuer, la base expire puis attribue sous le verrou de l'espace (`settle_workspace_credits`). Rejouable sans double effet : un espace
// déjà réglé n'est plus listé. Un espace en échec n'arrête pas les autres ; le bilan ne contient que des codes et des nombres.
import { AppError } from '@pubeka/contracts';
import { settleWorkspaceCredits, workspacesToSettleCredits } from '@pubeka/db';
import type { ServiceCtx } from '../context';

/** Espaces lus par lot (la base accepte de 1 à 1000). */
export const SETTLE_BATCH = 200;
/** Espaces réglés au plus par passage : le reste est réglé à la lecture de son solde, ou au passage suivant. */
export const SETTLE_BUDGET = 5000;

export interface SettleReport {
  scanned: number;
  settled: number;
  expired: number;
  granted: number;
  /** Il restait des espaces à régler quand le budget a été atteint. */
  more: boolean;
  /** Échecs par code d'erreur (jamais un identifiant d'espace ni un message). */
  failed: Record<string, number>;
}

export async function settleCreditsSweep(
  ctx: ServiceCtx,
  options: { batch?: number; budget?: number } = {},
): Promise<SettleReport> {
  const batch = options.batch ?? SETTLE_BATCH;
  const budget = options.budget ?? SETTLE_BUDGET;
  const at = ctx.now().toISOString();
  const report: SettleReport = {
    scanned: 0,
    settled: 0,
    expired: 0,
    granted: 0,
    more: false,
    failed: {},
  };
  let after: string | undefined;
  for (;;) {
    const ids = await workspacesToSettleCredits(ctx.svc, {
      at,
      limit: batch,
      ...(after === undefined ? {} : { after }),
    });
    for (const workspaceId of ids) {
      if (report.scanned >= budget) {
        report.more = true;
        return report;
      }
      report.scanned += 1;
      try {
        const done = await settleWorkspaceCredits(ctx.svc, workspaceId, at);
        report.settled += 1;
        report.expired += done.expired;
        report.granted += done.granted;
      } catch (error) {
        const code = error instanceof AppError ? error.code : 'internal_error';
        report.failed[code] = (report.failed[code] ?? 0) + 1;
      }
    }
    const last = ids[ids.length - 1];
    if (last === undefined || ids.length < batch) return report;
    after = last;
  }
}
