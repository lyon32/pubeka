// Générations : appels aux fonctions SQL des migrations 0025 (S21) et 0027 (S22). Serveur uniquement (service_role).
// Chaque fonction est atomique côté base : ici on ne fait que typer les entrées et les sorties.
// Erreurs : P0002 → not_found, 42501 → forbidden, 22023 → validation_failed, 23505 → conflict (voir errors.ts).
// Les montants en dollars (`...Usd`) sont des décimaux : un visuel coûte moins d'un centime, les centimes entiers ne suffisent pas.
import { AppError } from '@pubeka/contracts';
import type { ServiceClient } from './client';
import type { Json } from './database.types';
import { unwrap } from './errors';

/** Valeur de la base contrôlée contre la liste attendue : une valeur inconnue est une erreur interne, jamais un cast. */
function oneOf<T extends string>(value: string, allowed: readonly T[]): T {
  const found = allowed.find((candidate) => candidate === value);
  if (found === undefined) {
    throw new AppError('internal_error', {
      cause: new Error(`Valeur inattendue de la base : ${value}`),
    });
  }
  return found;
}

function first<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new AppError('internal_error', { cause: new Error('Réponse vide') });
  return row;
}

function orNull(value: string | null | undefined): string | null {
  return value ?? null;
}

// --- Création ----------------------------------------------------------------------------------------------------------

/** Un envoi au fournisseur : couvre les visuels `slot` à `slot + expectedCount - 1`. Le coût estimé est calculé par la base. */
export interface AttemptDraft {
  slot: number;
  expectedCount: number;
}

function draftsJson(drafts: readonly AttemptDraft[]): Json {
  return drafts.map((d) => ({
    slot: d.slot,
    expected_count: d.expectedCount,
  }));
}

export interface CreateGenerationInput {
  workspaceId: string;
  /** Le membre qui lance ; la base vérifie qu'il est propriétaire ou éditeur de l'espace. */
  createdBy: string;
  /** Clé `Idempotency-Key` : un rejeu rend la génération existante, sans seconde réservation. */
  idempotencyKey: string;
  capability: string;
  modelId: string;
  level: 'standard' | 'high';
  count: number;
  /** Crédits à réserver (calculés par le serveur, jamais par le navigateur) ; au moins un par visuel (`count`). */
  credits: number;
  attempts: readonly AttemptDraft[];
  /** La demande (réponses, références, format) : un objet de 20 000 octets au plus, écrit avec la génération. */
  request: Json;
  pageId?: string;
  durationS?: number;
}

export type CreateGenerationOutcome =
  'created' | 'existing' | 'insufficient' | 'budget' | 'unavailable';
const CREATE_OUTCOMES = ['created', 'existing', 'insufficient', 'budget', 'unavailable'] as const;

/**
 * Budget fournisseur, crédits et tentatives dans une transaction. `created` et `existing` portent `jobId` ;
 * `insufficient` (→ 402), `budget` et `unavailable` (→ 503) ne laissent rien d'écrit. `unavailable` : fournisseur en pause,
 * modèle non actif ou sans la capacité demandée. `durationS` est obligatoire pour un modèle facturé à la seconde.
 */
export async function createGeneration(
  svc: ServiceClient,
  input: CreateGenerationInput,
): Promise<{ outcome: CreateGenerationOutcome; jobId: string | null }> {
  const row = first(
    unwrap(
      await svc.rpc('create_generation', {
        p_workspace: input.workspaceId,
        p_created_by: input.createdBy,
        p_idempotency_key: input.idempotencyKey,
        p_capability: input.capability,
        p_model_id: input.modelId,
        p_level: input.level,
        p_count: input.count,
        p_credits: input.credits,
        p_attempts: draftsJson(input.attempts),
        p_request: input.request,
        ...(input.pageId === undefined ? {} : { p_page: input.pageId }),
        ...(input.durationS === undefined ? {} : { p_duration_s: input.durationS }),
      }),
    ),
  );
  return { outcome: oneOf(row.outcome, CREATE_OUTCOMES), jobId: orNull(row.job_id) };
}

// --- Recherche d'une tentative, position dans la file -------------------------------------------------------------------------

export interface AttemptLookup {
  attemptId: string;
  jobId: string;
  workspaceId: string;
  providerCode: string;
  requestId: string | null;
  state: AttemptState;
  modelId: string;
}

interface RawLookup {
  attempt_id: string;
  job_id: string;
  workspace_id: string;
  provider_code: string;
  request_id: string | null;
  state: string;
  model_id: string;
}

function toLookup(rows: readonly RawLookup[]): AttemptLookup | null {
  const r = rows[0];
  if (r === undefined) return null;
  return {
    attemptId: r.attempt_id,
    jobId: r.job_id,
    workspaceId: r.workspace_id,
    providerCode: r.provider_code,
    requestId: orNull(r.request_id),
    state: oneOf(r.state, ATTEMPT_STATES),
    modelId: r.model_id,
  };
}

/** Retrouve une tentative par son identifiant (adresse de rappel du webhook). `null` si inconnue. */
export async function findAttemptById(
  svc: ServiceClient,
  attemptId: string,
): Promise<AttemptLookup | null> {
  return toLookup(unwrap(await svc.rpc('find_attempt_by_id', { p_attempt: attemptId })));
}

/** Retrouve une tentative par (fournisseur, identifiant de requête). `null` si inconnue. */
export async function findAttemptByRequest(
  svc: ServiceClient,
  providerCode: string,
  requestId: string,
): Promise<AttemptLookup | null> {
  return toLookup(
    unwrap(
      await svc.rpc('find_attempt_by_request', {
        p_provider: providerCode,
        p_request_id: requestId,
      }),
    ),
  );
}

/**
 * Écrit la position dans la file sans changer le statut. `false` si la génération n'est plus en attente.
 * La base la remet à `null` seule au départ, à la fin, à l'annulation et à la bascule : il n'y a rien à effacer.
 */
export async function setQueuePosition(
  svc: ServiceClient,
  jobId: string,
  position: number,
): Promise<boolean> {
  return unwrap(await svc.rpc('set_queue_position', { p_job: jobId, p_position: position }));
}

// --- Cycle d'une tentative -----------------------------------------------------------------------------------------------

/** `true` une seule fois : l'appelant est alors le seul à envoyer. `false` = déjà prise, annulée ou job terminé : ne rien envoyer. */
export async function claimAttempt(svc: ServiceClient, attemptId: string): Promise<boolean> {
  return unwrap(await svc.rpc('claim_attempt', { p_attempt: attemptId }));
}

export type MarkSentResult = 'sent' | 'attached' | 'noop';
/** Rattache l'identifiant du fournisseur. Déjà pris par une autre tentative : `conflict` (TR-MED-10). */
export async function markAttemptSent(
  svc: ServiceClient,
  attemptId: string,
  requestId: string,
): Promise<MarkSentResult> {
  const value = unwrap(
    await svc.rpc('mark_attempt_sent', { p_attempt: attemptId, p_request_id: requestId }),
  );
  return oneOf(value, ['sent', 'attached', 'noop'] as const);
}

/** L'appel a expiré : on ignore si le fournisseur l'a reçu. Jamais renvoyé. `false` si l'état a déjà changé. */
export async function markAttemptAmbiguous(
  svc: ServiceClient,
  attemptId: string,
): Promise<boolean> {
  return unwrap(await svc.rpc('mark_attempt_ambiguous', { p_attempt: attemptId }));
}

/** Refus certain du fournisseur (4xx). */
export async function markAttemptRejected(svc: ServiceClient, attemptId: string): Promise<boolean> {
  return unwrap(await svc.rpc('mark_attempt_rejected', { p_attempt: attemptId }));
}

/** Le fournisseur a commencé : le job passe de `queued` à `running`. `false` si rien à changer ou tentative remplacée. */
export async function markGenerationRunning(
  svc: ServiceClient,
  attemptId: string,
  startedAt?: string,
): Promise<boolean> {
  return unwrap(
    await svc.rpc('mark_generation_running', {
      p_attempt: attemptId,
      ...(startedAt === undefined ? {} : { p_started_at: startedAt }),
    }),
  );
}

export type StoreResultOutcome = 'stored' | 'noop' | 'ignored';
/** Résultat du fournisseur reçu (statut neutre et URL, jamais un message du fournisseur). `ignored` : tentative remplacée ou annulée. */
export async function storeAttemptResult(
  svc: ServiceClient,
  attemptId: string,
  result: Json,
): Promise<StoreResultOutcome> {
  const value = unwrap(
    await svc.rpc('store_attempt_result', { p_attempt: attemptId, p_result: result }),
  );
  return oneOf(value, ['stored', 'noop', 'ignored'] as const);
}

/**
 * Un visuel à livrer. `scenePath` et chaque chemin de `renderPaths` (format → chemin) commencent par `<workspaceId>/` (la base le vérifie).
 * `layers` (tableau) et `renderPaths` (objet) sont facultatifs : absents, la base écrit `[]` et `{}` (S21).
 */
export interface VisualDraft {
  slot: number;
  kind: 'image' | 'video';
  spec: Json;
  scenePath: string;
  filesExpireAt: string | null;
  layers?: Json;
  renderPaths?: Json;
}

export type AttemptOutcome = 'delivered' | 'failed' | 'nsfw';
export type FinishAttemptOutcome = 'done' | 'noop' | 'ignored';
export interface FinishAttemptResult {
  outcome: FinishAttemptOutcome;
  /** Tentatives encore ouvertes : 0 = l'appelant peut finaliser. */
  remaining: number;
  /** Visuels livrés en tout pour cette génération. */
  delivered: number;
}

/**
 * Livraison atomique : visuels + tentative terminée + coût compté une seule fois. `ignored` : tentative remplacée ou
 * annulée, aucun visuel mais le coût est enregistré (absorbé). Rejouable : `noop`.
 */
export async function finishAttempt(
  svc: ServiceClient,
  attemptId: string,
  outcome: AttemptOutcome,
  costUsd: number,
  visuals: readonly VisualDraft[] = [],
): Promise<FinishAttemptResult> {
  const row = first(
    unwrap(
      await svc.rpc('finish_attempt', {
        p_attempt: attemptId,
        p_outcome: outcome,
        p_cost_usd: costUsd,
        p_visuals: visuals.map((v) => ({
          slot: v.slot,
          kind: v.kind,
          spec: v.spec,
          scene_path: v.scenePath,
          files_expire_at: v.filesExpireAt,
          ...(v.layers === undefined ? {} : { layers: v.layers }),
          ...(v.renderPaths === undefined ? {} : { render_paths: v.renderPaths }),
        })),
      }),
    ),
  );
  return {
    outcome: oneOf(row.outcome, ['done', 'noop', 'ignored'] as const),
    remaining: row.remaining,
    delivered: row.delivered,
  };
}

/** Compte un essai de collecte (EC-CRED-07) ; retourne le total. */
export async function recordCollectTry(svc: ServiceClient, attemptId: string): Promise<number> {
  return unwrap(await svc.rpc('record_collect_try', { p_attempt: attemptId }));
}

// --- Fin, annulation, abandon, bascule -------------------------------------------------------------------------------------

export type JobStatus =
  'queued' | 'running' | 'completed' | 'partial' | 'failed' | 'nsfw' | 'canceled';
const JOB_STATUSES = [
  'queued',
  'running',
  'completed',
  'partial',
  'failed',
  'nsfw',
  'canceled',
] as const;

export interface FinalizeResult {
  /** `finalized`, `pending` (une tentative n'est pas terminée) ou `noop` (déjà terminée). */
  outcome: 'finalized' | 'pending' | 'noop';
  jobStatus: JobStatus;
  creditsReleased: number;
}

/** Règle finale : la base compte elle-même les visuels livrés. `error` : code neutre (jamais un texte du fournisseur). */
export async function finalizeGeneration(
  svc: ServiceClient,
  jobId: string,
  error?: string,
): Promise<FinalizeResult> {
  const row = first(
    unwrap(
      await svc.rpc('finalize_generation', {
        p_job: jobId,
        ...(error === undefined ? {} : { p_error: error }),
      }),
    ),
  );
  return {
    outcome: oneOf(row.outcome, ['finalized', 'pending', 'noop'] as const),
    jobStatus: oneOf(row.job_status, JOB_STATUSES),
    creditsReleased: row.credits_released,
  };
}

export interface CancelResult {
  /** `canceled`, `conflict` (le fournisseur a commencé : HTTP 409) ou `noop` (déjà annulée). */
  outcome: 'canceled' | 'conflict' | 'noop';
  creditsReleased: number;
}

/** Annule job + tentatives + crédits dans une transaction. Génération d'un autre espace : `not_found`. */
export async function cancelGeneration(
  svc: ServiceClient,
  jobId: string,
  workspaceId: string,
): Promise<CancelResult> {
  const row = first(
    unwrap(await svc.rpc('cancel_generation', { p_job: jobId, p_workspace: workspaceId })),
  );
  return {
    outcome: oneOf(row.outcome, ['canceled', 'conflict', 'noop'] as const),
    creditsReleased: row.credits_released,
  };
}

export interface AbandonResult {
  /** `collecting` : un résultat est reçu, la collecte finit d'abord (rien n'a changé). */
  outcome: 'abandoned' | 'collecting' | 'noop';
  jobStatus: JobStatus;
  creditsReleased: number;
}

/** Aucun résultat dans le délai : tentatives annulées, règle finale appliquée. Un résultat tardif sera ignoré. */
export async function abandonGeneration(
  svc: ServiceClient,
  jobId: string,
  workspaceId: string,
  error?: string,
): Promise<AbandonResult> {
  const row = first(
    unwrap(
      await svc.rpc('abandon_generation', {
        p_job: jobId,
        p_workspace: workspaceId,
        ...(error === undefined ? {} : { p_error: error }),
      }),
    ),
  );
  return {
    outcome: oneOf(row.outcome, ['abandoned', 'collecting', 'noop'] as const),
    jobStatus: oneOf(row.job_status, JOB_STATUSES),
    creditsReleased: row.credits_released,
  };
}

export type AcceptFallbackOutcome =
  | 'accepted'
  | 'already_accepted'
  | 'too_late'
  | 'not_offered'
  | 'insufficient'
  | 'budget'
  | 'unavailable';

export interface AcceptFallbackInput {
  jobId: string;
  workspaceId: string;
  modelId: string;
  /** Prix de la bascule, en crédits, calculé par le serveur. */
  credits: number;
  attempts: readonly AttemptDraft[];
}

/**
 * Bascule vers le modèle de secours : une libération + une réservation, ou rien (`insufficient` → 402, `budget`/`unavailable`
 * → 503, `too_late` et `not_offered` → 409). La bascule doit avoir été proposée (`offerFallback`). `ledgerKey` : nouvelle clé du registre quand `accepted` ou `already_accepted`.
 */
export async function acceptFallback(
  svc: ServiceClient,
  input: AcceptFallbackInput,
): Promise<{ outcome: AcceptFallbackOutcome; ledgerKey: string | null }> {
  const row = first(
    unwrap(
      await svc.rpc('accept_fallback', {
        p_job: input.jobId,
        p_workspace: input.workspaceId,
        p_model_id: input.modelId,
        p_credits: input.credits,
        p_attempts: draftsJson(input.attempts),
      }),
    ),
  );
  return {
    outcome: oneOf(row.outcome, [
      'accepted',
      'already_accepted',
      'too_late',
      'not_offered',
      'insufficient',
      'budget',
      'unavailable',
    ] as const),
    ledgerKey: orNull(row.ledger_key),
  };
}

/** Propose la bascule au client. `true` si elle vient d'être posée. */
export async function offerFallback(svc: ServiceClient, jobId: string): Promise<boolean> {
  return unwrap(await svc.rpc('offer_fallback', { p_job: jobId }));
}

// --- Lectures : reprise, abandon, budget, ménage ------------------------------------------------------------------------------

export type AttemptState =
  | 'prepared'
  | 'sending'
  | 'sent'
  | 'result_received'
  | 'done'
  | 'ambiguous'
  | 'rejected'
  | 'canceled'
  | 'superseded';
const ATTEMPT_STATES = [
  'prepared',
  'sending',
  'sent',
  'result_received',
  'done',
  'ambiguous',
  'rejected',
  'canceled',
  'superseded',
] as const;

export interface AttemptRow {
  id: string;
  generationJobId: string;
  workspaceId: string;
  providerCode: string;
  requestId: string | null;
  modelId: string;
  slot: number;
  expectedCount: number;
  role: 'origin' | 'fallback';
  state: AttemptState;
  outcome: AttemptOutcome | null;
  estCostUsd: number;
  costUsd: number | null;
  result: Json | null;
  collectAttempts: number;
  createdAt: string;
  sendingAt: string | null;
  sentAt: string | null;
  resultAt: string | null;
  finishedAt: string | null;
}

interface RawAttempt {
  id: string;
  generation_job_id: string;
  workspace_id: string;
  provider_code: string;
  request_id: string | null;
  model_id: string;
  slot: number;
  expected_count: number;
  role: string;
  state: string;
  outcome: string | null;
  est_cost_usd: number;
  cost_usd: number | null;
  result: Json | null;
  collect_attempts: number;
  created_at: string;
  sending_at: string | null;
  sent_at: string | null;
  result_at: string | null;
  finished_at: string | null;
}

function toAttempt(r: RawAttempt): AttemptRow {
  return {
    id: r.id,
    generationJobId: r.generation_job_id,
    workspaceId: r.workspace_id,
    providerCode: r.provider_code,
    requestId: orNull(r.request_id),
    modelId: r.model_id,
    slot: r.slot,
    expectedCount: r.expected_count,
    role: oneOf(r.role, ['origin', 'fallback'] as const),
    state: oneOf(r.state, ATTEMPT_STATES),
    outcome: r.outcome === null ? null : oneOf(r.outcome, ['delivered', 'failed', 'nsfw'] as const),
    estCostUsd: r.est_cost_usd,
    costUsd: r.cost_usd,
    result: r.result,
    collectAttempts: r.collect_attempts,
    createdAt: r.created_at,
    sendingAt: orNull(r.sending_at),
    sentAt: orNull(r.sent_at),
    resultAt: orNull(r.result_at),
    finishedAt: orNull(r.finished_at),
  };
}

/** Les tentatives d'une génération de cet espace, par créneau. Autre espace : liste vide. */
export async function attemptsOfJob(
  svc: ServiceClient,
  jobId: string,
  workspaceId: string,
): Promise<AttemptRow[]> {
  const rows = unwrap(await svc.rpc('attempts_of_job', { p_job: jobId, p_workspace: workspaceId }));
  return rows.map(toAttempt);
}

export interface StuckThresholds {
  preparedS?: number;
  sendingS?: number;
  sentS?: number;
  resultS?: number;
  limit?: number;
}

/**
 * Tentatives à reprendre (jamais d'envoi ici) : `prepared` > 120 s, `sending` > 120 s, `sent` > 300 s,
 * `result_received` > 60 s par défaut. `now` vient de `ctx.now()`.
 */
export async function stuckAttempts(
  svc: ServiceClient,
  now: string,
  thresholds: StuckThresholds = {},
): Promise<AttemptRow[]> {
  const rows = unwrap(
    await svc.rpc('stuck_attempts', {
      p_now: now,
      ...(thresholds.preparedS === undefined ? {} : { p_prepared_s: thresholds.preparedS }),
      ...(thresholds.sendingS === undefined ? {} : { p_sending_s: thresholds.sendingS }),
      ...(thresholds.sentS === undefined ? {} : { p_sent_s: thresholds.sentS }),
      ...(thresholds.resultS === undefined ? {} : { p_result_s: thresholds.resultS }),
      ...(thresholds.limit === undefined ? {} : { p_limit: thresholds.limit }),
    }),
  );
  return rows.map(toAttempt);
}

export interface GenerationRef {
  jobId: string;
  workspaceId: string;
  modelId: string;
  capability: string;
  queuedAt: string;
}

/** Générations sans résultat après le délai d'abandon (vidéo = durée présente). */
export async function overdueGenerations(
  svc: ServiceClient,
  now: string,
  imageMinutes: number,
  videoMinutes: number,
  limit?: number,
): Promise<GenerationRef[]> {
  const rows = unwrap(
    await svc.rpc('overdue_generations', {
      p_now: now,
      p_image_minutes: imageMinutes,
      p_video_minutes: videoMinutes,
      ...(limit === undefined ? {} : { p_limit: limit }),
    }),
  );
  return rows.map((r) => ({
    jobId: r.job_id,
    workspaceId: r.workspace_id,
    modelId: r.model_id,
    capability: r.capability,
    queuedAt: r.queued_at,
  }));
}

/** Générations en attente au-delà de `max_wait_seconds` de leur règle de routage : la bascule doit être proposée. */
export async function waitingGenerations(
  svc: ServiceClient,
  now: string,
  limit?: number,
): Promise<GenerationRef[]> {
  const rows = unwrap(
    await svc.rpc('waiting_generations', {
      p_now: now,
      ...(limit === undefined ? {} : { p_limit: limit }),
    }),
  );
  return rows.map((r) => ({
    jobId: r.job_id,
    workspaceId: r.workspace_id,
    modelId: r.model_id,
    capability: r.capability,
    queuedAt: r.queued_at,
  }));
}

export interface ProviderBudgetState {
  providerCode: string;
  status: 'active' | 'paused';
  monthlyBudgetUsd: number;
  spentUsd: number;
  /** Estimations des tentatives non terminées (le budget tient `spent` + `committed`). */
  committedUsd: number;
  /** `null` = jamais renseigné (S31) : à traiter comme « pas bas ». */
  balanceUsd: number | null;
  balanceCheckedAt: string | null;
  /** Estimation des tentatives envoyées puis annulées sans résultat : coût possible NON confirmé (rapprochement S31). */
  unconfirmedUsd: number;
}

/** Budget du mois, engagements et solde de chaque fournisseur. */
export async function providerBudgetState(
  svc: ServiceClient,
  now?: string,
): Promise<ProviderBudgetState[]> {
  const rows = unwrap(
    await svc.rpc('provider_budget_state', now === undefined ? {} : { p_now: now }),
  );
  return rows.map((r) => ({
    providerCode: r.provider_code,
    status: oneOf(r.status, ['active', 'paused'] as const),
    monthlyBudgetUsd: r.monthly_budget_usd,
    spentUsd: r.spent_usd,
    committedUsd: r.committed_usd,
    balanceUsd: r.balance_usd,
    balanceCheckedAt: orNull(r.balance_checked_at),
    unconfirmedUsd: r.unconfirmed_usd,
  }));
}

export interface ExpiredVisual {
  visualId: string;
  workspaceId: string;
  scenePath: string | null;
  renderPaths: Json;
}

/**
 * Ménage à 7 jours (TR-DON-02), en deux temps. 1) Réserve les visuels expirés et les rend : le code efface leurs fichiers
 * (un fichier absent est un succès). 2) `confirmVisualsDeleted` pose la marque définitive. Sans confirmation, la réservation
 * expire (`leaseS`, 3600 s par défaut) et le visuel est repris. Jamais un visuel utilisé dans une campagne.
 */
export async function claimExpiredVisuals(
  svc: ServiceClient,
  now: string,
  limit?: number,
  leaseS?: number,
): Promise<ExpiredVisual[]> {
  const rows = unwrap(
    await svc.rpc('claim_expired_visuals', {
      p_now: now,
      ...(limit === undefined ? {} : { p_limit: limit }),
      ...(leaseS === undefined ? {} : { p_lease_s: leaseS }),
    }),
  );
  return rows.map((r) => ({
    visualId: r.visual_id,
    workspaceId: r.workspace_id,
    scenePath: orNull(r.scene_path),
    renderPaths: r.render_paths,
  }));
}

/** Suppression des fichiers confirmée : marque définitive. Retourne le nombre de visuels marqués (réservés et non utilisés seulement). */
export async function confirmVisualsDeleted(
  svc: ServiceClient,
  visualIds: readonly string[],
  now?: string,
): Promise<number> {
  return unwrap(
    await svc.rpc('confirm_visuals_deleted', {
      p_ids: [...visualIds],
      ...(now === undefined ? {} : { p_now: now }),
    }),
  );
}

// --- S22 : design, coût du détourage, rendu d'un visuel modifié (migration 0027) ---------------------------------------------

/**
 * Écrit le design d'une génération UNE seule fois et rend le design gagnant (le sien, ou celui d'un appel concurrent ou précédent).
 * Erreurs : `not_found` (autre espace ou inconnue), `conflict` (génération terminée sans design),
 * `validation_failed` (pas un objet, plus de 20 000 octets).
 */
export async function storeJobDesign(
  svc: ServiceClient,
  jobId: string,
  workspaceId: string,
  design: Json,
): Promise<Json> {
  return unwrap(
    await svc.rpc('store_job_design', { p_job: jobId, p_workspace: workspaceId, p_design: design }),
  );
}

/**
 * Compte le coût d'un appel fournisseur hors génération (détourage) : dépense, requête et échec du mois. Aucun crédit, aucune ligne de
 * registre, aucune tentative. Erreurs : `validation_failed` (coût négatif ou absent), `not_found` (fournisseur inconnu).
 */
export async function recordProviderUsage(
  svc: ServiceClient,
  provider: string,
  costUsd: number,
  failed: boolean,
): Promise<void> {
  unwrap(
    await svc.rpc('record_provider_usage', {
      p_provider: provider,
      p_cost_usd: costUsd,
      p_failed: failed,
    }),
  );
}

export interface VisualRenderUpdate {
  spec: Json;
  layers: Json;
  /** Format → chemin de stockage de l'espace (la base le vérifie). */
  renderPaths: Json;
}

/**
 * Met à jour un visuel modifié en une instruction, gardée par la version du spec. `true` : écrit, et la base pose `spec.rev = expectedRev + 1`.
 * `false` : version périmée ou absente (visuel v0), autre espace, visuel inconnu, fichiers supprimés ou en cours de ménage : rien n'est écrit.
 * Formes invalides ou chemin hors de l'espace : `validation_failed`. Visuel montré par une publicité ou en cours de publication, et rendu existant
 * réécrit : `conflict` (`meta.reason = visual_published`), décidé par la base sous le verrou du visuel (migration 0031).
 */
export async function updateVisualRender(
  svc: ServiceClient,
  visualId: string,
  workspaceId: string,
  expectedRev: number,
  update: VisualRenderUpdate,
): Promise<boolean> {
  const res = await svc.rpc('update_visual_render', {
    p_visual: visualId,
    p_workspace: workspaceId,
    p_expected_rev: expectedRev,
    p_spec: update.spec,
    p_layers: update.layers,
    p_render_paths: update.renderPaths,
  });
  // 55006 (migration 0031) : le visuel est montré par une publicité ou en cours de publication, un rendu existant ne se réécrit plus.
  if (res.error?.code === '55006') {
    throw new AppError('conflict', { meta: { reason: 'visual_published' }, cause: res.error });
  }
  return unwrap(res) === 1;
}

/**
 * Espaces ayant une génération créée entre `from` (inclus) et `to` (exclu), au plus `limit` ESPACES : ceux dont le cache de détourage
 * peut contenir une photo sans visuel livré (génération échouée après le détourage). Lecture seule, sans fonction SQL propre.
 * Lecture par pages triées par espace, en avançant par `workspace_id > dernier` : un espace très actif ne cache jamais les suivants.
 */
export async function workspacesWithJobsBetween(
  svc: ServiceClient,
  from: string,
  to: string,
  limit: number,
  pageSize = 200,
): Promise<string[]> {
  const found: string[] = [];
  let last: string | null = null;
  while (found.length < limit) {
    let query = svc
      .from('generation_jobs')
      .select('workspace_id')
      .gte('queued_at', from)
      .lt('queued_at', to)
      .order('workspace_id', { ascending: true })
      .limit(pageSize);
    if (last !== null) query = query.gt('workspace_id', last);
    const rows = unwrap(await query);
    for (const r of rows) if (!found.includes(r.workspace_id)) found.push(r.workspace_id);
    const tail = rows.at(-1)?.workspace_id;
    if (rows.length < pageSize || tail === undefined) break;
    last = tail;
  }
  return found.slice(0, limit);
}

// --- Détourage : une seule réservation payante par (espace, photo), migration 0028 ----------------------------------------

export type CutoutClaim =
  | { outcome: 'won' }
  | {
      outcome: 'lost';
      state: 'reserved' | 'sent' | 'uncertain' | 'failed';
      /** La réservation appartient à la MÊME génération (rejeu) : jamais de renvoi. */
      own: boolean;
      /** Seulement pour `sent` : la requête déjà envoyée, à relire sans repayer. */
      request: { provider: string; requestId: string; endpoint: string } | null;
    };

function readCutoutClaim(value: Json): CutoutClaim {
  const bad = () =>
    new AppError('internal_error', { cause: new Error('Réservation de détourage illisible') });
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw bad();
  if (value.outcome === 'won') return { outcome: 'won' };
  const { state, own, provider, request_id: requestId, endpoint } = value;
  if (value.outcome !== 'lost' || typeof state !== 'string' || typeof own !== 'boolean') {
    throw bad();
  }
  const known = oneOf(state, ['reserved', 'sent', 'uncertain', 'failed'] as const);
  if (known !== 'sent') return { outcome: 'lost', state: known, own, request: null };
  if (
    typeof provider !== 'string' ||
    typeof requestId !== 'string' ||
    typeof endpoint !== 'string'
  ) {
    throw bad();
  }
  return { outcome: 'lost', state: known, own, request: { provider, requestId, endpoint } };
}

/**
 * Prend la réservation du détourage de cette photo AVANT l'envoi payant. `won` : la génération peut envoyer. `lost` : un autre
 * (ou un envoi précédent) détient la réservation, voir l'état. Erreurs : `not_found` (génération d'un autre espace),
 * `validation_failed` (empreinte invalide).
 */
export async function claimCutout(
  svc: ServiceClient,
  workspaceId: string,
  photoSha: string,
  jobId: string,
  now: string,
): Promise<CutoutClaim> {
  return readCutoutClaim(
    unwrap(
      await svc.rpc('claim_cutout', {
        p_workspace: workspaceId,
        p_sha: photoSha,
        p_job: jobId,
        p_now: now,
      }),
    ),
  );
}

/** Envoi accepté : l'identifiant de requête est gardé, tous les autres relisent cette requête sans repayer. */
export async function markCutoutSent(
  svc: ServiceClient,
  workspaceId: string,
  photoSha: string,
  jobId: string,
  request: { provider: string; requestId: string; endpoint: string },
  now: string,
): Promise<boolean> {
  return unwrap(
    await svc.rpc('mark_cutout_sent', {
      p_workspace: workspaceId,
      p_sha: photoSha,
      p_job: jobId,
      p_provider: request.provider,
      p_request_id: request.requestId,
      p_endpoint: request.endpoint,
      p_now: now,
    }),
  );
}

/** Envoi au résultat incertain : plus jamais renvoyé automatiquement (EC-META-05). */
export async function markCutoutUncertain(
  svc: ServiceClient,
  workspaceId: string,
  photoSha: string,
  jobId: string,
  now: string,
): Promise<boolean> {
  return unwrap(
    await svc.rpc('mark_cutout_uncertain', {
      p_workspace: workspaceId,
      p_sha: photoSha,
      p_job: jobId,
      p_now: now,
    }),
  );
}

/** Refus certain (rien n'est parti) : la réservation est libérée. */
export async function releaseCutout(
  svc: ServiceClient,
  workspaceId: string,
  photoSha: string,
  jobId: string,
): Promise<boolean> {
  return unwrap(
    await svc.rpc('release_cutout', { p_workspace: workspaceId, p_sha: photoSha, p_job: jobId }),
  );
}

/** Échec certain après l'envoi : les générations qui attendaient échouent, une génération créée plus tard peut réessayer. */
export async function failCutout(
  svc: ServiceClient,
  workspaceId: string,
  photoSha: string,
  now: string,
): Promise<boolean> {
  return unwrap(
    await svc.rpc('fail_cutout', { p_workspace: workspaceId, p_sha: photoSha, p_now: now }),
  );
}

/** Détourage copié dans le cache : la réservation est supprimée. */
export async function completeCutout(
  svc: ServiceClient,
  workspaceId: string,
  photoSha: string,
): Promise<boolean> {
  return unwrap(await svc.rpc('complete_cutout', { p_workspace: workspaceId, p_sha: photoSha }));
}
