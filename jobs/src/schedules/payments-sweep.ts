import { schedules } from '@trigger.dev/sdk';
import { runHandler } from '../dispatcher';
import { PAYMENTS_SWEEP_CRON, paymentsSweepHandler } from '../handlers/payments-sweep';

// Enveloppe Trigger.dev de `payments.sweep` (https://trigger.dev/docs/tasks/scheduled) : toutes les 5 minutes (UTC), sans file dédiée : une passe
// dure quelques secondes et chaque paiement n'est relu qu'une fois par minute au plus (`last_checked_at`), même si deux passes se
// chevauchaient. UN seul essai : la passe suivante réessaie ; un paiement n'est jamais relancé d'office.
export const paymentsSweepTask = schedules.task({
  id: paymentsSweepHandler.id,
  cron: PAYMENTS_SWEEP_CRON,
  retry: { maxAttempts: 1 },
  run: () => runHandler(paymentsSweepHandler, {}, { now: () => new Date(), runtime: 'trigger' }),
});
