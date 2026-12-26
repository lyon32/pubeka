// Modifier une publicité déjà lancée (S18b) : FAUSSE Meta en mémoire, jamais le vrai service. Valeurs D'ESSAI.
import { AppError } from '@pubeka/contracts';
import { MetaGraphError } from '@pubeka/platforms';
import { beforeEach, describe, expect, it } from 'vitest';
import type { MemberCtx } from '../../context';
import { PAGE } from '../campaigns.test-helper';
import { SOURCE } from '../publish/publish.test-helper';
import { listCampaignAds } from '../sync/campaign-lists';
import { rowOf, syncWorld, TOKEN, W, type SyncWorld } from '../sync/sync.test-helper';
import { modifyPublishedCampaign, type ModifyCampaignInput } from './modify-campaign';

const PHOTO_2 = '00000000-0000-4000-8000-0000000000f2';
let s: SyncWorld;

beforeEach(async () => {
  s = await syncWorld({ activateAs: 'active' });
  rowOf(s.w.db, s.id).status = 'active';
});

const row = () => rowOf(s.w.db, s.id);
const remote = () => s.fake.campaigns.get(s.refs.campaignId);
const deps = (over = {}) => ({
  connector: s.fake,
  loadToken: () => Promise.resolve(TOKEN),
  metaPublishEnabled: () => true,
  ...over,
});
const YES = { confirm_spend: true, confirm_review: true };
const modify = (
  input: Partial<ModifyCampaignInput>,
  ctx: MemberCtx = s.w.ctx,
  over: Record<string, unknown> = {},
) => modifyPublishedCampaign(ctx, s.id, { version: Number(row().version), ...input }, deps(over));

async function failure(promise: Promise<unknown>): Promise<AppError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (error instanceof AppError) return error;
  throw new Error(`une AppError était attendue : ${String(error)}`);
}

function addPhoto(over: Record<string, unknown> = {}): void {
  s.w.db.rows('sources').push({
    id: PHOTO_2,
    workspace_id: W,
    type: 'image',
    file_path: `${W}/22222222-2222-4222-8222-222222222222.jpg`,
    status: 'ok',
    expires_at: null,
    created_at: '2026-10-12T10:00:00.000Z',
    ...over,
  });
  s.w.db.put('sources', `${W}/22222222-2222-4222-8222-222222222222.jpg`, new Uint8Array([4, 5, 6]));
  const analysis = s.w.db.rows('analyses')[0];
  if (analysis !== undefined) analysis.source_ids = [SOURCE, PHOTO_2];
}

describe('ce qui change sans nouvel examen', () => {
  it('nom, budget et date de fin : la campagne reste active, Meta garde la référence dans le nom', async () => {
    const view = await modify({
      name: 'Promo de Noël',
      daily_budget_usd_cents: 900,
      end_date: '2026-10-25',
      confirm_spend: true,
    });
    expect(view).toMatchObject({
      status: 'active',
      name: 'Promo de Noël',
      daily_budget_usd_cents: 900,
      end_date: '2026-10-25',
    });
    expect(remote()?.spec).toMatchObject({ dailyBudgetUsdCents: 900, endDate: '2026-10-25' });
    expect(remote()?.spec.campaignName).toBe(`Promo de Noël [${String(row().publish_ref)}]`);
    expect(s.fake.updates).toHaveLength(2);
    expect(row().modifying_since).toBeNull();
  });

  it('une valeur identique n’est pas envoyée ; rien à changer → 400', async () => {
    const error = await failure(
      modify({ name: String(row().name), daily_budget_usd_cents: 500, end_date: '2026-10-20' }),
    );
    expect(error.code).toBe('validation_failed');
    expect(s.fake.updates).toHaveLength(0);
  });
});

describe('ce qui relance l’examen de Meta', () => {
  it('textes : même publicité, image gardée, campagne en vérification, historique écrit', async () => {
    const photo = remote()?.spec.creative.mediaUrl;
    const view = await modify({ copy: { headline: 'Baskets neuves' }, confirm_review: true });
    expect(view.status).toBe('in_review');
    expect(view.copy).toMatchObject({
      headline: 'Baskets neuves',
      primary_text: 'Des baskets neuves à Douala.',
      cta: 'SEND_WHATSAPP_MESSAGE',
    });
    expect(remote()?.spec.creative).toMatchObject({ headline: 'Baskets neuves', mediaUrl: photo });
    expect(s.fake.updates[0]?.creative?.keepImage).toBe(true);
    expect(s.fake.createAttempts).toBe(1);
    expect(s.w.db.rows('ads')[0]).toMatchObject({
      meta_ad_id: s.refs.adId,
      meta_creative_id: remote()?.refs.creativeId,
    });
    expect(s.w.db.rows('campaign_status_events').at(-1)).toMatchObject({
      status: 'in_review',
      payload: { event: 'modify', reason: 'copy' },
    });
  });

  it('textes : possible même quand la photo d’origine a expiré chez Pubeka', async () => {
    const source = s.w.db.rows('sources')[0];
    if (source !== undefined) source.expires_at = '2026-01-01T00:00:00.000Z';
    s.w.db.objects.clear();
    await expect(modify({ copy: { headline: 'X' }, ...YES })).resolves.toMatchObject({
      status: 'in_review',
    });
  });

  it('image : une autre photo de l’analyse, gardée pour l’écran', async () => {
    addPhoto();
    await modify({ visual_source_id: PHOTO_2, confirm_review: true });
    expect(row().visual_source_id).toBe(PHOTO_2);
    expect(s.fake.updates[0]?.creative).toMatchObject({ keepImage: false });
    const { photos } = await listCampaignAds(s.w.ctx, s.id);
    expect(photos.map((p) => [p.source_id, p.current])).toEqual([
      [SOURCE, false],
      [PHOTO_2, true],
    ]);
  });

  it('image inconnue de cette campagne → 400 ; photo expirée → 410', async () => {
    s.w.db.rows('sources').push({ id: PHOTO_2, workspace_id: W, type: 'image', status: 'ok' });
    expect((await failure(modify({ visual_source_id: PHOTO_2, ...YES }))).code).toBe(
      'validation_failed',
    );
    s.w.db.rows('sources').pop();
    addPhoto({ expires_at: '2026-01-01T00:00:00.000Z' });
    expect((await failure(modify({ visual_source_id: PHOTO_2, ...YES }))).code).toBe('gone');
    expect(s.fake.updates).toHaveLength(0);
  });

  it('zone : un seul appel, campagne en vérification', async () => {
    const view = await modify({ geo: { countries: ['CI', 'SN'] }, confirm_review: true });
    expect(view).toMatchObject({ status: 'in_review', geo: { countries: ['CI', 'SN'] } });
    expect(remote()?.spec.targeting.locations.map((l) => l.key)).toEqual(['CI', 'SN']);
  });

  it('en pause : elle reste en pause', async () => {
    row().status = 'paused';
    const campaign = remote();
    if (campaign !== undefined) campaign.status = 'paused';
    const view = await modify({ copy: { headline: 'X' }, ...YES });
    expect(view.status).toBe('paused');
  });

  it('refusée : le texte corrigé à la main repart en examen et ferme le refus ; un simple nom ne change pas l’état', async () => {
    row().status = 'rejected';
    s.w.db.rows('rejections').push({
      id: 'r1',
      workspace_id: W,
      campaign_id: s.id,
      fixed_and_republished: false,
    });
    expect((await modify({ name: 'Autre nom' })).status).toBe('rejected');
    expect(s.w.db.rows('rejections')[0]?.fixed_and_republished).toBe(false);
    expect((await modify({ copy: { headline: 'X' }, ...YES })).status).toBe('in_review');
    expect(s.w.db.rows('rejections')[0]?.fixed_and_republished).toBe(true);
  });
});

describe('confirmations exigées par le serveur', () => {
  it.each([
    ['budget relevé', { daily_budget_usd_cents: 600 }, ['confirm_spend']],
    ['fin repoussée', { end_date: '2026-10-21' }, ['confirm_spend']],
    ['textes', { copy: { headline: 'X' } }, ['confirm_review']],
    [
      'budget et zone',
      { daily_budget_usd_cents: 600, geo: { countries: ['SN'] } },
      ['confirm_spend', 'confirm_review'],
    ],
  ])('%s sans confirmation → 400, rien n’est envoyé', async (_nom, input, fields) => {
    const error = await failure(modify(input));
    expect(error.opts.errors?.map((e) => e.field)).toEqual(fields);
    expect(s.fake.updates).toHaveLength(0);
  });

  it('budget baissé ou fin avancée : aucune confirmation', async () => {
    await expect(
      modify({ daily_budget_usd_cents: 300, end_date: '2026-10-18' }),
    ).resolves.toMatchObject({ daily_budget_usd_cents: 300 });
  });
});

describe('refus avant tout envoi', () => {
  it('budget sous 1 $, date passée, texte trop long', async () => {
    expect((await failure(modify({ daily_budget_usd_cents: 50, ...YES }))).code).toBe(
      'budget_too_low',
    );
    expect((await failure(modify({ end_date: '2026-10-01', ...YES }))).code).toBe(
      'validation_failed',
    );
    expect((await failure(modify({ copy: { headline: 'x'.repeat(41) }, ...YES }))).code).toBe(
      'validation_failed',
    );
    expect(s.fake.updates).toHaveLength(0);
  });

  it('ville inconnue de Meta : rien n’est envoyé, pas même le nom', async () => {
    const error = await failure(
      modify({ name: 'N', geo: { cities: [{ name: 'Nulle-Part', radius_km: 20 }] }, ...YES }),
    );
    expect(error.code).toBe('validation_failed');
    expect(s.fake.updates).toHaveLength(0);
    expect(row().modifying_since ?? null).toBeNull();
  });

  it('interrupteur de publication éteint → 503', async () => {
    const error = await failure(
      modify({ name: 'N' }, s.w.ctx, { metaPublishEnabled: () => false }),
    );
    expect(error.code).toBe('provider_unavailable');
  });

  it('lecteur → 403 ; espace en lecture seule → 403 ; autre espace → 404', async () => {
    const ws = s.w.ctx.workspace;
    const as = (over: Partial<MemberCtx['workspace']>): MemberCtx => ({
      ...s.w.ctx,
      workspace: { ...ws, ...over },
    });
    expect((await failure(modify({ name: 'N' }, as({ role: 'viewer' })))).code).toBe(
      'role_insufficient',
    );
    expect((await failure(modify({ name: 'N' }, as({ access: 'read_only' })))).code).toBe(
      'workspace_read_only',
    );
    expect(
      (await failure(modify({ name: 'N' }, as({ id: '99999999-9999-4999-8999-999999999999' }))))
        .code,
    ).toBe('not_found');
  });

  it('EC-CAMP-09 : Page hors de la formule → 402', async () => {
    const page = s.w.db.rows('pages').find((p) => p.id === PAGE);
    if (page !== undefined) page.active = false;
    expect((await failure(modify({ name: 'N' }))).code).toBe('page_limit_reached');
  });

  it.each(['draft', 'publishing', 'ended', 'stopped', 'error'])(
    'campagne « %s » → 409 not_modifiable',
    async (status) => {
      row().status = status;
      expect((await failure(modify({ name: 'N' }))).opts.meta).toMatchObject({
        reason: 'not_modifiable',
      });
    },
  );

  it('test A/B : textes → 409 multiple_ads ; budget permis', async () => {
    s.w.db.rows('ads').push({ ...s.w.db.rows('ads')[0], id: 'zz', meta_ad_id: '999' });
    expect((await failure(modify({ copy: { headline: 'X' }, ...YES }))).opts.meta).toMatchObject({
      reason: 'multiple_ads',
    });
    await expect(modify({ daily_budget_usd_cents: 400 })).resolves.toBeTruthy();
  });
});

describe('deux envois à la fois et réponses perdues', () => {
  it('EC-CAMP-01 : double clic → une seule modification part, l’autre reçoit 409', async () => {
    const version = Number(row().version);
    const results = await Promise.allSettled([
      modify({ version, daily_budget_usd_cents: 900, ...YES }),
      modify({ version, daily_budget_usd_cents: 900, ...YES }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(s.fake.updates).toHaveLength(1);
  });

  it('EC-TEAM-08 : version périmée → 409 avec la version actuelle', async () => {
    const error = await failure(modify({ version: 1, name: 'N' }));
    expect(error.opts.meta).toMatchObject({
      reason: 'stale_version',
      current_version: row().version,
    });
  });

  it('une modification en cours bloque ; abandonnée depuis plus de 5 minutes, elle ne bloque plus', async () => {
    const now = s.w.ctx.now().getTime();
    row().modifying_since = new Date(now - 60_000).toISOString();
    expect((await failure(modify({ name: 'N' }))).opts.meta).toMatchObject({
      reason: 'modification_in_progress',
    });
    row().modifying_since = new Date(now - 6 * 60_000).toISOString();
    await expect(modify({ name: 'N' })).resolves.toMatchObject({ name: 'N' });
  });

  it('EC-META-05 : réponse perdue mais confirmée par la lecture → enregistrée, un seul envoi', async () => {
    s.fake.simulateUpdateTimeout({ applied: true, confirmed: true });
    await expect(modify({ daily_budget_usd_cents: 900, ...YES })).resolves.toMatchObject({
      daily_budget_usd_cents: 900,
    });
    expect(s.fake.updates).toHaveLength(1);
  });

  it('EC-META-05 : résultat incertain → erreur, valeur affichée inchangée, aucun renvoi', async () => {
    s.fake.simulateUpdateTimeout({ applied: true, confirmed: false });
    const error = await failure(modify({ daily_budget_usd_cents: 900, ...YES }));
    expect(error.code).toBe('meta_error');
    expect(error.opts.meta).toMatchObject({ applied: [], uncertain: true });
    expect(row()).toMatchObject({ daily_budget_usd_cents: 500, modifying_since: null });
    expect(s.fake.updates).toHaveLength(1);
  });

  it('échec en cours de route : ce que Meta a accepté est enregistré et montré, le reste non', async () => {
    s.fake.simulateUpdateRefusal(
      new AppError('meta_error', {
        meta: { title: 'Refusé' },
        cause: new MetaGraphError({ code: 100, message: 'refus net' }, 400),
      }),
      'creative',
    );
    const error = await failure(
      modify({ name: 'N', geo: { countries: ['SN'] }, copy: { headline: 'X' }, ...YES }),
    );
    expect(error.opts.meta).toMatchObject({
      title: 'Refusé',
      applied: ['name', 'geo'],
      uncertain: false,
    });
    expect(row()).toMatchObject({
      name: 'N',
      status: 'in_review',
      geo: { countries: ['SN'] },
      modifying_since: null,
    });
    expect((row().copy as { headline: string }).headline).toBe('Baskets à prix doux');
  });
});

describe('S23 : remplacer un visuel IA par une photo d’une campagne publiée', () => {
  const VISUAL_AI = '00000000-0000-4000-8000-0000000000e1';
  let metaCallsAtReplace: number[];

  beforeEach(() => {
    metaCallsAtReplace = [];
    addPhoto();
    Object.assign(row(), { visual_id: VISUAL_AI, visual_source_id: null });
    s.w.db.rpcHandlers.set('replace_visual_with_photo', (args) => {
      metaCallsAtReplace.push(s.fake.updates.length);
      Object.assign(row(), { visual_id: null, visual_source_id: args.p_source });
      return [{ outcome: 'done', released_visual_ids: [VISUAL_AI], version: 9 }];
    });
  });

  it('Meta accepte d’abord ; la base est mise à jour après, en une transaction (replace_visual_with_photo)', async () => {
    await modify({ visual_source_id: PHOTO_2, confirm_review: true });
    expect(s.fake.updates[0]?.creative).toMatchObject({ keepImage: false });
    expect(metaCallsAtReplace).toEqual([1]);
    expect(s.w.db.rpcCalls[0]).toMatchObject({
      name: 'replace_visual_with_photo',
      args: { p_workspace: W, p_campaign: s.id, p_source: PHOTO_2 },
    });
    expect(row()).toMatchObject({ visual_id: null, visual_source_id: PHOTO_2 });
  });

  it('un échec en base après l’accord de Meta : une seconde tentative en base seulement, Meta n’est jamais rappelé', async () => {
    s.w.db.failNext.add('rpc:replace_visual_with_photo');
    const view = await modify({ visual_source_id: PHOTO_2, confirm_review: true });
    expect(view.status).toBe('in_review');
    expect(s.fake.updates).toHaveLength(1);
    expect(s.w.db.rpcCalls).toHaveLength(2);
    expect(row()).toMatchObject({
      visual_id: null,
      visual_source_id: PHOTO_2,
      modifying_since: null,
    });
  });

  it('deux échecs en base : signal clair dans la réponse (meta.applied, db_pending), Meta rappelé jamais, réservation levée', async () => {
    s.w.db.rpcHandlers.set('replace_visual_with_photo', () => []);
    const error = await failure(modify({ visual_source_id: PHOTO_2, confirm_review: true }));
    expect(error.opts.meta).toMatchObject({
      reason: 'visual_not_recorded',
      applied: ['visual'],
      uncertain: false,
    });
    expect(s.fake.updates).toHaveLength(1);
    expect(s.w.db.rpcCalls).toHaveLength(2);
    expect(row()).toMatchObject({ visual_id: VISUAL_AI, modifying_since: null });
  });

  it('source_not_found ou campaign_not_found après l’accord de Meta : pas de nouvelle tentative inutile, même signal', async () => {
    s.w.db.rpcHandlers.set('replace_visual_with_photo', () => [
      { outcome: 'source_not_found', released_visual_ids: [], version: null },
    ]);
    const error = await failure(modify({ visual_source_id: PHOTO_2, confirm_review: true }));
    expect(error.opts.meta).toMatchObject({ reason: 'visual_not_recorded', applied: ['visual'] });
    expect(s.fake.updates).toHaveLength(1);
    expect(s.w.db.rpcCalls).toHaveLength(1);
  });

  it('un rejeu répare : la base rattrape la photo déjà acceptée par Meta', async () => {
    const working = s.w.db.rpcHandlers.get('replace_visual_with_photo');
    if (working === undefined) throw new Error('fonction simulée absente');
    s.w.db.rpcHandlers.set('replace_visual_with_photo', () => []);
    await failure(modify({ visual_source_id: PHOTO_2, confirm_review: true }));
    expect(row()).toMatchObject({ visual_id: VISUAL_AI });
    s.w.db.rpcHandlers.set('replace_visual_with_photo', working);
    await modify({ visual_source_id: PHOTO_2, confirm_review: true });
    expect(row()).toMatchObject({ visual_id: null, visual_source_id: PHOTO_2 });
  });

  it('sans visuel IA : l’écriture directe de la photo reste celle de S18b, aucun appel à la fonction', async () => {
    Object.assign(row(), { visual_id: null });
    await modify({ visual_source_id: PHOTO_2, confirm_review: true });
    expect(s.w.db.rpcCalls).toHaveLength(0);
    expect(row().visual_source_id).toBe(PHOTO_2);
  });
});
