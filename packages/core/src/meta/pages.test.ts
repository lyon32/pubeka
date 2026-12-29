// Pages Facebook : liste, activation dans la limite de la formule, changement de Page sans verrou de période
// (APPFLOW §6.2, TR-PLA-08, EC-CAMP-03 remplacé le 28/12/2026). La vraie base est prouvée par les tests d'intégration des routes.
import { describe, expect, it } from 'vitest';
import { FakeClient } from '../fake-client.test-helper';
import type { LockPauseDeps } from '../campaigns/lock/pause-workspace';
import { listPages, replaceActivePages, updatePage, upgradeTarget } from './pages';
import { STARTER_PLAN, WS, memberCtx, ok, PLANS } from './meta.test-helper';

const PAGE = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  meta_page_id: '200000000001',
  name: 'Boutique Awa',
  active: true,
  instagram_account_id: null,
  whatsapp_linked: false,
  ad_language: 'fr',
  ad_address: 'vous',
  lost_at: null,
  ...over,
});
const PRO_PLAN = [
  ok([
    { workspace_id: WS, plan_code: 'pro', status: 'active', period_end: 'x', grace_until: null },
  ]),
  PLANS,
  ok({ period_start: '2026-10-01T00:00:00.000Z' }),
];

describe('upgradeTarget', () => {
  it('propose la formule au-dessus, aucune pour la plus haute', () => {
    expect(upgradeTarget('starter')).toBe('pro');
    expect(upgradeTarget('pro')).toBe('business');
    expect(upgradeTarget('business')).toBeNull();
  });
});

describe('listPages', () => {
  it('liste les Pages avec leur état et la limite de la formule (aucun verrou de période)', async () => {
    const db = new FakeClient().reply(
      ok([
        PAGE({
          instagram_account_id: '300000000001',
          whatsapp_linked: true,
          ad_language: 'en',
          ad_address: 'tu',
        }),
        PAGE({ id: 'p2', name: null, meta_page_id: '200000000002', active: false }),
      ]),
    );
    const svc = new FakeClient().reply(...PRO_PLAN);
    const result = await listPages(memberCtx(db, svc, 'viewer'));
    expect(result.quotas).toEqual({ pages_active: 1, pages_limit: 3 });
    expect(result.data).toEqual([
      {
        id: 'p1',
        meta_page_id: '200000000001',
        name: 'Boutique Awa',
        active: true,
        instagram_linked: true,
        whatsapp_linked: true,
        ad_language: 'en',
        ad_address: 'tu',
        lost: false,
        can_advertise: null,
        whatsapp_known: false,
        out_of_plan: false,
      },
      expect.objectContaining({
        id: 'p2',
        name: '200000000002',
        active: false,
        lost: false,
        out_of_plan: false, // Pro permet 3 Pages, 1 seule est active : il reste de la place
      }),
    ]);
    expect(db.calls[0]?.ops).toContainEqual(['eq', 'workspace_id', WS]);
    expect(db.calls).toHaveLength(1);
    expect(result.data[0]).not.toHaveProperty('locked_for_period');
  });

  it('EC-META-03 : une Page perdue chez Meta est rendue perdue, jamais « hors formule » (une seule raison à afficher)', async () => {
    const db = new FakeClient().reply(
      ok([
        PAGE({ id: 'p1', active: false, lost_at: '2026-12-20T00:00:00Z' }),
        PAGE({ id: 'p2', active: false }),
        PAGE({ id: 'p3', active: true }),
      ]),
    );
    const svc = new FakeClient().reply(...PRO_PLAN);
    const result = await listPages(memberCtx(db, svc, 'viewer'));
    expect(result.data.map((p) => [p.id, p.lost, p.out_of_plan])).toEqual([
      ['p1', true, false],
      ['p2', false, false],
      ['p3', false, false],
    ]);
    expect(result.quotas).toEqual({ pages_active: 1, pages_limit: 3 });
  });

  it('hors formule = non active, non perdue ET limite atteinte ; sinon simplement inactive', async () => {
    const rows = [PAGE({ id: 'p1', active: true }), PAGE({ id: 'p2', active: false })];
    const full = await listPages(
      memberCtx(
        new FakeClient().reply(ok(rows)),
        new FakeClient().reply(...STARTER_PLAN),
        'viewer',
      ),
    );
    expect(full.data.map((p) => [p.id, p.out_of_plan])).toEqual([
      ['p1', false],
      ['p2', true],
    ]);
    const room = await listPages(
      memberCtx(new FakeClient().reply(ok(rows)), new FakeClient().reply(...PRO_PLAN), 'viewer'),
    );
    expect(room.data.map((p) => [p.id, p.out_of_plan])).toEqual([
      ['p1', false],
      ['p2', false],
    ]);
  });

  it('sans abonnement : limite de Starter', async () => {
    const db = new FakeClient().reply(ok([PAGE()]));
    const svc = new FakeClient().reply(...STARTER_PLAN);
    const result = await listPages(memberCtx(db, svc));
    expect(result.quotas).toEqual({ pages_active: 1, pages_limit: 1 });
    expect(db.calls).toHaveLength(1);
  });
});

describe('updatePage', () => {
  /** Lecture initiale (404 si absente), puis relecture finale. */
  const dbWith = (...extra: ReturnType<typeof ok>[]) =>
    new FakeClient().reply(ok(PAGE()), ...extra);

  it('active une Page : la limite est transmise à la base, sans période (aucun verrou)', async () => {
    const db = dbWith(ok(PAGE({ active: true })));
    // lecture 1 (page), relecture (page)
    const svc = new FakeClient().reply(...PRO_PLAN, ok('ok'));
    const result = await updatePage(memberCtx(db, svc), 'p1', { active: true });
    expect(result.active).toBe(true);
    const rpc = svc.calls.find((c) => c.target === 'rpc:set_page_active');
    expect(rpc?.ops).toContainEqual(['args', { ws: WS, p_page: 'p1', want: true, max_pages: 3 }]);
  });

  it('TR-PLA-08 : limite atteinte → 402 page_limit_reached avec la formule à proposer, rien d’autre n’est écrit', async () => {
    const db = dbWith(ok([]));
    const svc = new FakeClient().reply(...STARTER_PLAN, ok('limit'));
    await expect(
      updatePage(memberCtx(db, svc), 'p1', { active: true, ad_language: 'en' }),
    ).rejects.toMatchObject({
      code: 'page_limit_reached',
      opts: { meta: { pages_limit: 1, upgrade_to: 'pro' } },
    });
    expect(db.calls.some((c) => c.ops.some((op) => op[0] === 'update'))).toBe(false);
  });

  it('EC-META-03 : activer une Page perdue chez Meta → 409 conflict page_lost, rien d’autre n’est écrit', async () => {
    const db = dbWith(ok([]));
    const svc = new FakeClient().reply(...PRO_PLAN, ok('lost'));
    await expect(
      updatePage(memberCtx(db, svc), 'p1', { active: true, ad_language: 'en' }),
    ).rejects.toMatchObject({ code: 'conflict', opts: { meta: { reason: 'page_lost' } } });
    expect(db.calls.some((c) => c.ops.some((op) => op[0] === 'update'))).toBe(false);
  });

  it('formule la plus haute : pas de formule à proposer', async () => {
    const business = [
      ok([
        {
          workspace_id: WS,
          plan_code: 'business',
          status: 'active',
          period_end: 'x',
          grace_until: null,
        },
      ]),
      ok([{ code: 'business', max_members: 5, max_pages: 10, campaigns_per_period: 10 }]),
      ok(null),
    ];
    const svc = new FakeClient().reply(...business, ok('limit'));
    await expect(
      updatePage(memberCtx(dbWith(), svc), 'p1', { active: true }),
    ).rejects.toMatchObject({
      code: 'page_limit_reached',
      opts: { meta: { pages_limit: 10 } },
    });
  });

  it('EC-CAMP-03 : une Page peut être quittée tout de suite, même après une campagne de la période (plus de 409 page_locked)', async () => {
    const svc = new FakeClient().reply(...PRO_PLAN, ok('ok'));
    const result = await updatePage(
      memberCtx(dbWith(ok(PAGE({ active: false })), ok([{ id: 'p2' }])), svc),
      'p1',
      { active: false },
    );
    expect(result.active).toBe(false);
    expect(result.out_of_plan).toBe(false); // 1 Page active sur 3 : il reste de la place
    const rpc = svc.calls.find((c) => c.target === 'rpc:set_page_active');
    expect(rpc?.ops).toContainEqual(['args', { ws: WS, p_page: 'p1', want: false, max_pages: 3 }]);
  });

  it('règle la langue et le ton des pubs avec le client de l’utilisateur, filtré par espace', async () => {
    const db = dbWith(ok(null), ok(PAGE({ ad_language: 'en', ad_address: 'tu' })));
    const svc = new FakeClient().reply(...STARTER_PLAN);
    const result = await updatePage(memberCtx(db, svc, 'editor'), 'p1', {
      ad_language: 'en',
      ad_address: 'tu',
    });
    expect(result).toMatchObject({ ad_language: 'en', ad_address: 'tu' });
    const update = db.calls.find((c) => c.ops.some((op) => op[0] === 'update'));
    expect(update?.ops).toContainEqual(['update', { ad_language: 'en', ad_address: 'tu' }]);
    expect(update?.ops).toContainEqual(['eq', 'workspace_id', WS]);
    expect(svc.calls.some((c) => c.target === 'rpc:set_page_active')).toBe(false);
  });

  it.each([
    ['editor', { active: true }],
    ['viewer', { ad_language: 'en' as const }],
  ] as const)('refuse %s', async (role, patch) => {
    const svc = new FakeClient();
    await expect(
      updatePage(memberCtx(new FakeClient(), svc, role), 'p1', patch),
    ).rejects.toMatchObject({
      code: 'role_insufficient',
    });
    expect(svc.calls).toHaveLength(0);
  });

  it('refuse un espace en lecture seule', async () => {
    await expect(
      updatePage(memberCtx(new FakeClient(), new FakeClient(), 'owner', 'read_only'), 'p1', {
        active: true,
      }),
    ).rejects.toMatchObject({ code: 'workspace_read_only' });
  });

  it('une Page d’un autre espace → not_found avant toute écriture', async () => {
    const db = new FakeClient().reply(ok(null));
    const svc = new FakeClient().reply(...STARTER_PLAN);
    await expect(updatePage(memberCtx(db, svc), 'p1', { active: true })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(svc.calls.some((c) => c.target === 'rpc:set_page_active')).toBe(false);
  });
});

describe('EC-CAMP-03, TR-PLA-08 : remplacer les Pages actives d’un coup', () => {
  // Aucun appel à Meta ici : les publicités vivantes sont prouvées par les tests d'intégration (vraie base, fausse Meta).
  const deps: LockPauseDeps = {
    connector: {
      pause: () => Promise.reject(new Error('Meta ne doit pas être appelé')),
      getStatus: () => Promise.reject(new Error('Meta ne doit pas être appelé')),
    },
    loadToken: () => Promise.reject(new Error('jeton inutile')),
  };
  const P1 = '00000000-0000-4000-8000-0000000000a1';
  const P2 = '00000000-0000-4000-8000-0000000000a2';
  const P3 = '00000000-0000-4000-8000-0000000000a3';
  const P4 = '00000000-0000-4000-8000-0000000000a4';

  it('remplace la liste avec la limite de la formule, rend les Pages désactivées, puis la liste et les quotas', async () => {
    const svc = new FakeClient().reply(
      ...PRO_PLAN,
      ok([]), // droits de publicité des Pages demandées
      ok([{ deactivated_page_id: P1 }]),
      ok([{ id: P1 }]), // Pages inactives (pause)
      ok([]), // aucune publicité vivante dessus
      ...PRO_PLAN,
    );
    const db = new FakeClient().reply(ok([PAGE({ id: P2 }), PAGE({ id: P1, active: false })]));
    const result = await replaceActivePages(memberCtx(db, svc), [P2, P3], deps);
    const rpc = svc.calls.find((c) => c.target === 'rpc:replace_active_pages');
    expect(rpc?.ops).toContainEqual(['args', { ws: WS, p_page_ids: [P2, P3], p_max_pages: 3 }]);
    expect(result.deactivated_page_ids).toEqual([P1]);
    expect(result.pause).toEqual({ paused: 0, pending: false });
    expect(result.quotas).toEqual({ pages_active: 1, pages_limit: 3 });
  });

  it('plus de Pages que la formule → 402 page_limit_reached avant toute écriture, avec la formule à proposer', async () => {
    const svc = new FakeClient().reply(...PRO_PLAN);
    await expect(
      replaceActivePages(memberCtx(new FakeClient(), svc), [P1, P2, P3, P4], deps),
    ).rejects.toMatchObject({
      code: 'page_limit_reached',
      opts: { meta: { pages_limit: 3, upgrade_to: 'business' } },
    });
    expect(svc.calls.some((c) => c.target === 'rpc:replace_active_pages')).toBe(false);
  });

  it('EC-META-03 : une Page perdue chez Meta dans la liste → 409 conflict page_lost, rien ne change, aucune pause', async () => {
    const svc = new FakeClient().reply(...PRO_PLAN, ok([]), {
      data: null,
      error: { code: 'PL001', message: 'Page perdue chez Meta' },
    });
    await expect(
      replaceActivePages(memberCtx(new FakeClient(), svc), [P1], deps),
    ).rejects.toMatchObject({ code: 'conflict', opts: { meta: { reason: 'page_lost' } } });
    // Seule lecture permise : les droits de publicité des Pages demandées ; aucune écriture, aucune pause.
    expect(
      svc.calls.some(
        (c) =>
          c.target === 'campaigns' ||
          (c.target === 'pages' &&
            c.ops.some((op) => op[0] !== 'select' && op[0] !== 'eq' && op[0] !== 'in')),
      ),
    ).toBe(false);
  });

  it('une Page d’un autre espace → not_found, rien ne change, aucune pause', async () => {
    const svc = new FakeClient().reply(...PRO_PLAN, ok([]), {
      data: null,
      error: { code: 'P0002', message: 'Page introuvable' },
    });
    await expect(
      replaceActivePages(memberCtx(new FakeClient(), svc), [P1], deps),
    ).rejects.toMatchObject({ code: 'not_found' });
    // Seule lecture permise : les droits de publicité des Pages demandées ; aucune écriture, aucune pause.
    expect(
      svc.calls.some(
        (c) =>
          c.target === 'campaigns' ||
          (c.target === 'pages' &&
            c.ops.some((op) => op[0] !== 'select' && op[0] !== 'eq' && op[0] !== 'in')),
      ),
    ).toBe(false);
  });

  it.each(['editor', 'viewer'] as const)('%s : refusé avant tout appel', async (role) => {
    const svc = new FakeClient();
    await expect(
      replaceActivePages(memberCtx(new FakeClient(), svc, role), [P1], deps),
    ).rejects.toMatchObject({ code: 'role_insufficient' });
    expect(svc.calls).toHaveLength(0);
  });

  it('espace en lecture seule : refusé avant tout appel', async () => {
    const svc = new FakeClient();
    await expect(
      replaceActivePages(memberCtx(new FakeClient(), svc, 'owner', 'read_only'), [P1], deps),
    ).rejects.toMatchObject({ code: 'workspace_read_only' });
    expect(svc.calls).toHaveLength(0);
  });

  it('Meta ou la lecture des publicités en échec : le changement de Page reste fait, `pause.pending` le dit (la tâche rattrape)', async () => {
    const svc = new FakeClient().reply(
      ...PRO_PLAN,
      ok([]), // droits de publicité des Pages demandées
      ok([{ deactivated_page_id: P1 }]),
      { data: null, error: { code: 'XX000', message: 'base indisponible' } }, // lecture des Pages inactives
      ...PRO_PLAN,
    );
    const db = new FakeClient().reply(ok([PAGE({ id: P2 })]));
    const result = await replaceActivePages(memberCtx(db, svc), [P2], deps);
    expect(result.deactivated_page_ids).toEqual([P1]);
    expect(result.pause).toEqual({ paused: 0, pending: true });
  });
});

describe('EC-META-13 : droit de publicité d’une Page (jamais une affaire de paiement : le compte publicitaire paie)', () => {
  const deps: LockPauseDeps = {
    connector: {
      pause: () => Promise.reject(new Error('Meta ne doit pas être appelé')),
      getStatus: () => Promise.reject(new Error('Meta ne doit pas être appelé')),
    },
    loadToken: () => Promise.reject(new Error('jeton inutile')),
  };
  const P2 = '00000000-0000-4000-8000-0000000000a2';
  const noRight = { reason: 'page_no_ads_right' };

  it('la liste dit le droit (vrai, faux, inconnu) et si WhatsApp a déjà été lu', async () => {
    const db = new FakeClient().reply(
      ok([
        PAGE({ id: 'a', can_advertise: true, whatsapp_checked_at: '2026-12-29T09:00:00Z' }),
        PAGE({ id: 'b', can_advertise: false }),
        PAGE({ id: 'c', can_advertise: null }),
      ]),
    );
    const result = await listPages(memberCtx(db, new FakeClient().reply(...PRO_PLAN), 'viewer'));
    expect(result.data.map((p) => [p.id, p.can_advertise, p.whatsapp_known])).toEqual([
      ['a', true, true],
      ['b', false, false],
      ['c', null, false],
    ]);
  });

  it('activer une Page sans droit de publicité → 409 conflict page_no_ads_right, rien n’est écrit', async () => {
    const db = new FakeClient().reply(ok(PAGE({ active: false, can_advertise: false })));
    const svc = new FakeClient().reply(...PRO_PLAN);
    await expect(updatePage(memberCtx(db, svc), 'p1', { active: true })).rejects.toMatchObject({
      code: 'conflict',
      opts: { meta: noRight },
    });
    expect(svc.calls.some((c) => c.target === 'rpc:set_page_active')).toBe(false);
  });

  it('activer une Page au droit inconnu (null) reste permis', async () => {
    const db = new FakeClient().reply(
      ok(PAGE({ active: false, can_advertise: null })),
      ok(PAGE({ active: true, can_advertise: null })),
    );
    const svc = new FakeClient().reply(...PRO_PLAN, ok('ok'));
    const view = await updatePage(memberCtx(db, svc), 'p1', { active: true }, undefined);
    expect(view.active).toBe(true);
  });

  it('une Page déjà active qui perd le droit se désactive encore, et ses réglages restent modifiables (aucune pause automatique)', async () => {
    const db = new FakeClient().reply(
      ok(PAGE({ active: true, can_advertise: false })),
      ok(PAGE({ active: false, can_advertise: false })),
      ok([]), // Pages actives (calcul « hors formule »)
    );
    const svc = new FakeClient().reply(...PRO_PLAN, ok('ok'));
    const view = await updatePage(memberCtx(db, svc), 'p1', { active: false });
    expect(view.active).toBe(false);
  });

  it('remplacer les Pages actives par une liste qui contient une Page inactive sans droit → 409 page_no_ads_right, aucune écriture', async () => {
    const svc = new FakeClient().reply(
      ...PRO_PLAN,
      ok([{ id: P2, active: false, lost_at: null, can_advertise: false }]),
    );
    await expect(
      replaceActivePages(memberCtx(new FakeClient(), svc), [P2], deps),
    ).rejects.toMatchObject({ code: 'conflict', opts: { meta: noRight } });
    expect(svc.calls.some((c) => c.target === 'rpc:replace_active_pages')).toBe(false);
  });

  it('une Page déjà active qui a perdu le droit peut rester dans la liste des Pages gardées', async () => {
    const svc = new FakeClient().reply(
      ...PRO_PLAN,
      ok([{ id: P2, active: true, lost_at: null, can_advertise: false }]),
      ok([]), // aucune Page désactivée
      ok([]), // Pages inactives (pause)
      ...PRO_PLAN,
    );
    const db = new FakeClient().reply(ok([PAGE({ id: P2, can_advertise: false })]));
    const result = await replaceActivePages(memberCtx(db, svc), [P2], deps);
    expect(result.deactivated_page_ids).toEqual([]);
  });
});
