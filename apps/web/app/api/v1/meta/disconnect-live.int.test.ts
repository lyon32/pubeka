// Décision du 28/12/2026 : déconnecter Meta exige que le CLIENT ait d'abord mis ses publicités en pause (VRAIE base, FAUSSE Meta).
// Refus 409 `live_campaigns` avec leur nombre et rien d'effacé ; après `pause-all`, la déconnexion passe ; connexion expirée ou retirée :
// jamais bloquée, `live_campaigns_left` dit combien restent à arrêter chez Meta.
import { randomUUID } from 'node:crypto';
import { seedWorkspace, testServiceClient, type SeededWorkspace } from '@pubeka/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetRateLimits } from '../campaigns/int-support';
import { publishedCampaign } from '../campaigns/publish-support';
import { POST as pauseAllRoute } from '../workspaces/[workspaceId]/campaigns/pause-all/route';
import { DELETE as disconnect } from '../workspaces/[workspaceId]/meta/connections/[connectionId]/route';
import { call, conn, connectionRows, idOf, json, ws } from './int-support';

beforeEach(async () => {
  await resetRateLimits();
});

function remove(s: SeededWorkspace, connectionId: string): Promise<Response> {
  return disconnect(
    call('DELETE', `/workspaces/${s.workspace.id}/meta/connections/${connectionId}`, s.owner.headers),
    conn(s.workspace.id, connectionId),
  );
}
function pauseAll(s: SeededWorkspace): Promise<Response> {
  return pauseAllRoute(
    call(
      'POST',
      `/workspaces/${s.workspace.id}/campaigns/pause-all`,
      { ...s.owner.headers, 'idempotency-key': randomUUID() },
      {},
    ),
    ws(s.workspace.id),
  );
}
async function withLiveCampaign() {
  const s = await seedWorkspace();
  const made = await publishedCampaign(s);
  const [connection] = await connectionRows(s.workspace.id);
  return { s, campaignId: made.campaign.id, connectionId: idOf(connection) };
}

describe('EC-META-02 (remplacé le 28/12/2026) : déconnecter Meta après avoir mis ses publicités en pause', () => {
  it('une pub qui peut diffuser : 409 live_campaigns avec leur nombre, la connexion, le jeton et les Pages ne bougent pas', async () => {
    const { s, connectionId } = await withLiveCampaign();
    const res = await remove(s, connectionId);
    expect(res.status).toBe(409);
    const body = await json(res);
    expect(body.code).toBe('conflict');
    expect(body.meta).toMatchObject({ reason: 'live_campaigns', live_campaigns: 1 });
    expect(await connectionRows(s.workspace.id)).toHaveLength(1);
    const pages = await testServiceClient()
      .from('pages')
      .select('active')
      .eq('workspace_id', s.workspace.id);
    expect(pages.data?.some((p) => p.active)).toBe(true);
  });

  it('le client met ses pubs en pause (pause-all, espace actif), puis la déconnexion passe (204) ; rejouée : 404', async () => {
    const { s, connectionId } = await withLiveCampaign();
    expect((await pauseAll(s)).status).toBe(200);
    const res = await remove(s, connectionId);
    expect(res.status).toBe(204);
    expect(await connectionRows(s.workspace.id)).toHaveLength(0);
    expect((await remove(s, connectionId)).status).toBe(404);
  });

  it('connexion expirée : jamais bloquée (Pubeka ne peut plus rien mettre en pause) ; 200 live_campaigns_left pour renvoyer vers le Gestionnaire de publicités', async () => {
    const { s, connectionId } = await withLiveCampaign();
    const expired = await testServiceClient()
      .from('meta_connections')
      .update({ status: 'expired' })
      .eq('id', connectionId);
    expect(expired.error).toBeNull();
    const res = await remove(s, connectionId);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ live_campaigns_left: 1 });
    expect(await connectionRows(s.workspace.id)).toHaveLength(0);
  });

  it('un autre espace n’est jamais compté : une pub vivante chez le voisin ne bloque pas ma déconnexion', async () => {
    const mine = await withLiveCampaign();
    await pauseAll(mine.s);
    await withLiveCampaign();
    expect((await remove(mine.s, mine.connectionId)).status).toBe(204);
  });
});
