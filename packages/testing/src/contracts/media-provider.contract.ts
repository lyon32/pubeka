// Suite de contrat de MediaProviderClient (TESTING §6.2), écrite une fois, lancée sur trois cibles :
// le faux (chaque commit), et les vrais clients fal et Higgsfield contre un `fetch` simulé qui répond
// comme leur documentation. Le contrôle des fournisseurs (§2.7) la lance sur les vrais services
// avec `scripted: false` : seuls les cas sans levier y tournent, aucune dépense.
import type { MediaProviderClient, SubmitArgs } from '@pubeka/media';
import { describe, expect, it } from 'vitest';
import type { MediaProviderControl } from '../media/fake-media-provider';

export interface ContractTarget {
  client: MediaProviderClient;
  /** Leviers du faux. Absent sur un vrai service : les cas qui en ont besoin ne sont pas déclarés. */
  control: MediaProviderControl | null;
}

function args(n: number): SubmitArgs {
  const attemptId = `3d1f0c7e-0000-4000-8000-${String(n).padStart(12, '0')}`;
  return {
    endpoint: 'owner-test/app-test/v1',
    input: { prompt: 'une boutique de tissus wax, lumière du matin' },
    webhookUrl: `https://app.pubeka.test/api/v1/webhooks/fake?attempt=${attemptId}`,
    attemptId,
  };
}

async function accepted(
  client: MediaProviderClient,
  n: number,
): Promise<{ requestId: string; endpoint: string }> {
  const out = await client.submit(args(n));
  if (out.kind !== 'accepted') throw new Error(`envoi non accepté : ${out.kind}`);
  return { requestId: out.requestId, endpoint: args(n).endpoint };
}

export function mediaProviderContract(
  name: string,
  make: () => ContractTarget,
  options: { scripted: boolean } = { scripted: true },
): void {
  describe(`${name} — contrat MediaProviderClient`, () => {
    it('TR-MED-10 renvoie un identifiant de requête unique pour chaque envoi', async () => {
      const { client } = make();
      const a = await accepted(client, 1);
      const b = await accepted(client, 2);
      expect(a.requestId).not.toBe(b.requestId);
    });

    it('EC-CRED-08 une requête inconnue est signalée inconnue, à la lecture comme à l’annulation', async () => {
      const { client } = make();
      const ref = { requestId: '00000000-0000-4000-8000-0000000000ff', endpoint: args(1).endpoint };
      expect(await client.getStatus(ref)).toEqual({ kind: 'status', status: { state: 'unknown' } });
      expect(await client.cancel(ref)).toEqual({ kind: 'unknown' });
    });

    if (!options.scripted) return;

    function scripted(): { client: MediaProviderClient; control: MediaProviderControl } {
      const { client, control } = make();
      if (control === null) throw new Error('cible sans leviers');
      return { client, control };
    }

    it('TR-MED-10 un refus certain (4xx) est signalé rejected, sans identifiant, et rien n’est reçu', async () => {
      const { client, control } = scripted();
      control.script({ kind: 'reject', httpStatus: 422 });
      expect(await client.submit(args(1))).toEqual({ kind: 'rejected', httpStatus: 422 });
      expect(control.received()).toHaveLength(0);
    });

    it('TR-MED-10 une panne à l’envoi est ambiguë et le client n’envoie qu’une seule fois', async () => {
      const { client, control } = scripted();
      control.script({ kind: 'outage' });
      const out = await client.submit(args(1));
      expect(out.kind).toBe('ambiguous');
      expect(control.received()).toHaveLength(0);
    });

    it('TR-MED-10 un délai dépassé APRÈS réception est ambigu, et la requête existe quand même', async () => {
      const { client, control } = scripted();
      control.script({ kind: 'ambiguous', reason: 'timeout', received: true });
      expect(await client.submit(args(1))).toEqual({ kind: 'ambiguous', reason: 'timeout' });
      expect(control.received()).toHaveLength(1);
    });

    it('TR-MED-10 une réponse illisible après réception est ambiguë', async () => {
      const { client, control } = scripted();
      control.script({ kind: 'ambiguous', reason: 'unreadable', received: true });
      expect(await client.submit(args(1))).toEqual({ kind: 'ambiguous', reason: 'unreadable' });
      expect(control.received()).toHaveLength(1);
    });

    it('TR-MED-08 lit la position dans la file, puis le démarrage', async () => {
      const { client, control } = scripted();
      const ref = await accepted(client, 1);
      control.setPosition(ref.requestId, 3);
      const queued = await client.getStatus(ref);
      expect(queued.kind === 'status' && queued.status.state).toBe('queued');
      control.start(ref.requestId);
      expect(await client.getStatus(ref)).toEqual({ kind: 'status', status: { state: 'running' } });
    });

    it('lit un succès avec l’adresse du fichier', async () => {
      const { client, control } = scripted();
      const ref = await accepted(client, 1);
      control.succeed(ref.requestId, [
        { url: 'https://files.fake.test/a.png', contentType: 'image/png' },
      ]);
      const out = await client.getStatus(ref);
      // Higgsfield ne donne pas le type de fichier dans sa lecture de statut : on compare l’adresse.
      const result =
        out.kind === 'status' && out.status.state === 'finished' ? out.status.result : null;
      expect(result?.kind).toBe('succeeded');
      expect(result?.kind === 'succeeded' && result.files.map((f) => f.url)).toEqual([
        'https://files.fake.test/a.png',
      ]);
    });

    it('EC-CRED-04 signale un contenu refusé comme nsfw, pas comme une erreur', async () => {
      const { client, control } = scripted();
      const ref = await accepted(client, 1);
      control.markNsfw(ref.requestId);
      expect(await client.getStatus(ref)).toEqual({
        kind: 'status',
        status: { state: 'finished', result: { kind: 'nsfw' } },
      });
    });

    it('un échec est signalé failed, sans message du fournisseur', async () => {
      const { client, control } = scripted();
      const ref = await accepted(client, 1);
      control.fail(ref.requestId);
      const out = await client.getStatus(ref);
      expect(out).toEqual({
        kind: 'status',
        status: { state: 'finished', result: { kind: 'failed' } },
      });
      expect(JSON.stringify(out)).not.toContain('message du fournisseur');
    });

    it('EC-CRED-08 annule une requête en file, puis refuse d’annuler celle qui a commencé', async () => {
      const { client, control } = scripted();
      const queued = await accepted(client, 1);
      expect(await client.cancel(queued)).toEqual({ kind: 'canceled' });
      const after = await client.getStatus(queued);
      expect(after.kind === 'status' && ['canceled', 'unknown'].includes(after.status.state)).toBe(
        true,
      );

      const started = await accepted(client, 2);
      control.start(started.requestId);
      expect(await client.cancel(started)).toEqual({ kind: 'already_started' });
    });

    it('EC-CRED-08 une requête terminée ne s’annule pas', async () => {
      const { client, control } = scripted();
      const ref = await accepted(client, 1);
      control.succeed(ref.requestId);
      expect(await client.cancel(ref)).toEqual({ kind: 'already_started' });
    });

    it('TR-MED-08 en panne, la lecture et l’annulation échouent proprement, sans exception', async () => {
      const { client, control } = scripted();
      const ref = await accepted(client, 1);
      control.setDown(true);
      expect(await client.getStatus(ref)).toEqual({ kind: 'lookup_failed' });
      expect(await client.cancel(ref)).toEqual({ kind: 'failed' });
    });
  });
}
