import { settleCreditsSweep, type SettleReport } from '@pubeka/core';
import { createServiceClient } from '@pubeka/db';
import { createRequestId, parseFxRefreshEnv } from '@pubeka/shared';
import { z } from 'zod';
import type { JobHandlerDefinition } from '../dispatcher';

// Tâche `credits.settle` (S24, TR-PAY-03) : chaque jour à 00:05 UTC, expire les crédits du mois échus puis attribue le mois en cours de
// chaque espace concerné. Le solde est de toute façon réglé à sa lecture et à chaque réservation : cette tâche empêche seulement qu'un
// espace qui n'ouvre plus l'application garde des crédits échus. Corps vide, rejouable sans double effet (un espace réglé n'est plus
// listé), jamais relancée d'elle-même. ÉCHEC BRUYANT : si un espace n'a pas pu être réglé, la tâche échoue À LA FIN, après avoir traité
// tous les autres ; le message ne contient que des codes et des nombres.
export const CREDITS_SETTLE_TASK = 'credits.settle';
export const CREDITS_SETTLE_CRON = '5 0 * * *';

export const creditsSettlePayloadSchema = z.strictObject({});
export type CreditsSettlePayload = z.infer<typeof creditsSettlePayloadSchema>;

export const creditsSettleHandler: JobHandlerDefinition<CreditsSettlePayload, SettleReport> = {
  id: CREDITS_SETTLE_TASK,
  payloadSchema: creditsSettlePayloadSchema,
  run: async (_payload, ctx) => {
    // Sous-ensemble minimal (shared/job-env.ts) : seulement l'adresse et la clé secrète de Supabase.
    const env = parseFxRefreshEnv();
    const svc = createServiceClient({
      url: env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL,
      secretKey: env.SUPABASE_SECRET_KEY,
    });
    const report = await settleCreditsSweep({ requestId: createRequestId(), svc, now: ctx.now });
    const failures = Object.entries(report.failed);
    if (failures.length > 0) {
      const total = failures.reduce((sum, [, count]) => sum + count, 0);
      const detail = failures.map(([code, count]) => `${code}×${String(count)}`).join(', ');
      throw new Error(
        `credits.settle : ${String(total)} espace(s) non réglé(s) sur ${String(report.scanned)} (${detail}), ${String(report.settled)} réglé(s).`,
      );
    }
    return report;
  },
};
