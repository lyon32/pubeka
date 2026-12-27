import {
  createPaymentSenders,
  createSaspayPort,
  sweepPayments,
  taskMailTransport,
  type PaymentSweepReport,
} from '@pubeka/core';
import { createServiceClient } from '@pubeka/db';
import { createRequestId, parsePaymentJobEnv } from '@pubeka/shared';
import { z } from 'zod';
import type { JobHandlerDefinition } from '../dispatcher';

// Tâche `payments.sweep` (S25, EC-PAY-02, EC-PAY-12) : toutes les 5 minutes, relit chez SasPay ce que les webhooks n'ont pas réglé
// (paiements en attente, fermés récents, webhooks gardés), ferme ce qui a vécu 24 h (annulation chez SasPay d'abord) et renvoie les reçus
// et alertes non partis. Corps vide, rejouable sans double effet, jamais relancée d'elle-même. ÉCHEC BRUYANT : si quelque chose n'a pas pu
// être fait, la tâche échoue À LA FIN, après avoir tout tenté ; le message ne contient que des codes et des nombres.
export const PAYMENTS_SWEEP_TASK = 'payments.sweep';
export const PAYMENTS_SWEEP_CRON = '*/5 * * * *';

export const paymentsSweepPayloadSchema = z.strictObject({});
export type PaymentsSweepPayload = z.infer<typeof paymentsSweepPayloadSchema>;

export const paymentsSweepHandler: JobHandlerDefinition<PaymentsSweepPayload, PaymentSweepReport> =
  {
    id: PAYMENTS_SWEEP_TASK,
    payloadSchema: paymentsSweepPayloadSchema,
    run: async (_payload, ctx) => {
      // Sous-ensemble minimal (shared/job-env.ts) : Supabase, SasPay (garde d'adresse comprise) et l'envoi d'e-mails.
      const env = parsePaymentJobEnv();
      const svc = createServiceClient({
        url: env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL,
        secretKey: env.SUPABASE_SECRET_KEY,
      });
      const senders = createPaymentSenders(svc, {
        transport: taskMailTransport(env),
        alertTo: env.PAYMENT_ALERT_EMAIL,
      });
      const report = await sweepPayments(
        { requestId: createRequestId(), svc, now: ctx.now },
        { saspay: createSaspayPort(env), ...senders },
      );
      const failures = Object.entries(report.failed);
      if (failures.length > 0) {
        const total = failures.reduce((sum, [, count]) => sum + count, 0);
        const detail = failures.map(([code, count]) => `${code}×${String(count)}`).join(', ');
        throw new Error(`payments.sweep : ${String(total)} opération(s) en échec (${detail}).`);
      }
      return report;
    },
  };
