import { schedules } from '@trigger.dev/sdk';
import { runHandler } from '../dispatcher';
import { CREDITS_SETTLE_CRON, creditsSettleHandler } from '../handlers/credits-settle';

// Enveloppe Trigger.dev de `credits.settle` (https://trigger.dev/docs/tasks/scheduled) : chaque jour à 00:05 UTC. UN seul essai :
// jamais de relance automatique par Trigger.dev, la passe du lendemain (ou la lecture du solde) règle ce qui reste. Elle ne tourne
// qu'avec les variables de Supabase posées sur Trigger.dev (démarche 👤, ENV_SETUP §1.13).
export const creditsSettleTask = schedules.task({
  id: creditsSettleHandler.id,
  cron: CREDITS_SETTLE_CRON,
  retry: { maxAttempts: 1 },
  run: () => runHandler(creditsSettleHandler, {}, { now: () => new Date(), runtime: 'trigger' }),
});
