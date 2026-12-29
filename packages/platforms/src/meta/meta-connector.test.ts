import { describe, expect, it } from 'vitest';
import { AppError } from '@pubeka/contracts';
import { CONTRACT_SPEC } from '../contract/platform-connector.contract';
import { failure, FakeGraph, type GraphHandler } from './fake-graph.test-helper';
import { decimalToCents, META_SCOPES, MetaConnector } from './meta-connector';

const REDIRECT_URI = 'https://exemple.trycloudflare.com/api/facebook/callback';
const APP_ID = '1982764035683375';
const TOKEN = { accessToken: 'JETON', expiresAt: null };
const NOW = () => new Date('2026-10-01T00:00:00Z');
const REFS = {
  campaignId: 'C1',
  adsetId: 'A1',
  adId: 'AD1',
  creativeId: 'CR1',
  adAccountId: 'act_1',
};

function connecteur(
  handler: GraphHandler = () => ({}),
  extra: Partial<ConstructorParameters<typeof MetaConnector>[0]> = {},
) {
  const graph = new FakeGraph(handler);
  return {
    graph,
    meta: new MetaConnector({
      appId: APP_ID,
      appSecret: 'secret-de-test',
      now: NOW,
      fetch: graph.fetch,
      allowedMediaHosts: ['cdn.test'],
      ...extra,
    }),
  };
}

// Tests portés de backend/src/controllers/facebookController.test.js (getAuthUrl, TR-PLA-02). Le `state` signé
// et à usage unique relève de S11 (oauthState) : le connecteur le transporte sans le fabriquer.
describe('MetaConnector.authorizeUrl', () => {
  const SCOPES_ATTENDUS = [
    'pages_show_list',
    'ads_management',
    'ads_read',
    'business_management',
    'pages_read_engagement',
    'instagram_basic',
    'whatsapp_business_management',
  ];

  it('Facebook Login for Business : config_id remplace scope quand il est configuré', () => {
    // Relevé réel (8 oct. 2026) : l'app « Entreprise » renvoyait « Feature Unavailable » au dialogue appelé avec scope.
    const url = new URL(
      connecteur(undefined, { loginConfigId: '1588765496066346' }).meta.authorizeUrl(
        'etat',
        REDIRECT_URI,
      ),
    );
    expect(url.searchParams.get('config_id')).toBe('1588765496066346');
    expect(url.searchParams.has('scope')).toBe(false);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
  });

  it('cible le dialogue OAuth de la version configurée', () => {
    const url = new URL(
      connecteur(undefined, { graphVersion: 'v23.0' }).meta.authorizeUrl('etat', REDIRECT_URI),
    );
    expect(url.origin).toBe('https://www.facebook.com');
    expect(url.pathname).toBe('/v23.0/dialog/oauth');
    expect(new URL(connecteur().meta.authorizeUrl('e', REDIRECT_URI)).pathname).toBe(
      '/v26.0/dialog/oauth',
    );
  });

  it('transmet le client_id, le redirect_uri exact et le state', () => {
    const url = new URL(connecteur().meta.authorizeUrl('etat-signe', REDIRECT_URI));
    expect(url.searchParams.get('client_id')).toBe(APP_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(url.searchParams.get('state')).toBe('etat-signe');
    expect(url.searchParams.get('auth_type')).toBe('rerequest');
  });

  it('demande les permissions attendues, sans en omettre', () => {
    const url = new URL(connecteur().meta.authorizeUrl('etat', REDIRECT_URI));
    expect(url.searchParams.get('scope')?.split(',')).toEqual(SCOPES_ATTENDUS);
    expect(META_SCOPES).toEqual(SCOPES_ATTENDUS);
  });

  it("ne met jamais le secret de l'application dans l'URL", () => {
    expect(connecteur().meta.authorizeUrl('etat', REDIRECT_URI)).not.toContain('secret-de-test');
  });
});

// Porté de backend/src/config/facebook.test.js : la partie qui relève du connecteur (version de la Graph API,
// configuration incomplète). La validation de l'adresse de retour (chemin du callback, https) revient à S11.
describe('MetaConnector — configuration', () => {
  it('utilise la version de la Graph API configurée pour le dialogue OAuth et les appels', async () => {
    const { graph, meta } = connecteur(() => ({ data: [] }), { graphVersion: 'v42.0' });
    expect(new URL(meta.authorizeUrl('e', REDIRECT_URI)).pathname).toBe('/v42.0/dialog/oauth');
    await meta.listPages(TOKEN);
    expect(graph.calls).toHaveLength(1);
  });

  it('retombe sur une version par défaut en l’absence de configuration', () => {
    expect(new URL(connecteur().meta.authorizeUrl('e', REDIRECT_URI)).pathname).toMatch(
      /^\/v\d+\.\d+\/dialog\/oauth$/,
    );
  });

  it.each([
    ['appId', { appId: '' }],
    ['appSecret', { appSecret: '' }],
  ])('refuse de démarrer sans %s, en le nommant', (nom, extra) => {
    expect(() => connecteur(undefined, extra)).toThrow(AppError);
    try {
      connecteur(undefined, extra);
    } catch (error) {
      expect(String((error as AppError).cause)).toContain(nom);
    }
  });

  it('refuse de démarrer sans hôtes de médias (obligatoires)', () => {
    expect(() => connecteur(undefined, { allowedMediaHosts: [] })).toThrow(AppError);
    // @ts-expect-error les hôtes de médias sont obligatoires
    expect(() => new MetaConnector({ appId: APP_ID, appSecret: 's', now: NOW })).toThrow(AppError);
  });

  it('S16 : un compte hors dollar sans taux est refusé à la création ET à la modification, sans aucun appel d’écriture', async () => {
    const { graph, meta } = connecteur(() => ({ data: [] }));
    const sansTaux = { ...CONTRACT_SPEC, account: { code: 'NGN' } };
    const created = await meta.createCampaign(TOKEN, sansTaux).catch((e: unknown) => e);
    expect(created).toBeInstanceOf(AppError);
    expect(created).toMatchObject({ code: 'validation_failed' });
    const updated = await meta
      .updateCampaign(TOKEN, REFS, { dailyBudgetUsdCents: 500, account: { code: 'NGN' } })
      .catch((e: unknown) => e);
    expect(updated).toMatchObject({ code: 'validation_failed' });
    expect(graph.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('S16 : convertit le budget dans la monnaie du compte (5 $ à 1 500 NGN = 750 000 unités mineures)', async () => {
    const posts: Record<string, unknown>[] = [];
    const { meta } = connecteur((call) => {
      if (call.method === 'POST') {
        posts.push((call.body ?? {}) as Record<string, unknown>);
        return { id: `${call.path.split('/').pop() ?? ''}-id` };
      }
      return { timezone_name: 'Africa/Lagos' };
    });
    await meta.createCampaign(TOKEN, {
      ...CONTRACT_SPEC,
      account: { code: 'NGN', perUsd: 1500 },
    });
    expect(posts.find((p) => 'daily_budget' in p)).toMatchObject({ daily_budget: 750_000 });
  });

  it('S16 : cherche un lieu (Targeting Search) sans rien écrire', async () => {
    const { graph, meta } = connecteur(() => ({
      data: [
        { key: '2447439', name: 'Douala', type: 'city', country_code: 'CM', region: 'Littoral' },
        { name: 'sans clé' },
      ],
    }));
    const found = await meta.searchLocations(TOKEN, {
      name: 'Douala',
      countryCode: 'CM',
      type: 'city',
    });
    expect(found).toEqual([
      { key: '2447439', name: 'Douala', type: 'city', countryCode: 'CM', region: 'Littoral' },
    ]);
    const call = graph.calls[0];
    expect(call?.method).toBe('GET');
    expect(call?.path).toBe('search');
    expect(call?.params).toMatchObject({
      type: 'adgeolocation',
      q: 'Douala',
      location_types: '["city"]',
      country_code: 'CM',
    });
    expect(graph.calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  it('transmet les hôtes de médias à la création : un média hors liste est refusé', async () => {
    const { meta } = connecteur(
      (call) => (call.method === 'POST' ? { id: 'X' } : { timezone_name: 'UTC' }),
      { allowedMediaHosts: ['stockage.pubeka.test'] },
    );
    await expect(
      meta.createCampaign(TOKEN, {
        ...CONTRACT_SPEC,
        creative: { mediaType: 'image', mediaUrl: 'https://cdn.test/a.jpg', message: 'x' },
      }),
    ).rejects.toMatchObject({ code: 'validation_failed' });
  });
});

describe('MetaConnector.exchangeCode', () => {
  it('échange le code puis le jeton court contre un jeton de 60 jours', async () => {
    const { graph, meta } = connecteur((call) =>
      call.params.grant_type === 'fb_exchange_token'
        ? { access_token: 'LONG', expires_in: 5184000 }
        : { access_token: 'COURT', expires_in: 3600 },
    );
    const token = await meta.exchangeCode('CODE', REDIRECT_URI);
    expect(token).toEqual({ accessToken: 'LONG', expiresAt: new Date('2026-11-30T00:00:00Z') });
    expect(graph.calls[0]?.params).toMatchObject({
      code: 'CODE',
      redirect_uri: REDIRECT_URI,
      client_id: APP_ID,
    });
    expect(graph.calls[1]?.params).toMatchObject({ fb_exchange_token: 'COURT' });
  });

  it('accepte un jeton sans date d’expiration (utilisateur système)', async () => {
    const { meta } = connecteur(() => ({ access_token: 'T' }));
    expect((await meta.exchangeCode('c', REDIRECT_URI)).expiresAt).toBeNull();
  });

  it('un refus de Meta devient meta_error, sans le secret ni le code dans le message', async () => {
    const { meta } = connecteur(() => failure({ code: 100, message: 'Invalid verification code' }));
    const erreur = await meta.exchangeCode('CODE', REDIRECT_URI).catch((e: unknown) => e);
    expect(erreur).toBeInstanceOf(AppError);
    expect(erreur).toMatchObject({ code: 'meta_error' });
    expect((erreur as AppError).message).not.toMatch(/secret|CODE/);
  });
});

describe('MetaConnector — comptes et Pages', () => {
  it('liste les comptes avec leurs ensembles de données, et les Pages', async () => {
    const { meta } = connecteur((call) => {
      if (call.path === 'me/adaccounts')
        return { data: [{ id: 'act_1', name: 'Lyon', account_status: 1, currency: 'USD' }] };
      if (call.path === 'me/accounts') return { data: [{ id: 'P1', name: 'Page' }] };
      return { data: [{ id: 'px' }] };
    });
    expect((await meta.listAdAccounts(TOKEN))[0]).toMatchObject({
      id: 'act_1',
      usable: true,
      pixelsCount: 1,
    });
    expect(await meta.listPages(TOKEN)).toEqual([
      { id: 'P1', name: 'Page', category: null, canAdvertise: null },
    ]);
    const avecJeton = connecteur((call) =>
      call.path === 'me/accounts'
        ? { data: [{ id: 'P1', name: 'Page', access_token: 'JETON-PAGE' }] }
        : {},
    );
    expect(JSON.stringify(await avecJeton.meta.listPages(TOKEN))).not.toContain('JETON-PAGE');
  });

  it('jeton révoqué → meta_token_expired', async () => {
    const { meta } = connecteur(() =>
      failure({ code: 190, error_subcode: 460, message: 'x' }, 401),
    );
    await expect(meta.listAdAccounts(TOKEN)).rejects.toMatchObject({
      code: 'meta_token_expired',
      status: 424,
    });
  });
});

describe('MetaConnector.healthCheck (F1)', () => {
  const sante: GraphHandler = (call) => {
    if (call.path === 'me/adaccounts')
      return { data: [{ id: 'act_1', name: 'Lyon', account_status: 1 }] };
    if (call.path === 'me/accounts')
      return { data: [{ id: 'P1', name: 'Page', access_token: 'JETON-PAGE' }] };
    if (call.path === 'me/businesses') return { data: [{ id: 'B1' }] };
    if (call.path === 'B1/owned_whatsapp_business_accounts') return { data: [{ id: 'WA' }] };
    if (call.path === 'act_1' && call.params.fields === 'funding_source,business')
      return { funding_source: '123', business: { id: 'B1' } };
    if (call.path === 'P1')
      return {
        instagram_business_account: { id: 'IG' },
        has_whatsapp_number: true,
        whatsapp_number: '+237 650 198 196',
      };
    if (call.path.endsWith('adspixels')) return { data: [{ id: 'px' }] };
    if (call.path === 'me/permissions')
      return { data: META_SCOPES.map((permission) => ({ permission, status: 'granted' })) };
    return { data: [] };
  };

  it('EC-META-14 : lit Instagram et WhatsApp de CETTE Page avec le jeton de la Page, sans chercher dans le portefeuille', async () => {
    const { graph, meta } = connecteur(sante);
    await meta.healthCheck(TOKEN, '1', 'P1');
    expect(graph.find('GET', 'P1')[0]?.params.access_token).toBe('JETON-PAGE');
    expect(graph.find('GET', 'me/businesses')).toEqual([]);
    expect(graph.find('GET', 'P1').every((c) => c.params.access_token === 'JETON-PAGE')).toBe(true);
  });

  it('retombe sur le jeton de l’utilisateur quand la Page n’a pas de jeton propre', async () => {
    const { graph, meta } = connecteur((call) =>
      call.path === 'me/accounts' ? { data: [{ id: 'P1', name: 'Page' }] } : sante(call),
    );
    await meta.healthCheck(TOKEN, '1', 'P1');
    expect(graph.find('GET', 'P1')[0]?.params.access_token).toBe('JETON');
  });

  it('rend tout au vert pour un compte complet, sans jeton dans le détail', async () => {
    const items = await connecteur(sante).meta.healthCheck(TOKEN, '1', 'P1');
    expect(Object.fromEntries(items.map((i) => [i.key, i.status]))).toEqual({
      ad_account: 'ok',
      business_portfolio: 'ok',
      payment_method: 'ok',
      page: 'ok',
      instagram: 'ok',
      whatsapp: 'ok',
      pixel: 'ok',
      permissions: 'ok',
    });
    expect(JSON.stringify(items)).not.toContain('JETON');
    expect(items.find((i) => i.key === 'whatsapp')?.detail).toEqual({ number: '237650198196' });
  });

  it('EC-META-15 : funding_source en erreur de lecture = inconnu, pas « manquant » ; compte personnel = utilisable, sans portefeuille', async () => {
    const lecture = connecteur((call) =>
      call.path === 'act_1' && call.params.fields === 'funding_source,business'
        ? failure({ code: 1, message: 'x' }, 500)
        : sante(call),
    );
    const items = await lecture.meta.healthCheck(TOKEN, '1', 'P1');
    expect(items.find((i) => i.key === 'payment_method')?.status).toBe('unknown');
    expect(items.find((i) => i.key === 'business_portfolio')?.status).toBe('unknown');

    const personnel = connecteur((call) =>
      call.path === 'act_1' && call.params.fields === 'funding_source,business'
        ? { funding_source: '1' }
        : sante(call),
    );
    const perso = await personnel.meta.healthCheck(TOKEN, '1', 'P1');
    expect(perso.find((i) => i.key === 'business_portfolio')).toMatchObject({
      status: 'ok',
      detail: { personal: true },
    });
    expect(perso.find((i) => i.key === 'payment_method')?.status).toBe('ok');
  });

  it('EC-META-14 : une lecture refusée de la Page rend WhatsApp et Instagram « inconnus », jamais « manquants »', async () => {
    const items = await connecteur((call) =>
      call.path === 'P1' ? failure({ code: 200, message: 'x' }, 403) : sante(call),
    ).meta.healthCheck(TOKEN, '1', 'P1');
    expect(items.find((i) => i.key === 'whatsapp')?.status).toBe('unknown');
    expect(items.find((i) => i.key === 'instagram')?.status).toBe('unknown');
  });

  it('EC-META-13 : listPages rend le droit de publicité de chaque Page, sans jamais sortir son jeton', async () => {
    const { meta } = connecteur((call) =>
      call.path === 'me/accounts'
        ? {
            data: [
              { id: 'P1', name: 'A', access_token: 'JETON-PAGE', tasks: ['ANALYZE'] },
              { id: 'P2', name: 'B', tasks: ['ADVERTISE'] },
              { id: 'P3', name: 'C' },
            ],
          }
        : {},
    );
    const pages = await meta.listPages(TOKEN);
    expect(pages.map((p) => p.canAdvertise)).toEqual([false, true, null]);
    expect(JSON.stringify(pages)).not.toContain('JETON-PAGE');
  });

  it('EC-META-14 : readPagesLinks lit chaque Page avec son jeton ; une Page en échec n’empêche pas les autres', async () => {
    const { graph, meta } = connecteur((call) => {
      if (call.path === 'me/accounts')
        return {
          data: [
            { id: 'P1', name: 'A', access_token: 'T1' },
            { id: 'P2', name: 'B', access_token: 'T2' },
          ],
        };
      if (call.path === 'P1') return failure({ code: 200, message: 'x' }, 403);
      if (call.path === 'P2') return { has_whatsapp_number: false };
      return {};
    });
    const links = await meta.readPagesLinks(TOKEN, ['P1', 'P2']);
    expect(links.map((l) => [l.pageId, l.whatsapp.state])).toEqual([
      ['P1', 'unknown'],
      ['P2', 'none'],
    ]);
    expect(graph.find('GET', 'P2')[0]?.params.access_token).toBe('T2');
    expect(graph.find('GET', 'me/accounts')).toHaveLength(1);
  });

  it('signale ce qui manque : paiement, Page, Instagram, WhatsApp, pixel, permissions', async () => {
    const vide = connecteur((call) => {
      if (call.path === 'me/permissions')
        return { data: [{ permission: 'ads_read', status: 'granted' }] };
      if (call.path === 'me/adaccounts')
        return { data: [{ id: 'act_1', name: 'Lyon', account_status: 1 }] };
      if (call.path === 'P1') return { has_whatsapp_number: false };
      return { data: [] };
    });
    const items = await vide.meta.healthCheck(TOKEN, '1', 'P1');
    const statuts = Object.fromEntries(items.map((i) => [i.key, i.status]));
    expect(statuts).toMatchObject({
      ad_account: 'ok',
      business_portfolio: 'ok',
      payment_method: 'missing',
      page: 'missing',
      instagram: 'missing',
      whatsapp: 'missing',
      pixel: 'missing',
      permissions: 'warning',
    });
    expect(items.find((i) => i.key === 'permissions')?.detail?.missing).toContain('ads_management');
  });

  it('compte absent de la liste de Meta : « manquant », et son paiement reste inconnu (rien à lire)', async () => {
    const items = await connecteur(() => ({ data: [] })).meta.healthCheck(TOKEN, '1', 'P1');
    expect(items.find((i) => i.key === 'ad_account')?.status).toBe('missing');
    expect(items.find((i) => i.key === 'payment_method')?.status).toBe('unknown');
  });

  it('prévient quand le compte est inutilisable ou que les pixels sont à partager', async () => {
    const { meta } = connecteur((call) => {
      if (call.path === 'me/adaccounts')
        return { data: [{ id: 'act_1', name: 'Lyon', account_status: 2 }] };
      if (call.path.endsWith('adspixels')) return { data: [] };
      if (call.path === 'act_1') return { funding_source: '1', business: { id: 'B' } };
      if (call.path === 'B/owned_pixels') return { data: [{ id: 'px2' }] };
      return { data: [] };
    });
    const items = await meta.healthCheck(TOKEN, 'act_1', 'P1');
    expect(items.find((i) => i.key === 'ad_account')).toMatchObject({
      status: 'warning',
      detail: { label: 'Désactivé' },
    });
    expect(items.find((i) => i.key === 'pixel')).toMatchObject({
      status: 'warning',
      detail: { unattached: 1 },
    });
  });

  it('sans compte choisi (null) : seuls Page, Instagram, WhatsApp et permissions sont vérifiés, aucun compte n’est lu', async () => {
    const { graph, meta } = connecteur(sante);
    const items = await meta.healthCheck(TOKEN, null, 'P1');
    expect(items.map((i) => [i.key, i.status])).toEqual([
      ['page', 'ok'],
      ['instagram', 'ok'],
      ['whatsapp', 'ok'],
      ['permissions', 'ok'],
    ]);
    expect(graph.find('GET', 'me/adaccounts')).toEqual([]);
    expect(graph.find('GET', 'act_1')).toEqual([]);
    expect(graph.calls.some((c) => c.path.endsWith('adspixels'))).toBe(false);
  });

  it('jeton révoqué → meta_token_expired', async () => {
    const { meta } = connecteur(() => failure({ code: 190, message: 'x' }, 401));
    await expect(meta.healthCheck(TOKEN, '1', 'P1')).rejects.toMatchObject({
      code: 'meta_token_expired',
    });
  });
});

describe('MetaConnector — campagne', () => {
  it('crée une campagne complète et renvoie ses identifiants', async () => {
    const etapes: string[] = [];
    const { meta } = connecteur(
      (call) =>
        call.method === 'POST'
          ? { id: `${call.path.split('/').pop() ?? ''}-id` }
          : { timezone_name: 'Africa/Douala' },
      { onStep: (n) => etapes.push(n), upload: {} },
    );
    const refs = await meta.createCampaign(TOKEN, CONTRACT_SPEC);
    expect(refs).toMatchObject({ campaignId: 'campaigns-id', adId: 'ads-id' });
    expect(etapes).toContain('publicite');
  });

  it('convertit une validation Pubeka en validation_failed et un budget trop bas en budget_too_low', async () => {
    const { graph, meta } = connecteur();
    await expect(
      meta.createCampaign(TOKEN, { ...CONTRACT_SPEC, targeting: { locations: [] } }),
    ).rejects.toMatchObject({
      code: 'validation_failed',
    });
    await expect(
      meta.createCampaign(TOKEN, { ...CONTRACT_SPEC, dailyBudgetUsdCents: 50 }),
    ).rejects.toMatchObject({
      code: 'budget_too_low',
      status: 422,
    });
    expect(graph.calls).toHaveLength(0);
  });

  it('refus de paiement de Meta → meta_payment_method_missing, après annulation', async () => {
    const { graph, meta } = connecteur((call) => {
      if (call.method === 'DELETE') return { success: true };
      if (call.path.endsWith('/adsets')) return failure({ code: 2635, message: 'x' });
      if (call.method === 'POST') return { id: 'C' };
      return { timezone_name: 'UTC' };
    });
    await expect(meta.createCampaign(TOKEN, CONTRACT_SPEC)).rejects.toMatchObject({
      code: 'meta_payment_method_missing',
    });
    expect(graph.find('DELETE', 'C')).toHaveLength(1);
  });

  it('pause, reprise, modification et suppression passent par Meta, du bon niveau', async () => {
    const { graph, meta } = connecteur(() => ({ success: true, timezone_name: 'UTC' }));
    await meta.pause(TOKEN, REFS);
    await meta.resume(TOKEN, REFS);
    await meta.updateCampaign(TOKEN, REFS, { name: 'N' });
    expect(await meta.deleteCampaign(TOKEN, REFS)).toBe(true);
    const chemins = graph.calls.map((c) => `${c.method} ${c.path}`);
    expect(chemins).toEqual([
      'POST AD1',
      'POST A1',
      'POST C1',
      'POST C1',
      'POST A1',
      'POST AD1',
      'POST C1',
      'DELETE C1',
      'DELETE CR1',
    ]);
  });

  it('une erreur Graph devient une AppError pour chaque opération', async () => {
    const { meta } = connecteur(() => failure({ code: 17, message: 'x' }));
    for (const call of [
      meta.pause(TOKEN, REFS),
      meta.resume(TOKEN, REFS),
      meta.updateCampaign(TOKEN, REFS, { name: 'N' }),
      meta.deleteCampaign(TOKEN, REFS),
      meta.getStatus(TOKEN, REFS),
      meta.fetchStats(TOKEN, REFS, { since: '2026-10-01', until: '2026-10-02' }),
      meta.fetchRejection(TOKEN, REFS),
    ]) {
      await expect(call).rejects.toMatchObject({ code: 'meta_error', status: 502 });
    }
  });
});

describe('MetaConnector.getStatus', () => {
  it.each([
    ['ACTIVE', 'active'],
    ['PAUSED', 'paused'],
    ['CAMPAIGN_PAUSED', 'paused'],
    ['ADSET_PAUSED', 'paused'],
    ['PENDING_REVIEW', 'in_review'],
    ['PREAPPROVED', 'in_review'],
    ['IN_PROCESS', 'in_review'],
    ['DISAPPROVED', 'rejected'],
    ['DELETED', 'stopped'],
    ['ARCHIVED', 'stopped'],
    ['WITH_ISSUES', 'error'],
    ['PENDING_BILLING_INFO', 'error'],
    ['QUELQUE_CHOSE_DE_NEUF', 'error'],
  ])('traduit %s en %s', async (raw, attendu) => {
    const { meta } = connecteur(() => ({ effective_status: raw }));
    expect(await meta.getStatus(TOKEN, REFS)).toEqual({ status: attendu, rawStatus: raw });
  });

  it('lit la publicité, à défaut la campagne, et signale un statut absent', async () => {
    const { graph, meta } = connecteur(() => ({}));
    expect((await meta.getStatus(TOKEN, { ...REFS, adId: null })).rawStatus).toBe('UNKNOWN');
    expect(graph.calls[0]?.path).toBe('C1');
  });
});

describe('MetaConnector.fetchStats', () => {
  it('lit les insights jour par jour et convertit en entiers (centimes, compteurs)', async () => {
    const { graph, meta } = connecteur(() => ({
      data: [
        {
          date_start: '2026-10-01',
          impressions: '1200',
          reach: '900',
          clicks: '45',
          spend: '12.345',
          frequency: '1.33',
          ctr: '3.75',
          cpm: '10.29',
          actions: [
            { action_type: 'link_click', value: '40' },
            { action_type: 'lead', value: '3' },
          ],
        },
        { date_start: '2026-10-02' },
      ],
    }));
    const days = await meta.fetchStats(TOKEN, REFS, { since: '2026-10-01', until: '2026-10-02' });
    expect(days[0]).toEqual({
      date: '2026-10-01',
      spendUsdCents: 1235,
      impressions: 1200,
      reach: 900,
      clicks: 45,
      results: 3,
      resultType: 'lead',
      cpmUsdCents: 1029,
      ctr: 3.75,
      frequency: 1.33,
    });
    expect(days[1]).toMatchObject({
      spendUsdCents: 0,
      results: 0,
      resultType: null,
      cpmUsdCents: null,
      ctr: null,
    });
    expect(graph.calls[0]?.params).toMatchObject({
      time_increment: '1',
      level: 'campaign',
      time_range: JSON.stringify({ since: '2026-10-01', until: '2026-10-02' }),
    });
  });

  it('renvoie une liste vide quand Meta n’a rien', async () => {
    expect(
      await connecteur(() => ({})).meta.fetchStats(TOKEN, REFS, {
        since: '2026-10-01',
        until: '2026-10-02',
      }),
    ).toEqual([]);
  });

  it('decimalToCents ne passe jamais par un flottant et ignore ce qui n’est pas un montant', () => {
    expect(decimalToCents('0.1')).toBe(10);
    expect(decimalToCents('1.005')).toBe(101);
    expect(decimalToCents('7')).toBe(700);
    expect(decimalToCents('-2.50')).toBe(-250);
    expect(decimalToCents('3.')).toBe(300);
    expect(decimalToCents('abc')).toBe(0);
    expect(decimalToCents(undefined)).toBe(0);
  });
});

describe('MetaConnector.fetchRejection', () => {
  it('renvoie le motif d’une publicité refusée', async () => {
    const { meta } = connecteur(() => ({
      effective_status: 'DISAPPROVED',
      ad_review_feedback: { global: { '2490010': 'Texte trop promotionnel' } },
    }));
    expect(await meta.fetchRejection(TOKEN, REFS)).toEqual({
      reason: 'Texte trop promotionnel',
      adId: 'AD1',
    });
  });

  it('donne un motif par défaut quand Meta n’en fournit pas, et null si la publicité n’est pas refusée', async () => {
    const sans = connecteur(() => ({
      effective_status: 'DISAPPROVED',
      ad_review_feedback: { global: {} },
    }));
    expect((await sans.meta.fetchRejection(TOKEN, REFS))?.reason).toMatch(/sans motif/);
    expect(
      await connecteur(() => ({ effective_status: 'ACTIVE' })).meta.fetchRejection(TOKEN, REFS),
    ).toBeNull();
    expect(await connecteur().meta.fetchRejection(TOKEN, { ...REFS, adId: null })).toBeNull();
  });
});
