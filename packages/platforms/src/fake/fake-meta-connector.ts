// Fausse implémentation de Meta (TESTING §6.1) : campagnes en mémoire avec leurs statuts, et les pannes que
// Pubeka doit savoir traiter. C'est la même que celle activée par PUBEKA_FAKE_PROVIDERS en développement.
// Elle respecte le contrat commun (`platformConnectorContract`) : mêmes codes d'erreur que le vrai connecteur.
import { AppError } from '@pubeka/contracts';
import { PUBEKA_MIN_DAILY_USD_CENTS, usdCentsToAccountMinor } from '../meta/account-currency';
import { FB_MIN_DAILY_BUDGET_CENTS } from '../meta/currency';
import { MetaValidationError, toAppError } from '../meta/errors';
import { nameHasReference } from '../meta/reference-match';
import type {
  CampaignLookup,
  DeliveryEstimate,
  DailyStats,
  DateRange,
  HealthCheckItem,
  LocationMatch,
  LocationQuery,
  PlatformAdAccount,
  PlatformCampaignRefs,
  PlatformConnector,
  PageLinks,
  PlatformPage,
  PlatformRejection,
  PlatformStatus,
  PlatformToken,
  PlatformUpdateResult,
  PublishPatch,
  PublishSpec,
} from '../types';

/** Jeton que la fausse Meta traite comme expiré. */
export const FAKE_EXPIRED_TOKEN: PlatformToken = {
  accessToken: 'fake-expired-token',
  expiresAt: null,
};

export interface FakeCampaign {
  refs: PlatformCampaignRefs;
  spec: PublishSpec;
  status: PlatformStatus['status'];
  rejection: string | null;
  deleted: boolean;
  statusOverride?: PlatformStatus | undefined;
}

/** Partie d'une modification, pour choisir laquelle échoue. */
export type FakeUpdatePart = 'name' | 'settings' | 'creative';

export interface FakeMetaOptions {
  /** Statut à l'activation : `in_review` simule la relecture de Meta avant diffusion. */
  activateAs?: 'active' | 'in_review';
}

function touches(patch: PublishPatch, part: FakeUpdatePart): boolean {
  if (part === 'name') return patch.name !== undefined;
  if (part === 'creative') return patch.creative !== undefined;
  return (
    patch.dailyBudgetUsdCents !== undefined ||
    patch.endDate !== undefined ||
    patch.targeting !== undefined
  );
}

export class FakeMetaConnector implements PlatformConnector {
  readonly platform = 'meta' as const;
  readonly available = true;
  readonly campaigns = new Map<string, FakeCampaign>();
  /** Dernières valeurs reçues, pour que les tests vérifient ce que `core` a transmis. */
  lastRedirectUri: string | null = null;
  lastHealthTarget: { adAccountId: string | null; pageId: string } | null = null;
  private sequence = 120_000_000_000;
  private transientFailures = 0;
  private createTimeout: { created: boolean } | undefined;
  private resumeTimeout: { applied: boolean } | undefined;
  private createRefusal: AppError | undefined;
  private resumeRefusal: AppError | undefined;
  private pauseRefusal: AppError | undefined;
  private updateRefusal: { error: AppError; on: FakeUpdatePart | undefined } | undefined;
  private updateTimeout: { applied: boolean; confirmed: boolean } | undefined;
  private estimate: DeliveryEstimate | null = null;
  private lookupFailures = 0;
  private lookupTruncated = false;
  private paymentMissing = false;
  private paymentUnknown = false;
  private personalAccount = false;
  private pagesOverride: PlatformPage[] | undefined;
  private readonly pageLinks = new Map<string, Partial<Omit<PageLinks, 'pageId'>>>();
  private linksFailure: AppError | undefined;
  /** Pages dont la lecture des liens a été demandée (pour vérifier « toutes les Pages actives »). */
  readonly linksReadFor: string[] = [];
  private readonly stats = new Map<string, DailyStats[]>();

  constructor(private readonly options: FakeMetaOptions = {}) {}

  // ── Pannes simulables ────────────────────────────────────────────────────────────────────────────────────

  /** Le moyen de paiement du compte publicitaire est absent : toute création est refusée. */
  simulatePaymentMethodMissing(missing = true): void {
    this.paymentMissing = missing;
  }

  /** Meta ne dit pas si le compte a un moyen de paiement (lecture en erreur ou compte désactivé) : `unknown`, ni présent ni absent. */
  simulatePaymentUnknown(unknown = true): void {
    this.paymentUnknown = unknown;
  }

  /** Compte personnel : utilisable, sans portefeuille (`business` absent). */
  simulatePersonalAccount(personal = true): void {
    this.personalAccount = personal;
  }

  /** Remplace la liste des Pages que Meta rend (par défaut : une Page). Une Page peut porter `canAdvertise` (droit de publicité). */
  simulatePages(pages: readonly PlatformPage[]): void {
    this.pagesOverride = [...pages];
  }

  /** Liens d'une Page (par défaut : Instagram et WhatsApp reliés). Une Page sans entrée garde les valeurs par défaut. */
  simulatePageLinks(pageId: string, links: Partial<Omit<PageLinks, 'pageId'>>): void {
    this.pageLinks.set(pageId, links);
  }

  /** La lecture des liens de toutes les Pages échoue par cette erreur (par exemple un jeton révoqué). */
  simulateLinksFailure(error: AppError): void {
    this.linksFailure = error;
  }

  private linksOf(pageId: string): PageLinks {
    const own = this.pageLinks.get(pageId);
    return {
      pageId,
      instagram: own?.instagram ?? { state: 'linked', value: '17841400000000001' },
      whatsapp: own?.whatsapp ?? { state: 'linked', value: '237650198196' },
    };
  }

  /** Les `count` prochains appels échouent par une erreur passagère de Meta (`meta_error`). */
  simulateTransientError(count = 1): void {
    this.transientFailures = count;
  }

  /**
   * Prochaine CRÉATION : la réponse se perd (délai dépassé). `created` dit si Meta a quand même créé la campagne (EC-META-05) :
   * `true` = la campagne existe chez Meta mais Pubeka n'a pas reçu ses identifiants ; `false` = rien n'a été créé.
   */
  simulateCreateTimeout(options: { created: boolean }): void {
    this.createTimeout = options;
  }

  /** Prochaine ACTIVATION (`resume`) : la réponse se perd ; `applied` dit si Meta a quand même activé la campagne. */
  simulateResumeTimeout(options: { applied: boolean }): void {
    this.resumeTimeout = options;
  }

  /** Meta refuse clairement la prochaine création (refus net : rien n'est créé), avec ce code de la liste fermée. */
  simulateCreateRefusal(error: AppError): void {
    this.createRefusal = error;
  }

  /** Meta refuse clairement la prochaine activation. */
  simulateResumeRefusal(error: AppError): void {
    this.resumeRefusal = error;
  }

  /** Modifications REÇUES, dans l'ordre (aboutissent ou non) : prouve qu'on ne renvoie jamais d'office. */
  readonly updates: PublishPatch[] = [];

  /** Meta refuse clairement la prochaine modification (ou la prochaine qui touche la partie `on`). */
  simulateUpdateRefusal(error: AppError, on?: FakeUpdatePart): void {
    this.updateRefusal = { error, on };
  }

  /**
   * Prochaine MODIFICATION : la réponse se perd. Comme le vrai connecteur, la fausse Meta relit ensuite : si la modification est
   * faite ET lisible (`confirmed`), l'appel réussit ; sinon, le résultat reste incertain et l'erreur remonte.
   */
  simulateUpdateTimeout(options: { applied: boolean; confirmed: boolean }): void {
    this.updateTimeout = options;
  }

  /** La lecture de rapprochement échoue (Meta ne répond pas) : la tâche ne peut pas conclure. */
  simulateLookupFailure(times = 1): void {
    this.lookupFailures = times;
  }

  /** La liste de rapprochement est coupée avant la fin : « rien trouvé » ne conclut pas. */
  simulateLookupTruncated(truncated = true): void {
    this.lookupTruncated = truncated;
  }

  /** Nombre de créations REÇUES par la fausse Meta (aboutissent ou non) : prouve qu'on ne recrée jamais d'office. */
  createAttempts = 0;

  /** Estimation que renverra `estimateDelivery` (valeurs d'ESSAI ; `null` = pas d'estimation, comme Meta qui ne répond pas). */
  simulateEstimate(estimate: DeliveryEstimate | null): void {
    this.estimate = estimate;
  }

  /** Dernière demande d'estimation reçue : prouve ce que `core` a transmis à Meta. */
  lastEstimateSpec: PublishSpec | null = null;

  /** Nombre de mises en pause REÇUES (aboutissent ou non). */
  pauseAttempts = 0;

  /** Meta répond à `getStatus` avec ce statut (ex. facturation encore en échec), quel que soit le statut interne. */
  simulateRemoteStatus(refs: PlatformCampaignRefs, status: PlatformStatus | undefined): void {
    const campaign = this.campaigns.get(refs.campaignId);
    if (campaign) campaign.statusOverride = status;
  }

  /** Meta refuse clairement la prochaine mise en pause. */
  simulatePauseRefusal(error: AppError): void {
    this.pauseRefusal = error;
  }

  /** Nombre d'activations REÇUES (aboutissent ou non) : prouve qu'une activation incertaine n'est jamais rejouée. */
  resumeAttempts = 0;

  /** Meta refuse la publicité, avec ce motif. */
  simulateRejection(refs: PlatformCampaignRefs, reason: string): void {
    const campaign = this.campaigns.get(refs.campaignId);
    if (campaign) {
      campaign.status = 'rejected';
      campaign.rejection = reason;
    }
  }

  /** Meta approuve la publicité en relecture. */
  simulateApproval(refs: PlatformCampaignRefs): void {
    const campaign = this.campaigns.get(refs.campaignId);
    if (campaign?.status === 'in_review') campaign.status = 'active';
  }

  /** Statistiques que renverra `fetchStats` pour cette campagne. */
  seedStats(refs: PlatformCampaignRefs, days: DailyStats[]): void {
    this.stats.set(refs.campaignId, days);
  }

  // ── Interface ────────────────────────────────────────────────────────────────────────────────────────────

  private guard(token: PlatformToken): void {
    if (this.transientFailures > 0) {
      this.transientFailures -= 1;
      throw new AppError('meta_error', { cause: new Error('erreur passagère simulée') });
    }
    if (token.accessToken === FAKE_EXPIRED_TOKEN.accessToken) {
      throw new AppError('meta_token_expired');
    }
  }

  private find(refs: PlatformCampaignRefs): FakeCampaign {
    const campaign = this.campaigns.get(refs.campaignId);
    if (!campaign || campaign.deleted) {
      throw new AppError('meta_error', {
        cause: new Error(`campagne inconnue : ${refs.campaignId}`),
      });
    }
    return campaign;
  }

  authorizeUrl(state: string, redirectUri: string): string {
    const params = new URLSearchParams({ state, redirect_uri: redirectUri, response_type: 'code' });
    return `https://fake-meta.test/dialog/oauth?${params.toString()}`;
  }

  exchangeCode(code: string, redirectUri: string): Promise<PlatformToken> {
    this.lastRedirectUri = redirectUri;
    if (!code) return Promise.reject(new AppError('meta_error'));
    return Promise.resolve({ accessToken: `fake-token-${code}`, expiresAt: null });
  }

  listAdAccounts(token: PlatformToken): Promise<PlatformAdAccount[]> {
    return this.respond(token, () => [
      {
        id: 'act_100000000001',
        name: 'Compte de test',
        statusCode: 1,
        statusLabel: 'Actif',
        usable: true,
        currency: 'USD',
        timezone: 'Africa/Douala',
        pixelsCount: 1,
      },
    ]);
  }

  listPages(token: PlatformToken): Promise<PlatformPage[]> {
    return this.respond(
      token,
      () =>
        this.pagesOverride ?? [{ id: '200000000001', name: 'Page de test', category: 'Boutique' }],
    );
  }

  readPagesLinks(token: PlatformToken, pageIds: readonly string[]): Promise<PageLinks[]> {
    return this.respond(token, () => {
      if (this.linksFailure !== undefined) throw this.linksFailure;
      this.linksReadFor.push(...pageIds);
      return pageIds.map((id) => this.linksOf(id));
    });
  }

  private grantedPermissions: readonly string[] = [
    'pages_show_list',
    'ads_management',
    'ads_read',
    'business_management',
    'pages_read_engagement',
  ];
  /** Les autorisations que la fausse Meta dit accordées (par défaut toutes celles de Pubeka). */
  simulateGrantedPermissions(granted: readonly string[]): void {
    this.grantedPermissions = granted;
  }
  listGrantedPermissions(token: PlatformToken): Promise<string[]> {
    return this.respond(token, () => [...this.grantedPermissions]);
  }

  /** Lieux connus de la fausse Meta : `seedLocation` en ajoute ; chaque nom donne la clé `loc-<nom en minuscules>`. */
  private readonly locations: LocationMatch[] = [];
  seedLocation(match: LocationMatch): void {
    this.locations.push(match);
  }

  estimateDelivery(token: PlatformToken, spec: PublishSpec): Promise<DeliveryEstimate | null> {
    return this.respond(token, () => {
      this.lastEstimateSpec = spec;
      return this.estimate;
    });
  }

  searchLocations(token: PlatformToken, query: LocationQuery): Promise<LocationMatch[]> {
    return this.respond(token, () => {
      const wanted = query.name.trim().toLowerCase();
      return this.locations.filter(
        (l) =>
          l.type === query.type &&
          l.name.toLowerCase() === wanted &&
          (query.countryCode === undefined || l.countryCode === query.countryCode),
      );
    });
  }

  healthCheck(
    token: PlatformToken,
    adAccountId: string | null,
    pageId: string,
  ): Promise<HealthCheckItem[]> {
    this.lastHealthTarget = { adAccountId, pageId };
    return this.respond(token, () => {
      const ok = (key: HealthCheckItem['key']): HealthCheckItem => ({ key, status: 'ok' });
      const items: HealthCheckItem[] = [];
      if (adAccountId !== null) {
        items.push(ok('ad_account'), {
          key: 'business_portfolio',
          status: 'ok',
          detail: { personal: this.personalAccount },
        });
        items.push({
          key: 'payment_method',
          status: this.paymentUnknown ? 'unknown' : this.paymentMissing ? 'missing' : 'ok',
        });
      }
      const links = this.linksOf(pageId);
      items.push(
        ok('page'),
        links.instagram.state === 'linked'
          ? { key: 'instagram', status: 'ok', detail: { id: links.instagram.value } }
          : { key: 'instagram', status: links.instagram.state === 'none' ? 'missing' : 'unknown' },
        links.whatsapp.state === 'linked'
          ? links.whatsapp.value === null
            ? ok('whatsapp')
            : { key: 'whatsapp', status: 'ok', detail: { number: links.whatsapp.value } }
          : { key: 'whatsapp', status: links.whatsapp.state === 'none' ? 'missing' : 'unknown' },
      );
      if (adAccountId !== null) items.push(ok('pixel'));
      items.push(ok('permissions'));
      return items;
    });
  }

  createCampaign(token: PlatformToken, spec: PublishSpec): Promise<PlatformCampaignRefs> {
    return this.respond(token, () => {
      if (
        !Number.isInteger(spec.dailyBudgetUsdCents) ||
        spec.dailyBudgetUsdCents < PUBEKA_MIN_DAILY_USD_CENTS
      ) {
        throw new AppError('budget_too_low', { meta: { minUsdCents: PUBEKA_MIN_DAILY_USD_CENTS } });
      }
      // Comme le vrai connecteur : le budget est converti dans la monnaie du compte (refus si taux ou monnaie inutilisables).
      try {
        usdCentsToAccountMinor(spec.dailyBudgetUsdCents, spec.account);
      } catch (error) {
        throw toAppError(error);
      }
      this.createAttempts += 1;
      if (this.paymentMissing) throw new AppError('meta_payment_method_missing');
      if (this.createRefusal !== undefined) {
        const refusal = this.createRefusal;
        this.createRefusal = undefined;
        throw refusal;
      }
      const timeout = this.createTimeout;
      this.createTimeout = undefined;
      this.sequence += 4;
      const refs: PlatformCampaignRefs = {
        campaignId: String(this.sequence),
        adsetId: String(this.sequence + 1),
        adId: String(this.sequence + 2),
        creativeId: String(this.sequence + 3),
        adAccountId: spec.adAccountId.startsWith('act_')
          ? spec.adAccountId
          : `act_${spec.adAccountId}`,
      };
      // Comme chez Meta : tout est créé en pause.
      this.campaigns.set(refs.campaignId, {
        refs,
        spec,
        status: 'paused',
        rejection: null,
        deleted: false,
      });
      if (timeout !== undefined) {
        // La réponse se perd. Si Meta n'a rien créé, on retire la campagne que l'on vient de poser.
        if (!timeout.created) this.campaigns.delete(refs.campaignId);
        throw new AppError('meta_error', {
          cause: new DOMException('délai dépassé', 'TimeoutError'),
        });
      }
      return refs;
    });
  }

  updateCampaign(
    token: PlatformToken,
    refs: PlatformCampaignRefs,
    patch: PublishPatch,
  ): Promise<PlatformUpdateResult> {
    return this.respond(token, () => {
      const campaign = this.find(refs);
      if (patch.dailyBudgetUsdCents !== undefined && patch.account === undefined) {
        // Comme le vrai connecteur : sans monnaie du compte, le budget ne peut pas être exprimé.
        throw toAppError(new MetaValidationError('La monnaie du compte publicitaire est requise.'));
      }
      if (
        patch.dailyBudgetUsdCents !== undefined &&
        patch.dailyBudgetUsdCents < FB_MIN_DAILY_BUDGET_CENTS
      ) {
        throw new AppError('budget_too_low', { meta: { minUsdCents: FB_MIN_DAILY_BUDGET_CENTS } });
      }
      if (patch.targeting?.locations.length === 0) {
        throw toAppError(new MetaValidationError('Au moins une localisation est requise'));
      }
      this.updates.push(patch);
      const refusal = this.updateRefusal;
      if (refusal !== undefined && (refusal.on === undefined || touches(patch, refusal.on))) {
        this.updateRefusal = undefined;
        throw refusal.error;
      }
      const timeout = this.updateTimeout;
      this.updateTimeout = undefined;
      const lost = new AppError('meta_error', {
        cause: new DOMException('délai dépassé', 'TimeoutError'),
      });
      if (timeout?.applied === false) throw lost;
      const creative = patch.creative;
      campaign.spec = {
        ...campaign.spec,
        ...(patch.name === undefined ? {} : { campaignName: patch.name }),
        ...(patch.dailyBudgetUsdCents === undefined
          ? {}
          : { dailyBudgetUsdCents: patch.dailyBudgetUsdCents }),
        ...(patch.endDate === undefined ? {} : { endDate: patch.endDate }),
        ...(patch.targeting === undefined ? {} : { targeting: patch.targeting }),
        ...(creative === undefined
          ? {}
          : {
              creative: creative.keepImage
                ? {
                    ...creative.spec.creative,
                    ...(campaign.spec.creative.mediaType === undefined
                      ? {}
                      : { mediaType: campaign.spec.creative.mediaType }),
                    ...(campaign.spec.creative.mediaUrl === undefined
                      ? {}
                      : { mediaUrl: campaign.spec.creative.mediaUrl }),
                  }
                : creative.spec.creative,
            }),
      };
      let creativeId: string | null = null;
      if (creative !== undefined) {
        this.sequence += 1;
        creativeId = String(this.sequence);
        campaign.refs = { ...campaign.refs, creativeId };
      }
      // Un changement de contenu ou de zone relance l'examen de Meta ; une campagne en pause reste en pause.
      if (
        (creative !== undefined || patch.targeting !== undefined) &&
        campaign.status !== 'paused'
      ) {
        campaign.status = 'in_review';
        campaign.rejection = null;
      }
      if (timeout?.confirmed === false) throw lost;
      return { creativeId };
    });
  }

  pause(token: PlatformToken, refs: PlatformCampaignRefs): Promise<void> {
    return this.respond(token, () => {
      this.pauseAttempts += 1;
      const campaign = this.find(refs);
      if (this.pauseRefusal !== undefined) {
        const refusal = this.pauseRefusal;
        this.pauseRefusal = undefined;
        throw refusal;
      }
      campaign.status = 'paused';
    });
  }

  resume(token: PlatformToken, refs: PlatformCampaignRefs): Promise<void> {
    return this.respond(token, () => {
      this.resumeAttempts += 1;
      const campaign = this.find(refs);
      if (this.resumeRefusal !== undefined) {
        const refusal = this.resumeRefusal;
        this.resumeRefusal = undefined;
        throw refusal;
      }
      const timeout = this.resumeTimeout;
      this.resumeTimeout = undefined;
      if (timeout !== undefined) {
        if (timeout.applied) campaign.status = this.options.activateAs ?? 'active';
        throw new AppError('meta_error', {
          cause: new DOMException('délai dépassé', 'TimeoutError'),
        });
      }
      if (campaign.status === 'rejected') {
        throw new AppError('meta_error', {
          cause: new Error('une publicité refusée ne peut pas être activée'),
        });
      }
      campaign.status = this.options.activateAs ?? 'active';
    });
  }

  deleteCampaign(token: PlatformToken, refs: PlatformCampaignRefs): Promise<boolean> {
    return this.respond(token, () => {
      if (!refs.campaignId) return false;
      this.find(refs).deleted = true;
      return true;
    });
  }

  findCampaignsByReference(
    token: PlatformToken,
    adAccountId: string,
    reference: string,
  ): Promise<CampaignLookup> {
    return this.respond(token, () => {
      if (this.lookupFailures > 0) {
        this.lookupFailures -= 1;
        throw new AppError('meta_error', { cause: new TypeError('fetch failed') });
      }
      const account = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`;
      const matches = [...this.campaigns.values()].filter(
        (c) =>
          !c.deleted &&
          c.refs.adAccountId === account &&
          nameHasReference(c.spec.campaignName, reference),
      );
      return {
        exhaustive: !this.lookupTruncated,
        campaigns: this.lookupTruncated
          ? []
          : matches.map((c) => ({
              campaignId: c.refs.campaignId,
              name: c.spec.campaignName,
              effectiveStatus: c.status.toUpperCase(),
              adsetId: c.refs.adsetId,
              adId: c.refs.adId,
              creativeId: c.refs.creativeId,
            })),
      };
    });
  }

  getStatus(token: PlatformToken, refs: PlatformCampaignRefs): Promise<PlatformStatus> {
    return this.respond(token, () => {
      // Documentation de Meta (« Manage your ad object's status ») : un objet DELETED existe toujours et se lit par son identifiant,
      // avec le statut effectif DELETED (rangé sous « stopped » par le vrai connecteur).
      const removed = this.campaigns.get(refs.campaignId);
      if (removed?.deleted === true) return { status: 'stopped', rawStatus: 'DELETED' };
      const campaign = this.find(refs);
      return (
        campaign.statusOverride ?? {
          status: campaign.status,
          rawStatus: campaign.status.toUpperCase(),
        }
      );
    });
  }

  fetchStats(
    token: PlatformToken,
    refs: PlatformCampaignRefs,
    range: DateRange,
  ): Promise<DailyStats[]> {
    return this.respond(token, () => {
      this.find(refs);
      return (this.stats.get(refs.campaignId) ?? []).filter(
        (d) => d.date >= range.since && d.date <= range.until,
      );
    });
  }

  fetchRejection(
    token: PlatformToken,
    refs: PlatformCampaignRefs,
  ): Promise<PlatformRejection | null> {
    return this.respond(token, () => {
      const campaign = this.find(refs);
      return campaign.status === 'rejected' && campaign.rejection
        ? { reason: campaign.rejection, adId: refs.adId }
        : null;
    });
  }

  /** Exécute `operation` après les contrôles communs ; une erreur devient un rejet de promesse. */
  private respond<T>(token: PlatformToken, operation: () => T): Promise<T> {
    try {
      this.guard(token);
      return Promise.resolve(operation());
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
}
