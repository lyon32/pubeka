import { describe, expect, it } from 'vitest';
import { MetaGraphError } from './errors';
import { failure, FakeGraph, type GraphReply } from './fake-graph.test-helper';
import {
  describeAdAccountStatus,
  getAdAccountPixels,
  getAdAccounts,
  getBusinessPixels,
  getConnectedInstagramAccount,
  getConnectedWhatsAppAccount,
  getGrantedPermissions,
  getPixelsOverview,
  getUserPages,
  getWhatsAppAccounts,
  listAdAccountsWithPixels,
  pageTokenOrUser,
  readAdAccountFacts,
  readPageLinks,
} from './accounts';
import { toAppError } from './errors';

// Tests portés de backend/src/services/facebookPixels.test.js et backend/src/controllers/adAccountSwitch.test.js
// (TR-PLA-02) : `jest.mock('axios')` est remplacé par une fausse Graph API.
const refus = (message: string) => failure({ code: 200, message }, 403);

describe('getBusinessPixels', () => {
  it("liste les ensembles de l'entreprise avec leur nom", async () => {
    const graph = new FakeGraph(() => ({
      data: [
        { id: '1', name: 'Mon pixel' },
        { id: '2', name: 'Boutique' },
      ],
    }));

    const pixels = await getBusinessPixels(graph.client(), 'B1', 'jeton');

    expect(pixels).toEqual([
      { id: '1', name: 'Mon pixel', last_fired_time: null },
      { id: '2', name: 'Boutique', last_fired_time: null },
    ]);
    expect(graph.calls[0]?.path).toMatch(/B1\/owned_pixels$/);
  });

  it('renvoie une liste vide sans entreprise, sans appeler Meta', async () => {
    const graph = new FakeGraph(() => ({}));
    expect(await getBusinessPixels(graph.client(), null, 'jeton')).toEqual([]);
    expect(graph.calls).toHaveLength(0);
  });

  it("renvoie une liste vide si le jeton n'a pas la permission, sans lever", async () => {
    const graph = new FakeGraph(() => refus('(#200) Requires business_management permission'));
    expect(await getBusinessPixels(graph.client(), 'B1', 'jeton')).toEqual([]);
  });
});

describe('getPixelsOverview', () => {
  it('sépare rattachés et non rattachés, sans doublon', async () => {
    const graph = new FakeGraph((call) => {
      if (call.path.endsWith('/adspixels')) return { data: [{ id: '1', name: 'Rattaché' }] };
      if (call.path.endsWith('/owned_pixels')) {
        return {
          data: [
            { id: '1', name: 'Rattaché' },
            { id: '2', name: "Seul dans l'entreprise" },
          ],
        };
      }
      return { business: { id: 'B1' } };
    });

    const vue = await getPixelsOverview(graph.client(), 'act_9', 'jeton');

    expect(vue.attached.map((p) => p.id)).toEqual(['1']);
    expect(vue.business_unattached).toEqual([
      { id: '2', name: "Seul dans l'entreprise", last_fired_time: null },
    ]);
  });

  it("lit l'entreprise du compte quand elle n'est pas fournie", async () => {
    const graph = new FakeGraph((call) => {
      if (call.path.endsWith('/adspixels')) return { data: [] };
      if (call.path.endsWith('/owned_pixels')) return { data: [{ id: '2', name: 'X' }] };
      expect(call.params.fields).toMatch(/business/);
      return { business: { id: 'B1' } };
    });

    const vue = await getPixelsOverview(graph.client(), '9', 'jeton');
    expect(vue.business_unattached).toHaveLength(1);
    expect(graph.calls.map((c) => c.path)).toContain('act_9');
  });

  it("renvoie les rattachés même si la lecture de l'entreprise échoue", async () => {
    const graph = new FakeGraph((call) =>
      call.path.endsWith('/adspixels') ? { data: [{ id: '1', name: 'P' }] } : refus('permission'),
    );

    const vue = await getPixelsOverview(graph.client(), 'act_9', 'jeton');
    expect(vue.attached).toHaveLength(1);
    expect(vue.business_unattached).toEqual([]);
  });

  it('utilise l’entreprise fournie sans la relire sur le compte', async () => {
    const graph = new FakeGraph((call) =>
      call.path.endsWith('/adspixels') ? { data: [] } : { data: [{ id: '5', name: 'Z' }] },
    );
    const vue = await getPixelsOverview(graph.client(), 'act_9', 'jeton', 'B7');
    expect(vue.business_unattached.map((p) => p.id)).toEqual(['5']);
    expect(graph.calls.map((c) => c.path)).not.toContain('act_9');
  });

  it('échoue si le compte lui-même est illisible (comportement existant)', async () => {
    const graph = new FakeGraph(() => refus('compte refusé'));
    await expect(getPixelsOverview(graph.client(), 'act_9', 'jeton')).rejects.toThrow(
      /ensembles de données/,
    );
  });
});

describe('getAdAccountPixels (inchangé)', () => {
  it('écarte les ensembles indisponibles', async () => {
    const graph = new FakeGraph(() => ({
      data: [
        { id: '1', name: 'A' },
        { id: '2', name: 'B', is_unavailable: true },
      ],
    }));
    expect((await getAdAccountPixels(graph.client(), 'act_1', 't')).map((p) => p.id)).toEqual([
      '1',
    ]);
  });

  it('préfixe act_ au numéro de compte et nomme un pixel sans nom', async () => {
    const graph = new FakeGraph(() => ({
      data: [{ id: '7', last_fired_time: '2026-10-01T00:00:00+0000' }],
    }));
    const pixels = await getAdAccountPixels(graph.client(), '123', 't');
    expect(graph.calls[0]?.path).toBe('act_123/adspixels');
    expect(pixels).toEqual([
      { id: '7', name: 'Pixel 7', last_fired_time: '2026-10-01T00:00:00+0000' },
    ]);
  });
});

describe('comptes publicitaires', () => {
  const COMPTES = [
    { id: 'act_3370547936417539', name: 'aaron', account_status: 2, currency: 'USD' },
    {
      id: 'act_1086412686842710',
      name: 'lyon',
      account_status: 1,
      currency: 'USD',
      timezone_name: 'Africa/Douala',
    },
  ];

  it('rend le statut en clair et le nombre d’ensembles de données', async () => {
    // Les pixels d'un côté (compte désactivé), le compte utilisable de l'autre : la situation qui rendait
    // le suivi des achats incompréhensible.
    const graph = new FakeGraph((call) => {
      if (call.path === 'me/adaccounts') return { data: COMPTES };
      return call.path.startsWith('act_3370547936417539')
        ? { data: [{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }] }
        : { data: [] };
    });

    const comptes = await listAdAccountsWithPixels(graph.client(), 'jeton');
    const aaron = comptes.find((c) => c.name === 'aaron');
    const lyon = comptes.find((c) => c.name === 'lyon');

    expect(aaron).toMatchObject({ statusLabel: 'Désactivé', usable: false, pixelsCount: 4 });
    expect(lyon).toMatchObject({
      statusLabel: 'Actif',
      usable: true,
      pixelsCount: 0,
      timezone: 'Africa/Douala',
    });
  });

  it("n'échoue pas quand un compte refuse la lecture de ses pixels", async () => {
    const graph = new FakeGraph((call) =>
      call.path === 'me/adaccounts' ? { data: COMPTES } : refus('accès refusé'),
    );
    const comptes = await listAdAccountsWithPixels(graph.client(), 'jeton');
    expect(comptes[0]?.pixelsCount).toBeNull();
  });

  it('jeton révoqué par Meta (190/460) → meta_token_expired, pas une erreur générique', async () => {
    // Relevé réel du 7 oct. 2026 : l'écran affichait « Erreur récupération des comptes publicitaires »
    // sans dire que Facebook avait coupé la session.
    const graph = new FakeGraph(() =>
      failure({ code: 190, error_subcode: 460, message: 'x' }, 401),
    );
    const error = await getAdAccounts(graph.client(), 'jeton').catch((e: unknown) => e);
    expect(toAppError(error).code).toBe('meta_token_expired');
  });

  it('les statuts de Meta sont traduits, un statut inconnu est refusé par prudence', () => {
    expect(describeAdAccountStatus(1)).toEqual({ usable: true, label: 'Actif' });
    expect(describeAdAccountStatus(9).usable).toBe(true);
    expect(describeAdAccountStatus(3).label).toBe('Impayé');
    expect(describeAdAccountStatus(42)).toEqual({ usable: false, label: 'Statut inconnu' });
  });

  it('EC-META-03 : suit la pagination de me/adaccounts jusqu’au bout (un compte manquant à tort bloquerait la publication)', async () => {
    const graph = new FakeGraph((call) =>
      call.path === 'me/adaccounts'
        ? {
            data: [{ id: 'act_1', account_status: 1 }],
            paging: { next: 'https://graph.facebook.com/v23.0/me/adaccounts?after=C1&limit=100' },
          }
        : { data: [{ id: 'act_2', account_status: 1 }] },
    );
    const comptes = await getAdAccounts(graph.client(), 'jeton');
    expect(comptes.map((c) => c.id)).toEqual(['act_1', 'act_2']);
    expect(graph.calls[0]?.params.limit).toBe('100');
  });

  it('EC-META-03 : une liste de comptes dont la fin n’est jamais atteinte est refusée, jamais rendue partielle', async () => {
    const graph = new FakeGraph(() => ({
      data: [{ id: 'act_1' }],
      paging: { next: 'https://graph.facebook.com/v23.0/me/adaccounts?after=C1' },
    }));
    await expect(getAdAccounts(graph.client(), 'jeton')).rejects.toThrow(/incompl/i);
  });

  it('un compte sans nom ni statut reste lisible', async () => {
    const graph = new FakeGraph(() => ({ data: [{ id: 'act_5' }] }));
    const [compte] = await getAdAccounts(graph.client(), 'jeton');
    expect(compte).toMatchObject({ name: 'act_5', usable: false, currency: null, timezone: null });
  });
});

describe('Pages et permissions', () => {
  it('liste les Pages avec leur jeton propre, comme AdFacile (me/accounts avec access_token)', async () => {
    const graph = new FakeGraph(() => ({
      data: [
        { id: 'P1', name: 'Lyon Deals', category: 'Boutique', access_token: 'JETON-PAGE' },
        { id: 'P2' },
      ],
    }));
    const pages = await getUserPages(graph.client(), 'jeton');
    expect(pages).toEqual([
      {
        id: 'P1',
        name: 'Lyon Deals',
        category: 'Boutique',
        accessToken: 'JETON-PAGE',
        canAdvertise: null,
      },
      { id: 'P2', name: 'P2', category: null, accessToken: null, canAdvertise: null },
    ]);
    expect(graph.calls[0]?.params.fields).toMatch(/access_token/);
  });

  it('EC-META-03 : suit la pagination de me/accounts jusqu’au bout (la liste rendue est complète)', async () => {
    const graph = new FakeGraph((call) =>
      call.params.after === undefined && call.path === 'me/accounts'
        ? {
            data: [{ id: 'P1' }],
            paging: { next: 'https://graph.facebook.com/v23.0/me/accounts?after=C1&limit=100' },
          }
        : { data: [{ id: 'P2' }] },
    );
    const pages = await getUserPages(graph.client(), 'jeton');
    expect(pages.map((p) => p.id)).toEqual(['P1', 'P2']);
    expect(graph.calls).toHaveLength(2);
    expect(graph.calls[0]?.params.limit).toBe('100');
  });

  it('EC-META-03 : une liste dont la fin n’est jamais atteinte est refusée, jamais rendue partielle', async () => {
    const graph = new FakeGraph(() => ({
      data: [{ id: 'P1' }],
      paging: { next: 'https://graph.facebook.com/v23.0/me/accounts?after=C1' },
    }));
    await expect(getUserPages(graph.client(), 'jeton')).rejects.toThrow(/incompl/i);
  });

  it('utilise le jeton de la Page quand il existe, sinon celui de l’utilisateur (repli d’AdFacile)', () => {
    expect(pageTokenOrUser({ accessToken: 'PAGE' }, 'USER')).toBe('PAGE');
    expect(pageTokenOrUser({ accessToken: null }, 'USER')).toBe('USER');
    expect(pageTokenOrUser(undefined, 'USER')).toBe('USER');
  });

  it('conserve la cause de Meta quand la lecture des Pages échoue', async () => {
    const graph = new FakeGraph(() => failure({ code: 190, message: 'x' }, 401));
    const error = await getUserPages(graph.client(), 'jeton').catch((e: unknown) => e);
    expect(toAppError(error).code).toBe('meta_token_expired');
  });

  it('ne garde que les permissions accordées', async () => {
    const graph = new FakeGraph(() => ({
      data: [
        { permission: 'ads_management', status: 'granted' },
        { permission: 'instagram_basic', status: 'declined' },
      ],
    }));
    expect(await getGrantedPermissions(graph.client(), 'jeton')).toEqual(['ads_management']);
  });

  it('signale l’échec de lecture des permissions', async () => {
    const graph = new FakeGraph(() => refus('non'));
    await expect(getGrantedPermissions(graph.client(), 'jeton')).rejects.toThrow(/permissions/);
  });
});

describe('Instagram et WhatsApp', () => {
  it('trouve le compte Instagram professionnel de la Page, ou null sans lever', async () => {
    const avec = new FakeGraph(() => ({
      instagram_business_account: { id: '1784', username: 'lyon' },
    }));
    expect(await getConnectedInstagramAccount(avec.client(), 'P1', 'jeton')).toEqual({
      id: '1784',
      username: 'lyon',
    });
    const sans = new FakeGraph(() => ({ id: 'P1' }));
    expect(await getConnectedInstagramAccount(sans.client(), 'P1', 'jeton')).toBeNull();
    const panne = new FakeGraph(() => failure({ code: 190, message: 'x' }, 401));
    expect(await getConnectedInstagramAccount(panne.client(), 'P1', 'jeton')).toBeNull();
  });

  it('trouve WhatsApp sur la Page', async () => {
    const graph = new FakeGraph(() => ({
      whatsapp_business_account: { id: 'W1', phone_number: '+237650198196', verified_name: 'Lyon' },
    }));
    expect(await getConnectedWhatsAppAccount(graph.client(), 'P1', 'jeton')).toEqual({
      id: 'W1',
      phoneNumber: '+237650198196',
      verifiedName: 'Lyon',
    });
  });

  it('retombe sur le Business Manager quand la Page n’a pas de WhatsApp', async () => {
    const graph = new FakeGraph((call) => {
      if (call.path === 'P1') return {};
      if (call.path === 'me/businesses') return { data: [{ id: 'B1', name: 'Entreprise' }] };
      if (call.path === 'B1/owned_whatsapp_business_accounts') return { data: [] };
      if (call.path === 'B1/client_whatsapp_business_accounts') return refus('non');
      return { data: [{ id: 'W2', phone_number: '+237600000000' }] };
    });
    expect(await getConnectedWhatsAppAccount(graph.client(), 'P1', 'jeton')).toEqual({
      id: 'W2',
      phoneNumber: '+237600000000',
      verifiedName: null,
    });
  });

  it('retombe sur le Business Manager quand la lecture de la Page échoue', async () => {
    const graph = new FakeGraph((call) =>
      call.path === 'P1' ? refus('non') : call.path === 'me/businesses' ? { data: [] } : {},
    );
    expect(await getConnectedWhatsAppAccount(graph.client(), 'P1', 'jeton')).toBeNull();
  });

  it('cesse de chercher dès que le jeton est invalide', async () => {
    const graph = new FakeGraph((call) =>
      call.path === 'me/businesses'
        ? { data: [{ id: 'B1' }] }
        : failure({ code: 190, message: 'x' }, 401),
    );
    expect(await getWhatsAppAccounts(graph.client(), 'jeton')).toBeNull();
    expect(graph.calls).toHaveLength(2);
  });

  it('renvoie null si la liste des entreprises est illisible', async () => {
    const graph = new FakeGraph(() => refus('non'));
    expect(await getWhatsAppAccounts(graph.client(), 'jeton')).toBeNull();
  });
});

it('MetaGraphError garde le statut HTTP et le message technique pour le diagnostic', async () => {
  const graph = new FakeGraph(() => failure({ code: 100, message: 'Invalid parameter' }, 400));
  const error = await graph
    .client()
    .get('x')
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MetaGraphError);
  expect(error).toMatchObject({ httpStatus: 400, message: 'Invalid parameter' });
});

describe('EC-META-13 : droit de publicité de la Page (`tasks` de me/accounts)', () => {
  const pagesAvec = (tasks: unknown) =>
    new FakeGraph(() => ({
      data: [{ id: 'P1', name: 'Lyon', ...(tasks === undefined ? {} : { tasks }) }],
    }));

  it.each([
    [['ADVERTISE'], true],
    [['CREATE_CONTENT', 'PROFILE_PLUS_ADVERTISE'], true],
    [['MANAGE'], true],
    [['PROFILE_PLUS_FULL_CONTROL'], true],
    [['ANALYZE', 'CREATE_CONTENT'], false],
    [[], false],
  ])('tasks %j → droit de publicité %s', async (tasks, attendu) => {
    const pages = await getUserPages(pagesAvec(tasks).client(), 'jeton');
    expect(pages[0]?.canAdvertise).toBe(attendu);
  });

  it('`tasks` absent de la réponse : inconnu (null), jamais « sans droit »', async () => {
    const pages = await getUserPages(pagesAvec(undefined).client(), 'jeton');
    expect(pages[0]?.canAdvertise).toBeNull();
  });
});

describe('EC-META-14 : Instagram et WhatsApp reliés à CETTE Page', () => {
  const lien = (page: Record<string, unknown> | 'refus' | 'revoque') =>
    new FakeGraph((call) => {
      if (call.path !== 'P1') return {};
      if (page === 'refus') return refus('non');
      if (page === 'revoque') return failure({ code: 190, message: 'x' }, 401);
      return page;
    });

  it('numéro relié à la Page : lié, numéro normalisé, lu avec le jeton de la Page', async () => {
    const graph = lien({ whatsapp_number: '+237 650 198 196', has_whatsapp_number: true });
    const links = await readPageLinks(graph.client(), 'P1', 'JETON-PAGE');
    expect(links.whatsapp).toEqual({ state: 'linked', value: '237650198196' });
    expect(graph.calls.every((c) => c.params.access_token === 'JETON-PAGE')).toBe(true);
    expect(graph.calls.some((c) => c.path === 'me/businesses')).toBe(false);
  });

  it('un compte WhatsApp du portefeuille n’est PAS un lien de la Page', async () => {
    const graph = new FakeGraph((call) =>
      call.path === 'P1'
        ? { has_whatsapp_number: false, has_whatsapp_business_number: false }
        : call.path === 'me/businesses'
          ? { data: [{ id: 'B1' }] }
          : { data: [{ id: 'WA', phone_number: '+237600000000' }] },
    );
    expect((await readPageLinks(graph.client(), 'P1', 'jeton')).whatsapp).toEqual({
      state: 'none',
    });
  });

  it('lié sans numéro lisible : lié, numéro null', async () => {
    const links = await readPageLinks(
      lien({ has_whatsapp_business_number: true }).client(),
      'P1',
      'jeton',
    );
    expect(links.whatsapp).toEqual({ state: 'linked', value: null });
  });

  it('lecture refusée : inconnu, ni lié ni non lié', async () => {
    const links = await readPageLinks(lien('refus').client(), 'P1', 'jeton');
    expect(links.whatsapp).toEqual({ state: 'unknown' });
    expect(links.instagram).toEqual({ state: 'unknown' });
  });

  it('réponse sans aucun des champs WhatsApp (droits absents) : inconnu', async () => {
    const links = await readPageLinks(lien({ id: 'P1' }).client(), 'P1', 'jeton');
    expect(links.whatsapp).toEqual({ state: 'unknown' });
  });

  it('Instagram : lié, absent, ou inconnu en cas d’erreur', async () => {
    const lie = await readPageLinks(
      lien({
        instagram_business_account: { id: '17841400000000001' },
        has_whatsapp_number: false,
      }).client(),
      'P1',
      'jeton',
    );
    expect(lie.instagram).toEqual({ state: 'linked', value: '17841400000000001' });
    const sans = await readPageLinks(
      lien({ id: 'P1', has_whatsapp_number: false }).client(),
      'P1',
      'jeton',
    );
    expect(sans.instagram).toEqual({ state: 'none' });
  });

  it('jeton révoqué : l’erreur remonte (la connexion est à refaire), jamais « non lié »', async () => {
    await expect(readPageLinks(lien('revoque').client(), 'P1', 'jeton')).rejects.toBeInstanceOf(
      MetaGraphError,
    );
  });

  it('le numéro n’apparaît dans aucune erreur lorsque la lecture échoue', async () => {
    const graph = lien('refus');
    const links = await readPageLinks(graph.client(), 'P1', 'jeton');
    expect(JSON.stringify(links)).not.toMatch(/\d{8}/);
  });
});

describe('EC-META-15 : moyen de paiement et portefeuille du compte publicitaire', () => {
  const compte = (reply: GraphReply | Record<string, unknown>) =>
    new FakeGraph((call) => (call.path === 'act_1' ? reply : {}));

  it('funding_source présent, portefeuille présent : paiement présent, compte dans un portefeuille', async () => {
    const graph = compte({ funding_source: '123', business: { id: 'B1', name: 'Entreprise' } });
    expect(await readAdAccountFacts(graph.client(), 'act_1', 'jeton', true)).toEqual({
      payment: 'present',
      portfolio: 'portfolio',
    });
    expect(graph.calls[0]?.params.fields).toBe('funding_source,business');
  });

  it('compte actif, lecture réussie sans funding_source : aucun moyen de paiement ; sans business : compte personnel', async () => {
    expect(
      await readAdAccountFacts(compte({ id: 'act_1' }).client(), 'act_1', 'jeton', true),
    ).toEqual({ payment: 'missing', portfolio: 'personal' });
  });

  it('lecture en erreur : inconnu, jamais « absent »', async () => {
    const facts = await readAdAccountFacts(compte(refus('non')).client(), 'act_1', 'jeton', true);
    expect(facts).toEqual({ payment: 'unknown', portfolio: 'unknown' });
  });

  it('compte désactivé sans funding_source (Meta ne le donne pas) : inconnu ; portefeuille lu quand même', async () => {
    const facts = await readAdAccountFacts(
      compte({ business: { id: 'B1' } }).client(),
      'act_1',
      'jeton',
      false,
    );
    expect(facts).toEqual({ payment: 'unknown', portfolio: 'portfolio' });
  });

  it('jeton révoqué : l’erreur remonte (meta_token_expired), jamais « absent »', async () => {
    const graph = compte(failure({ code: 190, message: 'x' }, 401));
    await expect(readAdAccountFacts(graph.client(), 'act_1', 'jeton', true)).rejects.toBeInstanceOf(
      MetaGraphError,
    );
  });
});
