import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import { isAmbiguousMetaFailure, MetaGraphError } from '../meta/errors';
import { CONTRACT_SPEC, platformConnectorContract } from '../contract/platform-connector.contract';
import { FAKE_EXPIRED_TOKEN, FakeMetaConnector } from './fake-meta-connector';

const TOKEN = { accessToken: 'fake-token', expiresAt: null };

// La fausse Meta passe la suite de contrat commune (TESTING §6.2).
platformConnectorContract('FakeMetaConnector', () => ({
  connector: new FakeMetaConnector(),
  token: TOKEN,
  expiredToken: FAKE_EXPIRED_TOKEN,
}));

describe('FakeMetaConnector — pannes simulables', () => {
  it('refuse toute création quand le moyen de paiement manque (meta_payment_method_missing)', async () => {
    const fake = new FakeMetaConnector();
    fake.simulatePaymentMethodMissing();
    await expect(fake.createCampaign(TOKEN, CONTRACT_SPEC)).rejects.toMatchObject({
      code: 'meta_payment_method_missing',
    });
    const sansCompte = await fake.healthCheck(TOKEN, null, '1');
    expect(fake.lastHealthTarget).toEqual({ adAccountId: null, pageId: '1' });
    expect(sansCompte.map((i) => i.key)).toEqual(['page', 'instagram', 'whatsapp', 'permissions']);
    const items = await fake.healthCheck(TOKEN, 'act_1', '1');
    expect(fake.lastHealthTarget).toEqual({ adAccountId: 'act_1', pageId: '1' });
    expect(items.find((i) => i.key === 'payment_method')?.status).toBe('missing');
    fake.simulatePaymentMethodMissing(false);
    await expect(fake.createCampaign(TOKEN, CONTRACT_SPEC)).resolves.toBeDefined();
  });

  it('simule une erreur passagère, puis rétablit le service', async () => {
    const fake = new FakeMetaConnector();
    fake.simulateTransientError(2);
    await expect(fake.listPages(TOKEN)).rejects.toMatchObject({ code: 'meta_error', status: 502 });
    await expect(fake.listPages(TOKEN)).rejects.toMatchObject({ code: 'meta_error' });
    await expect(fake.listPages(TOKEN)).resolves.toHaveLength(1);
  });

  it('EC-META-03 : dit les autorisations accordées, toutes par défaut, réglables', async () => {
    const fake = new FakeMetaConnector();
    expect(await fake.listGrantedPermissions(TOKEN)).toContain('pages_show_list');
    fake.simulateGrantedPermissions(['ads_read']);
    expect(await fake.listGrantedPermissions(TOKEN)).toEqual(['ads_read']);
  });

  it('simule un refus avec motif, lisible par fetchRejection, et interdit de réactiver', async () => {
    const fake = new FakeMetaConnector();
    const refs = await fake.createCampaign(TOKEN, CONTRACT_SPEC);
    fake.simulateRejection(refs, 'Texte non conforme');
    expect((await fake.getStatus(TOKEN, refs)).status).toBe('rejected');
    expect(await fake.fetchRejection(TOKEN, refs)).toEqual({
      reason: 'Texte non conforme',
      adId: refs.adId,
    });
    await expect(fake.resume(TOKEN, refs)).rejects.toMatchObject({ code: 'meta_error' });
  });

  it('simule la relecture de Meta avant diffusion, puis son approbation', async () => {
    const fake = new FakeMetaConnector({ activateAs: 'in_review' });
    const refs = await fake.createCampaign(TOKEN, CONTRACT_SPEC);
    await fake.resume(TOKEN, refs);
    expect((await fake.getStatus(TOKEN, refs)).status).toBe('in_review');
    fake.simulateApproval(refs);
    expect((await fake.getStatus(TOKEN, refs)).status).toBe('active');
  });

  it('renvoie les statistiques semées, filtrées par période', async () => {
    const fake = new FakeMetaConnector();
    const refs = await fake.createCampaign(TOKEN, CONTRACT_SPEC);
    const jour = (date: string) => ({
      date,
      spendUsdCents: 250,
      impressions: 1000,
      reach: 800,
      clicks: 40,
      results: 3,
      resultType: 'link_click',
      cpmUsdCents: 250,
      ctr: 4,
      frequency: 1.2,
    });
    fake.seedStats(refs, [jour('2026-11-01'), jour('2026-11-09')]);
    expect(
      await fake.fetchStats(TOKEN, refs, { since: '2026-11-01', until: '2026-11-07' }),
    ).toHaveLength(1);
  });

  it("n'agit plus sur une campagne supprimée, et ignore un identifiant vide", async () => {
    const fake = new FakeMetaConnector();
    const refs = await fake.createCampaign(TOKEN, CONTRACT_SPEC);
    await fake.deleteCampaign(TOKEN, refs);
    await expect(fake.pause(TOKEN, refs)).rejects.toMatchObject({ code: 'meta_error' });
    expect(
      await fake.deleteCampaign(TOKEN, {
        campaignId: '',
        adsetId: null,
        adId: null,
        creativeId: null,
      }),
    ).toBe(false);
  });

  it('enregistre les modifications de la campagne et accepte un code d’autorisation', async () => {
    const fake = new FakeMetaConnector();
    const refs = await fake.createCampaign(TOKEN, CONTRACT_SPEC);
    await fake.updateCampaign(TOKEN, refs, { name: 'Nouveau', endDate: '2026-12-01' });
    expect(fake.campaigns.get(refs.campaignId)?.spec).toMatchObject({
      campaignName: 'Nouveau',
      endDate: '2026-12-01',
    });
    expect((await fake.exchangeCode('abc', 'https://x.test')).accessToken).toBe('fake-token-abc');
    expect(fake.lastRedirectUri).toBe('https://x.test');
    await expect(fake.exchangeCode('', 'https://x.test')).rejects.toMatchObject({
      code: 'meta_error',
    });
  });
});

describe('FakeMetaConnector — recherche de lieux (S16)', () => {
  it('ne trouve que les lieux semés, au bon type et dans le bon pays, sans casse', async () => {
    const fake = new FakeMetaConnector();
    fake.seedLocation({
      key: '111',
      name: 'Douala',
      type: 'city',
      countryCode: 'CM',
      region: 'Littoral',
    });
    fake.seedLocation({
      key: '222',
      name: 'Douala',
      type: 'city',
      countryCode: 'XX',
      region: null,
    });
    const found = await fake.searchLocations(TOKEN, {
      name: ' douala ',
      countryCode: 'CM',
      type: 'city',
    });
    expect(found.map((l) => l.key)).toEqual(['111']);
    expect(await fake.searchLocations(TOKEN, { name: 'Douala', type: 'region' })).toEqual([]);
    expect(
      (await fake.searchLocations(TOKEN, { name: 'Douala', type: 'city' })).map((l) => l.key),
    ).toEqual(['111', '222']);
  });

  it('refuse de modifier le budget sans la monnaie du compte (validation_failed)', async () => {
    const fake = new FakeMetaConnector();
    const refs = await fake.createCampaign(TOKEN, CONTRACT_SPEC);
    await expect(
      fake.updateCampaign(TOKEN, refs, { dailyBudgetUsdCents: 500 }),
    ).rejects.toMatchObject({
      code: 'validation_failed',
    });
  });

  it('refuse de créer pour un compte hors dollar sans taux, comme le vrai connecteur', async () => {
    const fake = new FakeMetaConnector();
    await expect(
      fake.createCampaign(TOKEN, { ...CONTRACT_SPEC, account: { code: 'NGN' } }),
    ).rejects.toMatchObject({ code: 'validation_failed' });
  });
});

describe('FakeMetaConnector — pannes de résultat incertain (EC-META-05)', () => {
  const NAMED = { ...CONTRACT_SPEC, campaignName: 'Promo [pk-aaaaaaaaaaaa-1]' };

  it('création dont la réponse se perd, campagne créée : l’appel échoue (incertain) mais la campagne existe et se retrouve', async () => {
    const fake = new FakeMetaConnector();
    fake.simulateCreateTimeout({ created: true });
    const error = await fake.createCampaign(TOKEN, NAMED).catch((e: unknown) => e);
    expect(isAmbiguousMetaFailure(error)).toBe(true);
    const found = await fake.findCampaignsByReference(TOKEN, NAMED.adAccountId, 'pk-aaaaaaaaaaaa');
    expect(found.campaigns).toHaveLength(1);
    expect(found.campaigns[0]?.adId).not.toBeNull();
    expect(fake.createAttempts).toBe(1);
  });

  it('création dont la réponse se perd, rien de créé : l’appel échoue (incertain) et rien ne se retrouve', async () => {
    const fake = new FakeMetaConnector();
    fake.simulateCreateTimeout({ created: false });
    const error = await fake.createCampaign(TOKEN, NAMED).catch((e: unknown) => e);
    expect(isAmbiguousMetaFailure(error)).toBe(true);
    const found = await fake.findCampaignsByReference(TOKEN, NAMED.adAccountId, 'pk-aaaaaaaaaaaa');
    expect(found).toEqual({ campaigns: [], exhaustive: true });
  });

  it('refus net de création : pas incertain, rien de créé', async () => {
    const fake = new FakeMetaConnector();
    fake.simulateCreateRefusal(
      new AppError('meta_error', {
        meta: { title: 'Refus' },
        cause: new MetaGraphError({ code: 100, message: 'x' }, 400),
      }),
    );
    const error = await fake.createCampaign(TOKEN, NAMED).catch((e: unknown) => e);
    expect(isAmbiguousMetaFailure(error)).toBe(false);
    expect(fake.campaigns.size).toBe(0);
  });

  it('activation dont la réponse se perd : appliquée ou non selon le scénario', async () => {
    const fake = new FakeMetaConnector();
    const refs = await fake.createCampaign(TOKEN, NAMED);
    fake.simulateResumeTimeout({ applied: false });
    expect(isAmbiguousMetaFailure(await fake.resume(TOKEN, refs).catch((e: unknown) => e))).toBe(
      true,
    );
    expect((await fake.getStatus(TOKEN, refs)).status).toBe('paused');
    fake.simulateResumeTimeout({ applied: true });
    await fake.resume(TOKEN, refs).catch(() => undefined);
    expect((await fake.getStatus(TOKEN, refs)).status).toBe('active');
  });

  it('lecture de rapprochement en panne, puis liste coupée', async () => {
    const fake = new FakeMetaConnector();
    await fake.createCampaign(TOKEN, NAMED);
    fake.simulateLookupFailure();
    await expect(
      fake.findCampaignsByReference(TOKEN, NAMED.adAccountId, 'pk-aaaaaaaaaaaa'),
    ).rejects.toMatchObject({ code: 'meta_error' });
    fake.simulateLookupTruncated();
    expect(
      await fake.findCampaignsByReference(TOKEN, NAMED.adAccountId, 'pk-aaaaaaaaaaaa'),
    ).toEqual({ campaigns: [], exhaustive: false });
  });

  it('documentation de Meta : un objet supprimé se lit encore par son identifiant, avec le statut effectif DELETED', async () => {
    const fake = new FakeMetaConnector();
    const token = { accessToken: 'jeton-de-test', expiresAt: null };
    const refs = await fake.createCampaign(token, CONTRACT_SPEC);
    await fake.deleteCampaign(token, refs);
    expect(await fake.getStatus(token, refs)).toEqual({ status: 'stopped', rawStatus: 'DELETED' });
  });
});

describe('FakeMetaConnector : liens des Pages et paiement inconnu (EC-META-07, EC-META-08)', () => {
  it('rend les liens de chaque Page demandée, avec des valeurs simulables page par page', async () => {
    const fake = new FakeMetaConnector();
    fake.simulatePageLinks('2', { whatsapp: { state: 'unknown' }, instagram: { state: 'none' } });
    const links = await fake.readPagesLinks(TOKEN, ['1', '2']);
    expect(links.map((l) => [l.pageId, l.whatsapp.state, l.instagram.state])).toEqual([
      ['1', 'linked', 'linked'],
      ['2', 'unknown', 'none'],
    ]);
    expect(fake.linksReadFor).toEqual(['1', '2']);
  });

  it('le paiement inconnu et le compte personnel se voient dans le bilan', async () => {
    const fake = new FakeMetaConnector();
    fake.simulatePaymentUnknown();
    fake.simulatePersonalAccount();
    const items = await fake.healthCheck(TOKEN, 'act_1', '1');
    expect(items.find((i) => i.key === 'payment_method')?.status).toBe('unknown');
    expect(items.find((i) => i.key === 'business_portfolio')?.detail).toEqual({ personal: true });
  });
});
