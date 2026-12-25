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
