// Contrat commun des clients de fournisseurs de médias (S21, TESTING §6.2).
// Aucun message du fournisseur ne traverse cette interface : seulement des états neutres.

export interface SubmitArgs {
  /** Chemin du modèle chez le fournisseur (colonne `provider_params`, jamais montré au client). */
  endpoint: string;
  /** Paramètres du modèle, tels que `provider_params` les décrit. */
  input: Readonly<Record<string, unknown>>;
  /**
   * Adresse HTTPS du webhook ; elle porte déjà l'identifiant de tentative (`?attempt=<uuid>`). Absente : le résultat se lit par
   * le statut (détourage, S22) ; Higgsfield, lui, l'exige.
   */
  webhookUrl?: string;
  /** Identifiant de tentative : sert de clé d'idempotence chez Higgsfield. */
  attemptId: string;
  /** Rang du visuel dans la génération. Aucun vrai fournisseur ne le reçoit : seul le faux de développement s'en sert (S23). */
  slot?: number;
}

export type AmbiguousReason = 'timeout' | 'network' | 'server_error' | 'unreadable';

/**
 * Issue d'un envoi. `ambiguous` : le fournisseur a peut-être reçu l'envoi. Personne ne le
 * renvoie automatiquement (CLAUDE.md §3, EC-META-05, TR-MED-10).
 */
export type SubmitOutcome =
  /** `queuePosition` : places devant nous à l'envoi (0 = prochaine), si le fournisseur la donne et qu'elle est lisible. */
  | { kind: 'accepted'; requestId: string; queuePosition?: number }
  | { kind: 'rejected'; httpStatus: number }
  | { kind: 'ambiguous'; reason: AmbiguousReason };

export interface MediaFile {
  url: string;
  contentType: string | null;
}

/** Résultat terminal, commun aux deux fournisseurs. `nsfw` n'est pas une erreur (EC-CRED-04). */
export type MediaResult =
  { kind: 'succeeded'; files: readonly MediaFile[] } | { kind: 'failed' } | { kind: 'nsfw' };

/** Référence d'une requête chez le fournisseur : fal construit ses URL depuis `endpoint`. */
export interface RequestRef {
  requestId: string;
  endpoint: string;
}

export type ProviderStatus =
  | { state: 'queued'; position: number | null }
  | { state: 'running' }
  | { state: 'finished'; result: MediaResult }
  | { state: 'canceled' }
  | { state: 'unknown' };

/** `lookup_failed` : lecture impossible (réseau, 5xx, illisible) ; l'appelant réessaie plus tard. */
export type StatusOutcome = { kind: 'status'; status: ProviderStatus } | { kind: 'lookup_failed' };

/** `already_started` couvre aussi « déjà terminée » ; `unknown` : inconnue ou autre compte. */
export type CancelOutcome =
  { kind: 'canceled' } | { kind: 'already_started' } | { kind: 'unknown' } | { kind: 'failed' };

export interface MediaProviderClient {
  submit(args: SubmitArgs): Promise<SubmitOutcome>;
  getStatus(ref: RequestRef): Promise<StatusOutcome>;
  cancel(ref: RequestRef): Promise<CancelOutcome>;
}

/** Résultat d'un webhook lu : l'identifiant du fournisseur et l'issue neutre. */
export interface WebhookResult {
  requestId: string;
  result: MediaResult;
}

export type WebhookVerification =
  | { ok: true }
  | {
      ok: false;
      reason: 'missing_header' | 'secret_missing' | 'timestamp' | 'signature' | 'unknown_key';
    };

/**
 * Levée par un client AVANT tout appel réseau (endpoint ou configuration invalide) : rien n'est parti,
 * l'envoi est donc un refus certain. Toute autre exception pendant un envoi reste un doute (ambigu).
 */
export class ProviderConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderConfigError';
  }
}
