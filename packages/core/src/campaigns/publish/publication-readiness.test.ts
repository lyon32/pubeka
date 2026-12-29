// Ce que l'écran « Aperçu » et l'écran « Publier » ont besoin de savoir avant le clic : photo (adresse signée de courte durée), clause
// de responsabilité à accepter ou non, Meta prêt ou non, Page, rayon réellement envoyé à Meta. Lecture seule, tout membre.
import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import { W, PAGE } from '../campaigns.test-helper';
import { getPublicationReadiness } from './publication-readiness';
import { CONN, PHOTO_PATH, publishWorld, rowOf } from './publish.test-helper';

/** Un second compte publicitaire de l'espace, NON choisi. */
const otherAccount = () => ({
  id: 'ad2',
  workspace_id: W,
  is_active: false,
  name: 'Autre compte',
  meta_ad_account_id: 'act_2',
  currency: 'EUR',
  has_payment_method: true,
  meta_connection_id: CONN,
});

describe('getPublicationReadiness', () => {
  it('un espace prêt : photo signée 15 minutes, clause à accepter, Meta prêt, Page active', async () => {
    const w = publishWorld();
    const r = await getPublicationReadiness(w.ctx, w.campaignId);
    expect(r).toEqual({
      liability_required: true,
      visual: {
        status: 'ready',
        url: `https://storage.test/sources/${PHOTO_PATH}?ttl=900`,
        expires_at: '2026-10-12T09:15:00.000Z',
      },
      campaign_photo_url: `https://storage.test/sources/${PHOTO_PATH}?ttl=900`,
      meta: {
        connection: 'ok',
        ad_account: {
          id: 'ad1',
          meta_ad_account_id: 'act_100000000001',
          name: 'Compte de test',
          currency: 'USD',
          currency_supported: true,
        },
        choose_ad_account: false,
        payment_method: 'present',
      },
      page: { id: PAGE, name: 'Ma Boutique', active: true, lost: false, can_advertise: null },
      cities: [],
    });
  });

  it('la clause n’est plus demandée une fois acceptée par l’espace', async () => {
    const w = publishWorld();
    w.db
      .rows('publish_liability_acceptances')
      .push({ workspace_id: W, accepted_by: w.ctx.user.id, accepted_at: 'x' });
    expect((await getPublicationReadiness(w.ctx, w.campaignId)).liability_required).toBe(false);
  });

  it('rayon réellement envoyé à Meta : un rayon sous 17 km est relevé, et l’écran peut le dire', async () => {
    const w = publishWorld({
      draft: {
        geo: {
          cities: [
            { name: 'Douala', radius_km: 10 },
            { name: 'Yaoundé', radius_km: 30 },
          ],
        },
      },
    });
    expect((await getPublicationReadiness(w.ctx, w.campaignId)).cities).toEqual([
      { name: 'Douala', radius_km: 10, effective_radius_km: 17 },
      { name: 'Yaoundé', radius_km: 30, effective_radius_km: 30 },
    ]);
  });

  it('photo absente, expirée ou supprimée du stockage : statut dit, aucune adresse', async () => {
    const none = publishWorld();
    none.db.rows('sources').length = 0;
    expect((await getPublicationReadiness(none.ctx, none.campaignId)).visual).toEqual({
      status: 'missing',
      url: null,
      expires_at: null,
    });

    const expired = publishWorld();
    const source = expired.db.rows('sources')[0];
    if (source !== undefined) source.expires_at = '2026-10-11T00:00:00Z';
    expect((await getPublicationReadiness(expired.ctx, expired.campaignId)).visual).toEqual({
      status: 'expired',
      url: null,
      expires_at: null,
    });

    const gone = publishWorld();
    gone.db.objects.delete(`sources/${PHOTO_PATH}`);
    expect((await getPublicationReadiness(gone.ctx, gone.campaignId)).visual.status).toBe(
      'expired',
    );
  });

  it('état de Meta : aucune connexion, expirée, moyen de paiement manquant ou inconnu', async () => {
    const none = publishWorld({ draft: { ad_account_id: null } });
    none.db.rows('ad_accounts').length = 0;
    expect((await getPublicationReadiness(none.ctx, none.campaignId)).meta).toEqual({
      connection: 'none',
      ad_account: null,
      choose_ad_account: false,
      payment_method: 'unknown',
    });

    const expired = publishWorld();
    const connection = expired.db.rows('meta_connections')[0];
    if (connection !== undefined) connection.status = 'expired';
    expect((await getPublicationReadiness(expired.ctx, expired.campaignId)).meta.connection).toBe(
      'expired',
    );

    const missing = publishWorld();
    const account = missing.db.rows('ad_accounts')[0];
    if (account !== undefined) account.has_payment_method = false;
    expect(
      (await getPublicationReadiness(missing.ctx, missing.campaignId)).meta.payment_method,
    ).toBe('missing');
    if (account !== undefined) account.has_payment_method = null;
    expect(
      (await getPublicationReadiness(missing.ctx, missing.campaignId)).meta.payment_method,
    ).toBe('unknown');
  });

  it('des comptes publicitaires existent mais aucun n’est choisi : l’écran dit de choisir, pas « aucun compte »', async () => {
    const w = publishWorld({ draft: { ad_account_id: null } });
    for (const row of w.db.rows('ad_accounts')) row.is_active = false;
    expect((await getPublicationReadiness(w.ctx, w.campaignId)).meta).toMatchObject({
      ad_account: null,
      choose_ad_account: true,
    });
    w.db.rows('ad_accounts').length = 0;
    expect((await getPublicationReadiness(w.ctx, w.campaignId)).meta.choose_ad_account).toBe(false);
  });

  it('brouillon sans compte, un compte devenu actif depuis : l’écran montre CE compte, pas « Choisis ton compte »', async () => {
    const w = publishWorld({ draft: { ad_account_id: null } });
    w.db.rows('ad_accounts').push(otherAccount());
    expect((await getPublicationReadiness(w.ctx, w.campaignId)).meta).toMatchObject({
      ad_account: { name: 'Compte de test', currency: 'USD' },
      choose_ad_account: false,
      connection: 'ok',
    });
  });

  it('brouillon jamais publié qui portait un compte A, B devenu actif : l’écran montre B (décision du 29/12)', async () => {
    const w = publishWorld({ draft: { ad_account_id: 'ad2' } });
    w.db.rows('ad_accounts').push(otherAccount());
    expect((await getPublicationReadiness(w.ctx, w.campaignId)).meta.ad_account).toMatchObject({
      id: 'ad1',
      name: 'Compte de test',
    });
  });

  it('plusieurs comptes, aucun actif, la ligne porte un ancien compte : « Choisis ton compte », pas l’ancien', async () => {
    const w = publishWorld({ draft: { ad_account_id: 'ad2' } });
    w.db.rows('ad_accounts').push(otherAccount());
    for (const row of w.db.rows('ad_accounts')) row.is_active = false;
    expect((await getPublicationReadiness(w.ctx, w.campaignId)).meta).toMatchObject({
      ad_account: null,
      choose_ad_account: true,
      connection: 'none',
    });
  });

  it('brouillon revenu d’une ou plusieurs tentatives (refus net) et erreur sans identifiant Meta : ils suivent le compte actif', async () => {
    for (const draft of [
      { status: 'draft', publish_attempt: 1 },
      { status: 'draft', publish_attempt: 3 },
      { status: 'error', publish_attempt: 1 },
    ]) {
      const w = publishWorld({ draft: { ad_account_id: 'ad2', ...draft } });
      w.db.rows('ad_accounts').push(otherAccount());
      expect((await getPublicationReadiness(w.ctx, w.campaignId)).meta.ad_account?.id).toBe('ad1');
    }
  });

  it('EC-META-05 : erreur AVEC identifiant Meta (activation incertaine) ou campagne en publication : elle garde son compte', async () => {
    for (const draft of [
      { status: 'error', publish_attempt: 1, meta_campaign_id: '12345678901' },
      { status: 'publishing', publish_attempt: 1, meta_campaign_id: null },
    ]) {
      const w = publishWorld({ draft: { ad_account_id: 'ad2', ...draft } });
      w.db.rows('ad_accounts').push(otherAccount());
      expect((await getPublicationReadiness(w.ctx, w.campaignId)).meta.ad_account?.id).toBe('ad2');
    }
  });

  it('campagne déjà créée chez Meta, sans compte enregistré : elle ne prend JAMAIS le compte actif', async () => {
    for (const status of ['in_review', 'active', 'paused', 'publishing']) {
      const w = publishWorld({
        draft: { ad_account_id: null, status, meta_campaign_id: 'm1' },
      });
      expect((await getPublicationReadiness(w.ctx, w.campaignId)).meta.ad_account).toBeNull();
    }
  });

  it('monnaie du compte : acceptée par Meta (liste officielle), refusée (franc CFA), inconnue', async () => {
    const w = publishWorld();
    const account = w.db.rows('ad_accounts')[0];
    const supported = async () =>
      (await getPublicationReadiness(w.ctx, w.campaignId)).meta.ad_account?.currency_supported;
    expect(await supported()).toBe(true);
    for (const ok of ['KES', 'NGN', 'EGP', 'ZAR', 'DZD']) {
      if (account !== undefined) account.currency = ok;
      expect(await supported()).toBe(true);
    }
    for (const refused of ['XAF', 'XOF', 'GHS', 'MAD']) {
      if (account !== undefined) account.currency = refused;
      expect(await supported()).toBe(false);
    }
    if (account !== undefined) account.currency = null;
    expect(await supported()).toBeNull();
  });

  it('Page hors formule ou absente', async () => {
    const off = publishWorld();
    const page = off.db.rows('pages').find((p) => p.id === PAGE);
    if (page !== undefined) page.active = false;
    expect((await getPublicationReadiness(off.ctx, off.campaignId)).page).toEqual({
      id: PAGE,
      name: 'Ma Boutique',
      active: false,
      lost: false,
      can_advertise: null,
    });
    const none = publishWorld({ draft: { page_id: null } });
    expect((await getPublicationReadiness(none.ctx, none.campaignId)).page).toBeNull();
  });

  it('EC-META-03 : une Page perdue chez Meta est dite perdue (jamais seulement « inactive »)', async () => {
    const w = publishWorld();
    const page = w.db.rows('pages').find((p) => p.id === PAGE);
    if (page !== undefined) {
      page.active = false;
      page.lost_at = '2026-10-12T08:00:00.000Z';
    }
    expect((await getPublicationReadiness(w.ctx, w.campaignId)).page).toEqual({
      id: PAGE,
      name: 'Ma Boutique',
      active: false,
      lost: true,
      can_advertise: null,
    });
  });

  it('lecture seule de l’espace, lecteur, et campagne d’un autre espace : permis / 404', async () => {
    const viewer = publishWorld({ role: 'viewer', access: 'read_only' });
    await expect(getPublicationReadiness(viewer.ctx, viewer.campaignId)).resolves.toBeDefined();
    const other = publishWorld();
    Object.assign(rowOf(other.db, other.campaignId), { workspace_id: 'autre' });
    await expect(getPublicationReadiness(other.ctx, other.campaignId)).rejects.toBeInstanceOf(
      AppError,
    );
  });

  it('une panne de signature de l’adresse ne casse pas l’écran : la photo est dite indisponible', async () => {
    const w = publishWorld();
    w.db.failNext.add('storage:sign');
    expect((await getPublicationReadiness(w.ctx, w.campaignId)).visual).toEqual({
      status: 'expired',
      url: null,
      expires_at: null,
    });
  });
});
