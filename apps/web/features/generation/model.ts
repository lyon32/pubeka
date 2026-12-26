// Règles d'affichage du panneau « Créer un visuel » : coût, solde, secours moins cher, clé d'idempotence.
// Le serveur reste seul juge du coût réel (la base le calcule) ; ici on n'affiche que ce que le catalogue annonce.
export type Level = 'standard' | 'high';

export interface ModelLite {
  id: string;
  levels: readonly { level: Level; credits: number }[];
}

/** Coût total annoncé, ou null si le modèle n'a pas ce niveau (rien n'est deviné). */
export function totalCredits(model: ModelLite, level: Level, count: number): number | null {
  const found = model.levels.find((l) => l.level === level);
  return found === undefined ? null : found.credits * count;
}

export const creditsAfter = (balance: number, total: number): number =>
  Math.max(0, balance - total);
export const creditsMissing = (balance: number, total: number): number =>
  Math.max(0, total - balance);

/** Le modèle le moins cher qui coûte moins que l'actuel ET tient dans le solde ; null s'il n'en existe aucun. */
export function cheaperAffordable<M extends ModelLite>(
  models: readonly M[],
  level: Level,
  count: number,
  currentTotal: number,
  balance: number,
): M | null {
  let best: { model: M; total: number } | null = null;
  for (const m of models) {
    const total = totalCredits(m, level, count);
    if (total === null || total >= currentTotal || total > balance) continue;
    if (best === null || total < best.total) best = { model: m, total };
  }
  return best === null ? null : best.model;
}

export interface KeyKeeper {
  keyFor: (payload: unknown) => string;
  /** À appeler quand l'action est terminée : la prochaine demande, même identique, est une nouvelle action. */
  release: () => void;
}

/** Une clé par action voulue : le même corps renvoyé garde sa clé (reprise sûre), un autre corps en reçoit une neuve. */
export function makeKeyKeeper(newKey: () => string = () => crypto.randomUUID()): KeyKeeper {
  let current: { body: string; key: string } | null = null;
  return {
    keyFor(payload) {
      const body = JSON.stringify(payload);
      if (current?.body !== body) current = { body, key: newKey() };
      return current.key;
    },
    release() {
      current = null;
    },
  };
}

const FINAL_STATUSES = ['completed', 'partial', 'failed', 'nsfw', 'canceled'];
export const URL_REFRESH_MS = 12 * 60_000;

/** Délai avant la prochaine lecture : 2 s, 5 s après une minute ; en état final, seulement le renouvellement des adresses (15 min). */
export function pollDelay(status: string | undefined, elapsedMs: number): number {
  if (status !== undefined && FINAL_STATUSES.includes(status)) return URL_REFRESH_MS;
  return elapsedMs > 60_000 ? 5_000 : 2_000;
}

interface SlotLite {
  state: 'waiting' | 'running' | 'ready' | 'failed' | 'refused' | 'expired';
}
export const readyCount = (slots: readonly SlotLite[]): number =>
  slots.filter((s) => s.state === 'ready').length;
/** Visuels ready, failed, refused ou expired : ceux dont l'attente est finie. */
export const settledCount = (slots: readonly SlotLite[]): number =>
  slots.filter((s) => s.state !== 'waiting' && s.state !== 'running').length;
/** Crédits rendus : la valeur du serveur, jamais une estimation. */
export const refundedLabelCredits = (refunded: number | undefined): number => refunded ?? 0;

/** Jours avant la suppression des fichiers (arrondi au dessus) ; null si le visuel n'a pas d'échéance. */
export function daysLeft(expiresAt: string | null, now: Date): number | null {
  if (expiresAt === null) return null;
  const ms = new Date(expiresAt).getTime() - now.getTime();
  return Math.max(0, Math.ceil(ms / 86_400_000));
}

export interface TextEdit {
  role: string;
  op: 'set_text';
  value: string;
}

/** Modifications à envoyer : seulement les champs dont le texte a changé et n'est pas vide. */
export function textEdits(
  layers: readonly { role: string; text?: string | undefined }[],
  values: Readonly<Record<string, string>>,
): TextEdit[] {
  return layers.flatMap((l) => {
    const next = values[l.role]?.trim();
    if (l.text === undefined || next === undefined || next === '' || next === l.text) return [];
    return [{ role: l.role, op: 'set_text' as const, value: next }];
  });
}

/** L'inverse exact d'une modification de texte : remet l'ancien texte (Annuler, 0 crédit, décision 3). */
export function undoEdits(
  before: readonly { role: string; text?: string | undefined }[],
  applied: readonly TextEdit[],
): TextEdit[] {
  return applied.flatMap((e) => {
    const old = before.find((l) => l.role === e.role)?.text;
    return old === undefined ? [] : [{ role: e.role, op: 'set_text' as const, value: old }];
  });
}

/** Un visuel d'avant les calques (spec 0) ou supprimé ne se modifie jamais. */
export const isEditable = (v: { spec_version: 0 | 1; status: 'ready' | 'expired' }): boolean =>
  v.spec_version === 1 && v.status === 'ready';
