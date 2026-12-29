// Migration 0035 — concurrence RÉELLE sur la vraie base locale : chaque appel part sur sa propre connexion, au même instant.
// PGlite n'a qu'une connexion (supabase/tests/pages-plan-choice.test.mjs prouve les règles, les refus et les droits).
// EC-PAGE-02 : jamais de mélange de deux choix ni de dépassement ; EC-TEAM-07 : la limite de membres tient sous la course.
// Aucun appel à un service externe : seules les fonctions SQL sont appelées.
import { randomUUID } from 'node:crypto';
import { createTestUser, testServiceClient } from '@pubeka/testing';
import { describe, expect, it } from 'vitest';

const svc = testServiceClient();
const DAY = 86_400_000;

async function space(label: string) {
  const owner = await createTestUser({ label });
  const ws = await svc.from('workspaces').select('id').eq('owner_id', owner.id).single();
  expect(ws.error).toBeNull();
  return { ownerId: owner.id, workspaceId: ws.data?.id ?? '' };
}

async function subscribe(workspaceId: string, plan: 'starter' | 'pro' | 'business') {
  const now = Date.now();
  const res = await svc.from('subscriptions').insert({
    workspace_id: workspaceId,
    plan_code: plan,
    status: 'active',
    period_start: new Date(now - 33 * DAY).toISOString(),
    period_end: new Date(now - 3 * DAY).toISOString(),
  });
  expect(res.error).toBeNull();
}

let pageN = Math.floor(Math.random() * 1e9) + 100_000_000;
async function pages(workspaceId: string, n: number, active: boolean): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    pageN += 1;
    const r = await svc
      .from('pages')
      .insert({ workspace_id: workspaceId, meta_page_id: String(pageN), active })
      .select('id')
      .single();
    expect(r.error).toBeNull();
    ids.push(r.data?.id ?? '');
  }
  return ids;
}

const activePages = async (workspaceId: string) => {
  const r = await svc.from('pages').select('id').eq('workspace_id', workspaceId).eq('active', true);
  expect(r.error).toBeNull();
  return (r.data ?? []).map((p) => p.id).sort();
};
const members = async (workspaceId: string) => {
  const r = await svc
    .from('workspace_members')
    .select('profile_id')
    .eq('workspace_id', workspaceId);
  expect(r.error).toBeNull();
  return (r.data ?? []).map((m) => m.profile_id).sort();
};

describe('EC-PAGE-02 deux onglets, deux choix de Pages au même instant (vraie base)', () => {
  it('finit sur l’un des deux choix complet, jamais un mélange, jamais au-dessus du maximum', async () => {
    for (let round = 0; round < 5; round++) {
      const { workspaceId } = await space('pc-replace-' + String(round));
      const p = await pages(workspaceId, 4, true);
      const a = [p[0] ?? '', p[1] ?? ''].sort();
      const b = [p[2] ?? '', p[3] ?? ''].sort();
      const [ra, rb] = await Promise.all([
        svc.rpc('replace_active_pages', { ws: workspaceId, p_page_ids: a, p_max_pages: 2 }),
        svc.rpc('replace_active_pages', { ws: workspaceId, p_page_ids: b, p_max_pages: 2 }),
      ]);
      expect(ra.error).toBeNull();
      expect(rb.error).toBeNull();
      const final = await activePages(workspaceId);
      expect(final.length).toBe(2);
      expect([a, b].some((x) => JSON.stringify(x) === JSON.stringify(final))).toBe(true);
    }
  });
});

describe('EC-PAGE-11 dix confirmations du même paiement au même instant (vraie base)', () => {
  it('le choix s’applique une seule fois : une seule ligne « changed », les Pages désactivées listées une fois', async () => {
    const { workspaceId } = await space('pc-confirm');
    await subscribe(workspaceId, 'pro');
    const p = await pages(workspaceId, 3, true);
    const at = new Date().toISOString();
    const res = await svc.rpc('reserve_checkout', {
      p_workspace: workspaceId,
      p_purpose: 'subscription',
      p_amount_xaf: 5000,
      p_idempotency_key: randomUUID(),
      p_at: at,
      p_plan_code: 'starter',
      p_keep_pages: [p[1] ?? ''],
    });
    expect(res.error).toBeNull();
    const reserved = res.data?.[0];
    expect(reserved?.outcome).toBe('created');
    const calls = Array.from({ length: 10 }, () =>
      svc.rpc('confirm_payment', {
        p_payment: reserved?.payment_id ?? '',
        p_transaction_id: 'tx_pc_' + workspaceId,
        p_requested_amount: 5000,
        p_currency: 'XAF',
        p_debited_amount: 5000,
        p_at: at,
      }),
    );
    const rows = (await Promise.all(calls)).map((r) => {
      expect(r.error).toBeNull();
      return r.data?.[0];
    });
    expect(rows.filter((r) => r?.outcome === 'applied')).toHaveLength(1);
    expect(rows.filter((r) => r?.outcome === 'already_succeeded')).toHaveLength(9);
    for (const r of rows) {
      expect(r?.pages_status).toBe('applied');
      expect([...(r?.pages_deactivated ?? [])].sort()).toEqual([p[0], p[2]].sort());
    }
    expect(await activePages(workspaceId)).toEqual([p[1]]);
  });
});

describe('EC-TEAM-07 la limite de membres tient sous la course (vraie base)', () => {
  it('quatre ajouts simultanés dans une équipe Pro (2 membres, propriétaire compris) : un seul passe', async () => {
    const { workspaceId } = await space('pc-members-add');
    const start = Date.now();
    const sub = await svc.from('subscriptions').insert({
      workspace_id: workspaceId,
      plan_code: 'pro',
      status: 'active',
      period_start: new Date(start - DAY).toISOString(),
      period_end: new Date(start + 29 * DAY).toISOString(),
    });
    expect(sub.error).toBeNull();
    const users = await Promise.all(
      Array.from({ length: 4 }, (_, i) => createTestUser({ label: 'pc-add-' + String(i) })),
    );
    const results = await Promise.all(
      users.map((u) =>
        svc
          .from('workspace_members')
          .insert({ workspace_id: workspaceId, profile_id: u.id, role: 'viewer' }),
      ),
    );
    expect(results.filter((r) => r.error === null)).toHaveLength(1);
    expect(results.filter((r) => r.error !== null).map((r) => r.error.code)).toEqual([
      '23514',
      '23514',
      '23514',
    ]);
    expect(await members(workspaceId)).toHaveLength(2);
  });

  it('une confirmation qui retire des membres et des ajouts au même instant : jamais plus que la formule', async () => {
    for (let round = 0; round < 3; round++) {
      const { workspaceId, ownerId } = await space('pc-members-confirm-' + String(round));
      await subscribe(workspaceId, 'business');
      const team = await Promise.all(
        Array.from({ length: 3 }, (_, i) =>
          createTestUser({ label: 'pc-team-' + String(round) + '-' + String(i) }),
        ),
      );
      for (const u of team) {
        const r = await svc
          .from('workspace_members')
          .insert({ workspace_id: workspaceId, profile_id: u.id, role: 'viewer' });
        expect(r.error).toBeNull();
      }
      const at = new Date().toISOString();
      const res = await svc.rpc('reserve_checkout', {
        p_workspace: workspaceId,
        p_purpose: 'subscription',
        p_amount_xaf: 12000,
        p_idempotency_key: randomUUID(),
        p_at: at,
        p_plan_code: 'pro',
        p_keep_members: [team[0]?.id ?? ''],
      });
      expect(res.error).toBeNull();
      const newcomers = await Promise.all(
        Array.from({ length: 2 }, (_, i) =>
          createTestUser({ label: 'pc-new-' + String(round) + '-' + String(i) }),
        ),
      );
      const [confirmRes] = await Promise.all([
        svc.rpc('confirm_payment', {
          p_payment: res.data?.[0]?.payment_id ?? '',
          p_transaction_id: 'tx_pcm_' + String(round) + '_' + workspaceId,
          p_requested_amount: 12000,
          p_currency: 'XAF',
          p_debited_amount: 12000,
          p_at: at,
        }),
        ...newcomers.map((u) =>
          svc
            .from('workspace_members')
            .insert({ workspace_id: workspaceId, profile_id: u.id, role: 'viewer' }),
        ),
      ]);
      expect(confirmRes.error).toBeNull();
      expect(confirmRes.data?.[0]?.members_status).toBe('applied');
      const final = await members(workspaceId);
      expect(final.length).toBeLessThanOrEqual(2);
      expect(final).toContain(ownerId);
    }
  });
});
