// Bilan de santé d'une connexion (F1) : lecture chez Meta, mise à jour des comptes et des Pages,
// enregistrement du bilan, jeton expiré (EC-META-01).
import { AppError } from '@pubeka/contracts';
import { FakeMetaConnector } from '@pubeka/platforms';
import { describe, expect, it } from 'vitest';
import { FakeClient } from '../fake-client.test-helper';
import { runMetaHealthCheck } from './health';
import {
  CONN,
  NOW,
  STARTER_PLAN,
  WS,
  connectionRow,
  memberCtx,
  metaDeps,
  ok,
  sealedRow,
} from './meta.test-helper';
import type { FakeResponse } from '../fake-client.test-helper';

const ACCOUNT_ROWS = ok([
  { id: 'a1', meta_ad_account_id: 'act_100000000001', is_active: true, name: 'Compte de test' },
]);
const PAGE_ROWS = ok([
  { id: 'p1', meta_page_id: '200000000001', active: true, name: 'Boutique Awa' },
]);

/** Ce que `runMetaHealthCheck` demande à la base, dans l'ordre, quand tout va bien. */
function happySvc(): FakeClient {
  return new FakeClient().reply(...happyReplies());
}

function happyReplies(): FakeResponse[] {
  return [
    sealedRow(),
    ...STARTER_PLAN,
    ok(null), // upsert comptes
    ok([]), // marqueur « compte déjà connu » déjà posé
    ok([{ id: 'a1', meta_ad_account_id: 'act_100000000001' }]),
    ok([{ id: 'a1' }]), // un compte est déjà actif
    ok([{ id: 'p1' }]), // Pages déjà connues
    ok(null), // upsert Pages
    ok([{ id: 'p1', meta_page_id: '200000000001', active: true }]),
    ACCOUNT_ROWS,
    PAGE_ROWS,
    ok(null), // compte : moyen de paiement
    ok(null), // Page : Instagram, WhatsApp
    ok(null), // bilan enregistré
  ];
}

describe('runMetaHealthCheck', () => {
  it('relit les comptes et les Pages, contrôle le compte et la Page actifs, enregistre le bilan', async () => {
    const connector = new FakeMetaConnector();
    const svc = happySvc();
    const result = await runMetaHealthCheck(
      memberCtx(new FakeClient().reply(connectionRow()), svc),
      CONN,
      metaDeps(connector),
    );
    expect(result.checked_at).toBe(NOW.toISOString());
    expect(result.items.map((i) => [i.key, i.ok])).toEqual([
      ['business_portfolio', true],
      ['ad_account', true],
      ['payment_method', true],
      ['page', true],
      ['instagram', true],
      ['whatsapp', true],
      ['pixel', true],
      ['permissions', true],
    ]);
    expect(connector.lastHealthTarget).toEqual({
      adAccountId: 'act_100000000001',
      pageId: '200000000001',
    });
    // Le bilan dit quel compte et quelle Page ont été vérifiés.
    expect(result.ad_account).toEqual({
      name: 'Compte de test',
      meta_ad_account_id: 'act_100000000001',
    });
    expect(result.page).toEqual({ name: 'Boutique Awa' });
    const writes = svc.calls.filter(
      (c) => c.target !== 'workspaces' && c.ops.some((op) => op[0] === 'update'),
    );
    expect(writes.map((c) => c.target)).toEqual(['ad_accounts', 'pages', 'meta_connections']);
    expect(writes[0]?.ops).toContainEqual(['update', { has_payment_method: true }]);
    // WhatsApp et Instagram de CETTE Page, lus chez Meta : le numéro est enregistré (E.164), jamais montré ni journalisé.
    expect(writes[1]?.ops).toContainEqual([
      'update',
      {
        instagram_account_id: '17841400000000001',
        whatsapp_linked: true,
        whatsapp_number: '+237650198196',
        whatsapp_checked_at: NOW.toISOString(),
      },
    ]);
    expect(writes[2]?.ops).toContainEqual([
      'update',
      {
        last_health_check: {
          checked_at: NOW.toISOString(),
          items: expect.arrayContaining([
            { key: 'ad_account', ok: true, required: true },
          ]) as unknown,
          ad_account: { name: 'Compte de test', meta_ad_account_id: 'act_100000000001' },
          page: { name: 'Boutique Awa' },
        },
      },
    ]);
    // Toujours filtré par espace, même avec le client service.
    expect(
      writes.every((c) =>
        c.ops.some((op) => op[0] === 'eq' && op[1] === 'workspace_id' && op[2] === WS),
      ),
    ).toBe(true);
  });

  it('retient l’identifiant Instagram renvoyé par Meta quand il est valide', async () => {
    const connector = new FakeMetaConnector();
    connector.healthCheck = () =>
      Promise.resolve([
        { key: 'ad_account', status: 'ok' },
        { key: 'payment_method', status: 'missing' },
        { key: 'page', status: 'ok' },
        { key: 'instagram', status: 'ok', detail: { id: '300000000001' } },
        { key: 'whatsapp', status: 'missing' },
        { key: 'pixel', status: 'warning' },
        { key: 'permissions', status: 'warning' },
      ]);
    const svc = happySvc();
    const result = await runMetaHealthCheck(
      memberCtx(new FakeClient().reply(connectionRow()), svc),
      CONN,
      metaDeps(connector),
    );
    expect(result.items.filter((i) => !i.ok).map((i) => i.key)).toEqual([
      'payment_method',
      'whatsapp',
      'pixel',
      'permissions',
    ]);
    const pages = svc.calls.find(
      (c) => c.target === 'pages' && c.ops.some((op) => op[0] === 'update'),
    );
    expect(pages?.ops).toContainEqual([
      'update',
      {
        instagram_account_id: '300000000001',
        whatsapp_linked: false,
        whatsapp_number: null,
        whatsapp_checked_at: NOW.toISOString(),
      },
    ]);
    const account = svc.calls.find(
      (c) => c.target === 'ad_accounts' && c.ops.some((op) => op[0] === 'update'),
    );
    expect(account?.ops).toContainEqual(['update', { has_payment_method: false }]);
  });

  it('plusieurs comptes et aucun choisi : aucun compte n’est vérifié au hasard, le bilan demande de choisir', async () => {
    const connector = new FakeMetaConnector();
    const account = (id: string, name: string) => ({
      id,
      name,
      statusCode: 1,
      statusLabel: 'Actif',
      usable: true,
      currency: 'XAF',
      timezone: 'Africa/Douala',
      pixelsCount: 0,
    });
    connector.listAdAccounts = () =>
      Promise.resolve([
        account('act_100000000001', 'lyon'),
        account('act_100000000002', 'Lyon'),
        account('act_100000000003', 'Autre'),
      ]);
    const svc = new FakeClient().reply(
      sealedRow(),
      ...STARTER_PLAN,
      ok(null), // upsert comptes
      ok([]), // marqueur déjà posé
      ok([
        { id: 'a1', meta_ad_account_id: 'act_100000000001' },
        { id: 'a2', meta_ad_account_id: 'act_100000000002' },
        { id: 'a3', meta_ad_account_id: 'act_100000000003' },
      ]),
      ok([]), // aucun compte actif, et trois utilisables : Pubeka n'en choisit pas
      ok([{ id: 'p1' }]), // Pages déjà connues
      ok(null), // upsert Pages
      ok([{ id: 'p1', meta_page_id: '200000000001', active: true }]),
      ok([
        { id: 'a1', meta_ad_account_id: 'act_100000000001', is_active: false, name: 'lyon' },
        { id: 'a2', meta_ad_account_id: 'act_100000000002', is_active: false, name: 'Lyon' },
        { id: 'a3', meta_ad_account_id: 'act_100000000003', is_active: false, name: 'Autre' },
      ]),
      PAGE_ROWS,
      ok(null), // Page : Instagram, WhatsApp
      ok(null), // bilan enregistré
    );
    const result = await runMetaHealthCheck(
      memberCtx(new FakeClient().reply(connectionRow()), svc),
      CONN,
      metaDeps(connector),
    );
    expect(connector.lastHealthTarget).toEqual({ adAccountId: null, pageId: '200000000001' });
    // Rien n'est écrit sur un compte : ni moyen de paiement « absent », ni quoi que ce soit.
    expect(
      svc.calls.some((c) => c.target === 'ad_accounts' && c.ops.some((op) => op[0] === 'update')),
    ).toBe(false);
    expect(result.ad_account).toBeNull();
    const byKey = Object.fromEntries(result.items.map((i) => [i.key, i]));
    for (const key of ['business_portfolio', 'ad_account', 'payment_method', 'pixel'] as const) {
      expect(byKey[key]).toMatchObject({ ok: false, awaiting_choice: true });
      expect(byKey[key]?.guide_slug).toBeUndefined();
    }
    expect(byKey.ad_account?.required).toBe(true);
    // Ce qui ne dépend pas du compte reste exact.
    expect(['page', 'instagram', 'whatsapp', 'permissions'].map((k) => [k, byKey[k]?.ok])).toEqual([
      ['page', true],
      ['instagram', true],
      ['whatsapp', true],
      ['permissions', true],
    ]);
  });

  it('un seul compte utilisable mais non choisi (le choisi a disparu) : le bilan demande le choix, aucun compte n’est vérifié ni dit « prêt »', async () => {
    const connector = new FakeMetaConnector();
    const svc = new FakeClient().reply(
      sealedRow(),
      ...STARTER_PLAN,
      ok(null),
      ok([]), // marqueur déjà posé : ce n'est plus la première fois
      ok([{ id: 'a1', meta_ad_account_id: 'act_100000000001' }]),
      ok([]), // aucun compte actif : Pubeka n'en choisit pas un autre
      ok([{ id: 'p1' }]), // Pages déjà connues
      ok(null),
      ok([{ id: 'p1', meta_page_id: '200000000001', active: true }]),
      ok([{ id: 'a1', meta_ad_account_id: 'act_100000000001', is_active: false, name: 'Unique' }]),
      PAGE_ROWS,
      ok(null), // Page : Instagram, WhatsApp
      ok(null), // bilan enregistré
    );
    const result = await runMetaHealthCheck(
      memberCtx(new FakeClient().reply(connectionRow()), svc),
      CONN,
      metaDeps(connector),
    );
    expect(connector.lastHealthTarget).toEqual({ adAccountId: null, pageId: '200000000001' });
    expect(
      svc.calls.some((c) => c.target === 'ad_accounts' && c.ops.some((op) => op[0] === 'update')),
    ).toBe(false);
    expect(result.ad_account).toBeNull();
    const byKey = Object.fromEntries(result.items.map((i) => [i.key, i]));
    expect(byKey.ad_account).toMatchObject({ ok: false, awaiting_choice: true });
    expect(result.items.filter((i) => i.key === 'ad_account' && i.ok)).toEqual([]);
  });

  it('sans compte publicitaire ni Page : bilan rouge, aucun contrôle auprès de Meta', async () => {
    const connector = new FakeMetaConnector();
    connector.listAdAccounts = () => Promise.resolve([]);
    connector.listPages = () => Promise.resolve([]);
    const svc = new FakeClient().reply(
      sealedRow(),
      ...STARTER_PLAN,
      ok([]), // comptes connus
      ok([]), // aucun actif
      ok([]), // Pages connues
      ok([]), // comptes enregistrés
      ok([]), // Pages enregistrées
      ok(null), // bilan
    );
    const result = await runMetaHealthCheck(
      memberCtx(new FakeClient().reply(connectionRow()), svc),
      CONN,
      metaDeps(connector),
    );
    expect(connector.lastHealthTarget).toBeNull();
    expect(result.items.filter((i) => i.ok)).toEqual([]);
    expect(result.items.find((i) => i.key === 'ad_account')).toMatchObject({
      required: true,
      guide_slug: 'ad-account',
    });
  });

  it('EC-META-01 : jeton refusé par Meta → connexion marquée « expired », erreur 424', async () => {
    const connector = new FakeMetaConnector();
    connector.listPages = () => Promise.reject(new AppError('meta_token_expired'));
    const svc = new FakeClient().reply(sealedRow(), ok(null));
    await expect(
      runMetaHealthCheck(
        memberCtx(new FakeClient().reply(connectionRow()), svc),
        CONN,
        metaDeps(connector),
      ),
    ).rejects.toMatchObject({ code: 'meta_token_expired' });
    const update = svc.calls.find((c) => c.target === 'meta_connections');
    expect(update?.ops).toContainEqual(['update', { status: 'expired' }]);
  });

  it('une panne de Meta (502) est renvoyée telle quelle, sans marquer la connexion expirée', async () => {
    const connector = new FakeMetaConnector();
    connector.listAdAccounts = () => Promise.reject(new AppError('meta_error'));
    const svc = new FakeClient().reply(sealedRow());
    await expect(
      runMetaHealthCheck(
        memberCtx(new FakeClient().reply(connectionRow()), svc),
        CONN,
        metaDeps(connector),
      ),
    ).rejects.toMatchObject({ code: 'meta_error' });
    expect(svc.calls.some((c) => c.target === 'meta_connections')).toBe(false);
  });

  it('une connexion déjà expirée (date passée) → 424 sans appeler Meta, statut enregistré', async () => {
    const connector = new FakeMetaConnector();
    const svc = new FakeClient().reply(ok(null));
    await expect(
      runMetaHealthCheck(
        memberCtx(
          new FakeClient().reply(connectionRow({ expires_at: '2026-10-01T00:00:00.000Z' })),
          svc,
        ),
        CONN,
        metaDeps(connector),
      ),
    ).rejects.toMatchObject({ code: 'meta_token_expired' });
    expect(svc.calls.map((c) => c.target)).toEqual(['meta_connections']);
  });

  it('une connexion révoquée → 424 sans rien écrire', async () => {
    const svc = new FakeClient();
    await expect(
      runMetaHealthCheck(
        memberCtx(new FakeClient().reply(connectionRow({ status: 'revoked' })), svc),
        CONN,
        metaDeps(),
      ),
    ).rejects.toMatchObject({ code: 'meta_token_expired' });
    expect(svc.calls).toHaveLength(0);
  });

  it('jeton introuvable pour cette connexion → not_found', async () => {
    const svc = new FakeClient().reply(ok([]));
    await expect(
      runMetaHealthCheck(memberCtx(new FakeClient().reply(connectionRow()), svc), CONN, metaDeps()),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it.each([
    ['editor', 'active', 'role_insufficient'],
    ['viewer', 'active', 'role_insufficient'],
    ['owner', 'read_only', 'workspace_read_only'],
    ['owner', 'suspended', 'workspace_suspended'],
  ] as const)('refuse %s dans un espace %s', async (role, access, code) => {
    const db = new FakeClient();
    await expect(
      runMetaHealthCheck(memberCtx(db, new FakeClient(), role, access), CONN, metaDeps()),
    ).rejects.toMatchObject({ code });
    expect(db.calls).toHaveLength(0);
  });
});

/** Plusieurs Pages listées : la synchronisation ne relit pas « Pages déjà connues » (elle n'active d'office que l'unique Page). */
function multiPageReplies(rows: FakeResponse): FakeResponse[] {
  const replies = happyReplies();
  const known = replies.findIndex(
    (r) => r.data !== null && JSON.stringify(r.data) === '[{"id":"p1"}]',
  );
  const at = replies.indexOf(PAGE_ROWS);
  return [
    ...replies.slice(0, known),
    ...replies.slice(known + 1, at),
    rows,
    ...replies.slice(at + 1),
  ];
}

describe('runMetaHealthCheck : ce que Meta ne dit pas n’est ni « lié » ni « non lié » (EC-META-14, EC-META-15)', () => {
  const run = (connector: FakeMetaConnector, svc: FakeClient) =>
    runMetaHealthCheck(
      memberCtx(new FakeClient().reply(connectionRow()), svc),
      CONN,
      metaDeps(connector),
    );
  const pageUpdate = (svc: FakeClient) =>
    svc.calls.find((c) => c.target === 'pages' && c.ops.some((op) => op[0] === 'update'));

  it('EC-META-14 : WhatsApp illisible → la valeur précédente reste en base, la ligne dit « impossible de vérifier »', async () => {
    const connector = new FakeMetaConnector();
    connector.simulatePageLinks('200000000001', { whatsapp: { state: 'unknown' } });
    const svc = happySvc();
    const result = await run(connector, svc);
    const update = pageUpdate(svc)?.ops.find((op) => op[0] === 'update')?.[1] as Record<
      string,
      unknown
    >;
    expect(update).toEqual({ instagram_account_id: '17841400000000001' });
    expect(result.items.find((i) => i.key === 'whatsapp')).toEqual({
      key: 'whatsapp',
      ok: false,
      recommended: true,
      unknown: true,
    });
  });

  it('EC-META-14 : Instagram et WhatsApp illisibles → aucune écriture sur la Page', async () => {
    const connector = new FakeMetaConnector();
    connector.simulatePageLinks('200000000001', {
      whatsapp: { state: 'unknown' },
      instagram: { state: 'unknown' },
    });
    const svc = new FakeClient().reply(
      ...happyReplies().filter((_, i, all) => i !== all.length - 2),
    );
    await run(connector, svc);
    expect(pageUpdate(svc)).toBeUndefined();
  });

  it('EC-META-15 : paiement illisible → has_payment_method devient null (inconnu), la ligne dit « impossible de vérifier »', async () => {
    const connector = new FakeMetaConnector();
    connector.simulatePaymentUnknown();
    const svc = happySvc();
    const result = await run(connector, svc);
    const account = svc.calls.find(
      (c) => c.target === 'ad_accounts' && c.ops.some((op) => op[0] === 'update'),
    );
    expect(account?.ops).toContainEqual(['update', { has_payment_method: null }]);
    expect(result.items.find((i) => i.key === 'payment_method')).toEqual({
      key: 'payment_method',
      ok: false,
      unknown: true,
    });
  });

  it('EC-META-15 : compte personnel sans portefeuille → utilisable, la ligne est verte avec la note « compte personnel »', async () => {
    const connector = new FakeMetaConnector();
    connector.simulatePersonalAccount();
    const result = await run(connector, happySvc());
    expect(result.items.find((i) => i.key === 'business_portfolio')).toEqual({
      key: 'business_portfolio',
      ok: true,
      note: 'personal_account',
    });
    expect(result.items.find((i) => i.key === 'ad_account')?.ok).toBe(true);
  });

  it('EC-META-14 : les AUTRES Pages actives sont relues aussi ; une erreur sur l’une n’empêche pas les autres', async () => {
    const connector = new FakeMetaConnector();
    connector.simulatePages([
      { id: '200000000001', name: 'Boutique Awa', category: null },
      { id: '200000000002', name: 'Salon Lyon', category: null },
      { id: '200000000003', name: 'Troisième', category: null },
    ]);
    connector.simulatePageLinks('200000000002', {
      whatsapp: { state: 'none' },
      instagram: { state: 'linked', value: '17841400000000002' },
    });
    connector.simulatePageLinks('200000000003', {
      whatsapp: { state: 'unknown' },
      instagram: { state: 'unknown' },
    });
    const svc = new FakeClient().reply(
      ...multiPageReplies(
        ok([
          { id: 'p1', meta_page_id: '200000000001', active: true, name: 'Boutique Awa' },
          { id: 'p2', meta_page_id: '200000000002', active: true, name: 'Salon Lyon' },
          { id: 'p3', meta_page_id: '200000000003', active: true, name: 'Troisième' },
          { id: 'p4', meta_page_id: '200000000004', active: false, name: 'Inactive' },
        ]),
      ),
      ok(null), // Page p2
    );
    const result = await run(connector, svc);
    // Seules les Pages ACTIVES autres que la Page contrôlée sont relues : ni l'inactive, ni la Page déjà contrôlée.
    expect(connector.linksReadFor).toEqual(['200000000002', '200000000003']);
    const updates = svc.calls.filter(
      (c) => c.target === 'pages' && c.ops.some((op) => op[0] === 'update'),
    );
    expect(updates).toHaveLength(2); // la Page contrôlée et p2 ; p3 est illisible : rien n'est écrit
    expect(updates[1]?.ops).toContainEqual(['eq', 'id', 'p2']);
    expect(updates[1]?.ops).toContainEqual([
      'update',
      {
        instagram_account_id: '17841400000000002',
        whatsapp_linked: false,
        whatsapp_number: null,
        whatsapp_checked_at: NOW.toISOString(),
      },
    ]);
    // Le bilan montré reste celui de la Page contrôlée.
    expect(result.page).toEqual({ name: 'Boutique Awa' });
    expect(JSON.stringify(result)).not.toContain('237650198196');
  });

  it('EC-META-14 : la relecture des autres Pages en panne (hors jeton) ne fait pas échouer le bilan', async () => {
    const connector = new FakeMetaConnector();
    connector.simulatePages([
      { id: '200000000001', name: 'Boutique Awa', category: null },
      { id: '200000000002', name: 'Salon Lyon', category: null },
    ]);
    connector.simulateLinksFailure(new AppError('meta_error'));
    const svc = new FakeClient().reply(
      ...multiPageReplies(
        ok([
          { id: 'p1', meta_page_id: '200000000001', active: true, name: 'Boutique Awa' },
          { id: 'p2', meta_page_id: '200000000002', active: true, name: 'Salon Lyon' },
        ]),
      ),
    );
    const result = await run(connector, svc);
    expect(result.page).toEqual({ name: 'Boutique Awa' });
    expect(pageUpdate(svc)).toBeDefined();
  });

  it('EC-META-01 : un jeton refusé pendant la relecture des autres Pages marque la connexion « expired »', async () => {
    const connector = new FakeMetaConnector();
    connector.simulatePages([
      { id: '200000000001', name: 'Boutique Awa', category: null },
      { id: '200000000002', name: 'Salon Lyon', category: null },
    ]);
    connector.simulateLinksFailure(new AppError('meta_token_expired'));
    const svc = new FakeClient().reply(
      ...multiPageReplies(
        ok([
          { id: 'p1', meta_page_id: '200000000001', active: true, name: 'Boutique Awa' },
          { id: 'p2', meta_page_id: '200000000002', active: true, name: 'Salon Lyon' },
        ]),
      ),
      ok(null),
    );
    await expect(run(connector, svc)).rejects.toMatchObject({ code: 'meta_token_expired' });
    expect(
      svc.calls.some(
        (c) =>
          c.target === 'meta_connections' &&
          c.ops.some((op) => op[0] === 'update' && JSON.stringify(op[1]).includes('expired')),
      ),
    ).toBe(true);
  });
});
