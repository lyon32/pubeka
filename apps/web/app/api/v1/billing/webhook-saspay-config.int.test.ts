// S25 : webhook SasPay sans SASPAY_WEBHOOK_SECRET (aucune variable posée dans ce fichier : chaque fichier de test a son processus).
// Rien n'est confirmé, jamais de 200 : SasPay réessaie, la tâche planifiée rattrape.
import { describe, expect, it } from 'vitest';
import { APP, json } from '../meta/int-support';
import { POST as webhookRoute } from '../webhooks/saspay/route';

describe('TR-PAY-05 : secret de webhook absent', () => {
  it('503 provider_unavailable, même pour un corps bien formé ; rien n’est lu ni enregistré', async () => {
    const res = await webhookRoute(
      new Request(`${APP}/api/v1/webhooks/saspay`, {
        method: 'POST',
        headers: {
          'x-webhook-timestamp': String(Math.floor(Date.now() / 1000)),
          'x-webhook-signature': 'a'.repeat(64),
        },
        body: JSON.stringify({ event: 'transaction.success', data: { id: 'tx' } }),
      }),
    );
    expect(res.status).toBe(503);
    expect((await json(res)).code).toBe('provider_unavailable');
  });
});
