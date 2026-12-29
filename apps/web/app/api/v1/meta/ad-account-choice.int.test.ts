// Compte publicitaire : Pubeka n'en choisit un d'office que LA PREMIÈRE FOIS (décision du 29/12/2026 : « Oui, il choisit » le premier,
// jamais un autre ensuite). Vraie synchronisation (`syncMetaAssets`) contre la pile Supabase locale, fausse Meta pour la connexion.
import { syncMetaAssets } from '@pubeka/core';
import { seedWorkspace, testServiceClient, type SeededWorkspace } from '@pubeka/testing';
import { describe, expect, it } from 'vitest';
import { DELETE as disconnect } from '../workspaces/[workspaceId]/meta/connections/[connectionId]/route';
import { call, conn, connectWorkspace, connectionRows, idOf } from './int-support';

type PlatformAdAccount = Parameters<typeof syncMetaAssets>[1]['accounts'][number];

const account = (id: string): PlatformAdAccount => ({
  id,
  name: `Compte ${id}`,
  statusCode: 1,
  statusLabel: 'Actif',
  usable: true,
  currency: 'USD',
  timezone: 'Africa/Douala',
  pixelsCount: null,
});
const A = 'act_100000000001';
const B = 'act_100000000002';
const C = 'act_100000000003';

async function sync(s: SeededWorkspace, connectionId: string, ids: string[]): Promise<void> {
  await syncMetaAssets(testServiceClient(), {
    workspaceId: s.workspace.id,
    connectionId,
    accounts: ids.map(account),
    pages: [],
    maxPages: 1,
    pagesComplete: false,
    accountsComplete: true,
    now: new Date(),
  });
}

async function accountsOf(s: SeededWorkspace): Promise<{ id: string; active: boolean }[]> {
  const { data } = await testServiceClient()
    .from('ad_accounts')
    .select('meta_ad_account_id, is_active')
    .eq('workspace_id', s.workspace.id);
  return (data ?? [])
    .map((row) => ({ id: row.meta_ad_account_id, active: row.is_active }))
    .sort((x, y) => x.id.localeCompare(y.id));
}

/** Espace dont le premier branchement a été fait par la VRAIE connexion (la fausse Meta rend un seul compte). */
async function connected(): Promise<{ s: SeededWorkspace; connectionId: string; first: string }> {
  const s = await seedWorkspace();
  await connectWorkspace(s);
  const [connection] = await connectionRows(s.workspace.id);
  const rows = await accountsOf(s);
  const first = rows[0];
  if (first === undefined) throw new Error('compte attendu');
  return { s, connectionId: idOf(connection), first: first.id };
}

describe('syncAdAccounts : choisi d’office SEULEMENT la première fois', () => {
  it('premier branchement avec un seul compte utilisable : il est choisi', async () => {
    const { s, first } = await connected();
    expect(await accountsOf(s)).toEqual([{ id: first, active: true }]);
  });

  it('A et B connus, A choisi puis disparu : aucun compte actif, même après deux synchronisations', async () => {
    const { s, connectionId, first } = await connected();
    await sync(s, connectionId, [first, B]);
    expect(await accountsOf(s)).toEqual(
      [
        { id: first, active: true },
        { id: B, active: false },
      ].sort((x, y) => x.id.localeCompare(y.id)),
    );
    await sync(s, connectionId, [B]);
    await sync(s, connectionId, [B]);
    expect(await accountsOf(s)).toEqual([{ id: B, active: false }]);
  });

  it('A seul connu et choisi, disparu (donc supprimé), puis B apparaît seul : B n’est pas pris en silence', async () => {
    const { s, connectionId } = await connected();
    await sync(s, connectionId, []);
    expect(await accountsOf(s)).toEqual([]);
    await sync(s, connectionId, [B]);
    await sync(s, connectionId, [B]);
    expect(await accountsOf(s)).toEqual([{ id: B, active: false }]);
  });

  it('le client choisit lui-même ensuite : son choix reste, un nouveau compte seul ne le remplace pas', async () => {
    const { s, connectionId, first } = await connected();
    await sync(s, connectionId, [first, C]);
    expect((await accountsOf(s)).find((row) => row.id === first)?.active).toBe(true);
  });

  it('déconnexion volontaire puis reconnexion : les comptes ont été effacés avec la connexion, l’espace les connaissait déjà : le client choisit', async () => {
    const { s, connectionId } = await connected();
    const res = await disconnect(
      call(
        'DELETE',
        `/workspaces/${s.workspace.id}/meta/connections/${connectionId}`,
        s.owner.headers,
      ),
      conn(s.workspace.id, connectionId),
    );
    expect(res.status).toBe(204);
    await connectWorkspace(s);
    const rows = await accountsOf(s);
    expect(rows).toHaveLength(1);
    expect(rows.every((row) => !row.active)).toBe(true);
  });
});
