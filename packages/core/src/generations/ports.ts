// Dépendances d'une génération : tout ce qui touche la base, le stockage et les fournisseurs est injecté,
// pour que les tests tournent avec FakeMediaProvider et une horloge fausse (TESTING §6).
import * as dbCalls from '@pubeka/db';
import type { ServiceClient } from '@pubeka/db';
import type { MediaProviderClient, ProviderCode } from '@pubeka/media';

/** Retire le premier paramètre (le client) d'une fonction de `@pubeka/db`. */
type Bound<F> = F extends (svc: ServiceClient, ...args: infer A) => infer R
  ? (...args: A) => R
  : never;

/** Les trois identifiants d'une tentative : ce que porte une tâche de fond ou l'adresse d'un webhook. */
export interface AttemptRef {
  attemptId: string;
  jobId: string;
  workspaceId: string;
}

export type JobStatus = dbCalls.JobStatus;

export interface GenerationJob {
  id: string;
  workspaceId: string;
  pageId: string | null;
  capability: string;
  modelId: string;
  level: 'standard' | 'high';
  durationS: number | null;
  count: number;
  creditsReserved: number;
  status: JobStatus;
  queuedAt: Date;
  startedAt: Date | null;
  fallbackOffered: boolean;
  fallbackAccepted: boolean;
  error: string | null;
  /** Position dans la file du fournisseur, lue par la reprise ; la base la remet seule à `null`. */
  queuePosition: number | null;
}

/** Un modèle et SON niveau, avec les colonnes réservées au serveur (coût fournisseur). */
export interface ModelForGeneration {
  id: string;
  providerCode: ProviderCode;
  endpoint: string;
  displayName: string;
  capabilities: readonly string[];
  status: 'testing' | 'active' | 'disabled';
  maxReferences: number;
  level: {
    unit: 'image' | 'second';
    costUsd: number;
    credits: number;
    creditsByDuration: Readonly<Record<string, number>> | null;
    durationsAllowed: readonly number[] | null;
    providerParams: unknown;
    /** Durée habituelle du niveau (secondes), `null` si inconnue. */
    estSeconds: number | null;
  };
}

export interface RoutingInfo {
  fallbackModelId: string | null;
  maxWaitSeconds: number;
  active: boolean;
}

export interface VisualRow {
  id: string;
  kind: 'image' | 'video';
  scenePath: string | null;
  chosen: boolean;
  usedInCampaign: boolean;
  filesExpireAt: string | null;
  filesDeleted: boolean;
  /** Réservé par le ménage à 7 jours (`files_purge_claimed_at`) : vu comme expiré, jamais modifié. */
  purgeClaimed: boolean;
  slot: number | null;
  createdAt: string;
  /** À valider avant usage (`readVisualSpec`, `readLayers`). */
  spec: unknown;
  layers: unknown;
  /** Format → chemin ; peut contenir la clé interne `cutout` (jamais montrée au client : voir `publicFormats`). */
  renderPaths: Record<string, string>;
}

/** Un visuel complet, lu par un cas d'usage de modification (S22). `spec`, `layers` et `renderPaths` sont à valider avant usage. */
export interface VisualRecord {
  id: string;
  workspaceId: string;
  jobId: string | null;
  pageId: string | null;
  slot: number | null;
  kind: 'image' | 'video';
  spec: unknown;
  layers: unknown;
  renderPaths: unknown;
  scenePath: string | null;
  filesDeleted: boolean;
  /** Réservé par le ménage : les modifications répondent `gone`. */
  filesPurgeClaimed: boolean;
  filesExpireAt: string | null;
  chosen: boolean;
  usedInCampaign: boolean;
  createdAt: string;
}

/** Ce que le Designer reçoit en plus de la demande (S22) : langue de la Page, fiche de l'activité, kit de marque. */
export interface DesignContext {
  adLanguage: 'fr' | 'en';
  profile: Record<string, unknown>;
  kit: {
    logoPath: string | null;
    colors: { primary?: string; secondary?: string; accent?: string };
    tone: string | null;
  } | null;
}

/** La base : les fonctions atomiques de la migration 0025 (`@pubeka/db`) et quelques lectures. */
export interface GenerationDb {
  createGeneration: Bound<typeof dbCalls.createGeneration>;
  claimAttempt: Bound<typeof dbCalls.claimAttempt>;
  markAttemptSent: Bound<typeof dbCalls.markAttemptSent>;
  markAttemptAmbiguous: Bound<typeof dbCalls.markAttemptAmbiguous>;
  markAttemptRejected: Bound<typeof dbCalls.markAttemptRejected>;
  markGenerationRunning: Bound<typeof dbCalls.markGenerationRunning>;
  storeAttemptResult: Bound<typeof dbCalls.storeAttemptResult>;
  finishAttempt: Bound<typeof dbCalls.finishAttempt>;
  recordCollectTry: Bound<typeof dbCalls.recordCollectTry>;
  finalizeGeneration: Bound<typeof dbCalls.finalizeGeneration>;
  cancelGeneration: Bound<typeof dbCalls.cancelGeneration>;
  abandonGeneration: Bound<typeof dbCalls.abandonGeneration>;
  acceptFallback: Bound<typeof dbCalls.acceptFallback>;
  offerFallback: Bound<typeof dbCalls.offerFallback>;
  attemptsOfJob: Bound<typeof dbCalls.attemptsOfJob>;
  stuckAttempts: Bound<typeof dbCalls.stuckAttempts>;
  overdueGenerations: Bound<typeof dbCalls.overdueGenerations>;
  waitingGenerations: Bound<typeof dbCalls.waitingGenerations>;
  providerBudgetState: Bound<typeof dbCalls.providerBudgetState>;
  claimExpiredVisuals: Bound<typeof dbCalls.claimExpiredVisuals>;
  workspacesWithJobsBetween: Bound<typeof dbCalls.workspacesWithJobsBetween>;
  confirmVisualsDeleted: Bound<typeof dbCalls.confirmVisualsDeleted>;
  findAttemptById: Bound<typeof dbCalls.findAttemptById>;
  findAttemptByRequest: Bound<typeof dbCalls.findAttemptByRequest>;
  setQueuePosition: Bound<typeof dbCalls.setQueuePosition>;
  /** S22 : design écrit UNE fois (rend le gagnant), coût du détourage sans crédit, mise à jour gardée par la version. */
  storeJobDesign: Bound<typeof dbCalls.storeJobDesign>;
  recordProviderUsage: Bound<typeof dbCalls.recordProviderUsage>;
  /** Détourage : une seule réservation payante par (espace, photo), migration 0028. */
  claimCutout: Bound<typeof dbCalls.claimCutout>;
  markCutoutSent: Bound<typeof dbCalls.markCutoutSent>;
  markCutoutUncertain: Bound<typeof dbCalls.markCutoutUncertain>;
  releaseCutout: Bound<typeof dbCalls.releaseCutout>;
  failCutout: Bound<typeof dbCalls.failCutout>;
  completeCutout: Bound<typeof dbCalls.completeCutout>;
  updateVisualRender: Bound<typeof dbCalls.updateVisualRender>;
  /** Le design gardé (colonne `design`), à valider avant usage. `null` : pas encore écrit, ou génération inconnue. */
  getDesign(jobId: string, workspaceId: string): Promise<unknown>;
  /**
   * Détourages dont une génération EN COURS (`queued` ou `running`) a besoin : chemins déjà écrits dans son design, et `pending`
   * quand une génération en cours a une photo mais pas encore de design (son détourage se décide en ce moment même).
   */
  activeCutoutRefs(workspaceId: string): Promise<{ paths: string[]; pending: boolean }>;
  /** Premier modèle actif de capacité `cutout` (tri `sort_order`), `standard`. `null` : aucun. */
  cutoutModel(): Promise<ModelForGeneration | null>;
  /** Visuel d'un espace, `null` s'il n'existe pas dans CET espace. */
  getVisual(visualId: string, workspaceId: string): Promise<VisualRecord | null>;
  /** Une publicité PUBLIÉE (`ads.visual_id`) montre ce visuel : son image est en ligne chez le fournisseur. */
  visualInPublishedAd(visualId: string, workspaceId: string): Promise<boolean>;
  designContext(
    workspaceId: string,
    pageId: string | null,
    campaignId: string | null,
  ): Promise<DesignContext>;
  /** Photo source de la campagne (celle de l'aperçu et de la publication). `null` : campagne absente de CET espace. */
  campaignPhoto(
    workspaceId: string,
    campaignId: string,
    now: Date,
  ): Promise<{ path: string | null } | null>;
  /** Génération déjà créée avec cette `Idempotency-Key` dans CET espace (un rejeu), `null` sinon. */
  jobIdByKey(workspaceId: string, idempotencyKey: string): Promise<string | null>;
  /** Génération d'un espace, `null` si elle n'existe pas dans CET espace. */
  getJob(jobId: string, workspaceId: string): Promise<GenerationJob | null>;
  getModel(modelId: string, level: 'standard' | 'high'): Promise<ModelForGeneration | null>;
  /** La demande gardée dans la génération (colonne `request`), à valider avant usage. `null` si la génération n'existe pas. */
  getRequest(jobId: string, workspaceId: string): Promise<unknown>;
  routingRule(capability: string): Promise<RoutingInfo | null>;
  visualsOfJob(jobId: string, workspaceId: string): Promise<VisualRow[]>;
  /** Solde total de l'espace (mensuel + bonus + achetés). */
  creditsAvailable(workspaceId: string): Promise<number>;
  /** Crédits rendus pour cette génération (registre). */
  creditsRefunded(jobId: string, workspaceId: string): Promise<number>;
}

export interface GenerationStorage {
  /** Écriture serveur dans le compartiment privé `visuals`. Rejouable : même chemin, même contenu. */
  putVisual(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  removeVisuals(paths: readonly string[]): Promise<void>;
  /** Adresse signée de 15 minutes. */
  signVisual(path: string, ttlSeconds: number, downloadName?: string): Promise<string>;
  /** Adresse signée d'une image de référence de l'espace, lue par le fournisseur. */
  signReference(path: string, ttlSeconds: number): Promise<string>;
  /** Octets d'un fichier de l'espace (compartiment `sources`, photo du produit). `null` : absent. */
  readSource(path: string): Promise<Uint8Array | null>;
  /** Octets d'un fichier généré (compartiment `visuals`). `null` : absent (supprimé après 7 jours). */
  readVisual(path: string): Promise<Uint8Array | null>;
  /** Octets d'un fichier du kit de marque (compartiment `brand`, logo). `null` : absent. */
  readBrand(path: string): Promise<Uint8Array | null>;
  existsVisual(path: string): Promise<boolean>;
  /** Chemins complets des fichiers de `<espace>/<génération>/` (visuels et copies), sans les sous-dossiers. */
  listJobFiles(workspaceId: string, jobId: string): Promise<string[]>;
  /** Fichiers de `<espace>/cutouts/` créés avant `before` (cache du détourage, ménage à 7 jours). Chemins complets. */
  listCutoutCache(workspaceId: string, before: Date): Promise<string[]>;
}

export interface DownloadedFile {
  bytes: Uint8Array;
  contentType: 'image/png' | 'image/jpeg' | 'image/webp' | 'video/mp4';
  ext: 'png' | 'jpg' | 'webp' | 'mp4';
  kind: 'image' | 'video';
}

export type FileFetcher = (
  url: string,
  policy: { provider: ProviderCode; kind: 'image' | 'video' },
) => Promise<{ ok: true; file: DownloadedFile } | { ok: false; reason: string }>;

export interface GenerationDeps {
  db: GenerationDb;
  storage: GenerationStorage;
  clients: Partial<Record<ProviderCode, MediaProviderClient>>;
  fetchFile: FileFetcher;
  /**
   * Interrupteur de sécurité des générations RÉELLES (PUBEKA_MEDIA_GENERATE=enabled) : chaque envoi coûte de l'argent chez le
   * fournisseur. Toujours vrai avec les faux fournisseurs. Relu à chaque appel, jamais figé au démarrage.
   */
  generationEnabled: () => boolean;
  /** Adresse HTTPS du webhook d'une tentative : elle porte l'identifiant de la tentative (`attempt`), rien d'autre. */
  webhookUrl: (provider: ProviderCode, ref: AttemptRef) => string;
}

/** Branche les fonctions de `@pubeka/db` sur un client service. Les lectures de tables sont dans `db-reads.ts`. */
export function bindDbCalls(
  svc: ServiceClient,
): Omit<
  GenerationDb,
  | 'getJob'
  | 'jobIdByKey'
  | 'getModel'
  | 'getRequest'
  | 'routingRule'
  | 'visualsOfJob'
  | 'creditsRefunded'
  | 'creditsAvailable'
  | 'getDesign'
  | 'cutoutModel'
  | 'activeCutoutRefs'
  | 'getVisual'
  | 'visualInPublishedAd'
  | 'designContext'
  | 'campaignPhoto'
> {
  return {
    createGeneration: (...a) => dbCalls.createGeneration(svc, ...a),
    claimAttempt: (...a) => dbCalls.claimAttempt(svc, ...a),
    markAttemptSent: (...a) => dbCalls.markAttemptSent(svc, ...a),
    markAttemptAmbiguous: (...a) => dbCalls.markAttemptAmbiguous(svc, ...a),
    markAttemptRejected: (...a) => dbCalls.markAttemptRejected(svc, ...a),
    markGenerationRunning: (...a) => dbCalls.markGenerationRunning(svc, ...a),
    storeAttemptResult: (...a) => dbCalls.storeAttemptResult(svc, ...a),
    finishAttempt: (...a) => dbCalls.finishAttempt(svc, ...a),
    recordCollectTry: (...a) => dbCalls.recordCollectTry(svc, ...a),
    finalizeGeneration: (...a) => dbCalls.finalizeGeneration(svc, ...a),
    cancelGeneration: (...a) => dbCalls.cancelGeneration(svc, ...a),
    abandonGeneration: (...a) => dbCalls.abandonGeneration(svc, ...a),
    acceptFallback: (...a) => dbCalls.acceptFallback(svc, ...a),
    offerFallback: (...a) => dbCalls.offerFallback(svc, ...a),
    attemptsOfJob: (...a) => dbCalls.attemptsOfJob(svc, ...a),
    stuckAttempts: (...a) => dbCalls.stuckAttempts(svc, ...a),
    overdueGenerations: (...a) => dbCalls.overdueGenerations(svc, ...a),
    waitingGenerations: (...a) => dbCalls.waitingGenerations(svc, ...a),
    providerBudgetState: (...a) => dbCalls.providerBudgetState(svc, ...a),
    claimExpiredVisuals: (...a) => dbCalls.claimExpiredVisuals(svc, ...a),
    workspacesWithJobsBetween: (...a) => dbCalls.workspacesWithJobsBetween(svc, ...a),
    confirmVisualsDeleted: (...a) => dbCalls.confirmVisualsDeleted(svc, ...a),
    findAttemptById: (...a) => dbCalls.findAttemptById(svc, ...a),
    findAttemptByRequest: (...a) => dbCalls.findAttemptByRequest(svc, ...a),
    setQueuePosition: (...a) => dbCalls.setQueuePosition(svc, ...a),
    storeJobDesign: (...a) => dbCalls.storeJobDesign(svc, ...a),
    recordProviderUsage: (...a) => dbCalls.recordProviderUsage(svc, ...a),
    claimCutout: (...a) => dbCalls.claimCutout(svc, ...a),
    markCutoutSent: (...a) => dbCalls.markCutoutSent(svc, ...a),
    markCutoutUncertain: (...a) => dbCalls.markCutoutUncertain(svc, ...a),
    releaseCutout: (...a) => dbCalls.releaseCutout(svc, ...a),
    failCutout: (...a) => dbCalls.failCutout(svc, ...a),
    completeCutout: (...a) => dbCalls.completeCutout(svc, ...a),
    updateVisualRender: (...a) => dbCalls.updateVisualRender(svc, ...a),
  };
}
