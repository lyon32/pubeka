// Aides communes aux cas d'usage de génération.
import { AppError } from '@pubeka/contracts';
import type { AttemptRow, Json } from '@pubeka/db';
import type { MediaResult } from '@pubeka/media';
import { z } from 'zod';
import { generationRequestSchema, type GenerationRequest } from './generation-schemas';
import type { AttemptRef, GenerationDb } from './ports';

/** La tentative d'un travail : introuvable ou d'un autre espace = `not_found`. */
export async function loadAttempt(db: GenerationDb, ref: AttemptRef): Promise<AttemptRow> {
  const attempts = await db.attemptsOfJob(ref.jobId, ref.workspaceId);
  const found = attempts.find((a) => a.id === ref.attemptId);
  if (found === undefined) throw new AppError('not_found');
  return found;
}

/** La demande gardée dans la génération, validée de nouveau (donnée lue en base). `null` : absente ou illisible. */
export async function loadRequest(
  db: GenerationDb,
  ref: AttemptRef,
): Promise<GenerationRequest | null> {
  const parsed = generationRequestSchema.safeParse(await db.getRequest(ref.jobId, ref.workspaceId));
  return parsed.success ? parsed.data : null;
}

const resultSchema = z.union([
  z.object({
    kind: z.literal('succeeded'),
    files: z.array(
      z.object({ url: z.url({ protocol: /^https$/ }), contentType: z.string().nullable() }),
    ),
  }),
  z.object({ kind: z.literal('failed') }),
  z.object({ kind: z.literal('nsfw') }),
]);

/** Ce que la base garde d'un résultat : un statut neutre et des adresses, jamais un texte du fournisseur (EC-CRED-04). */
export function resultToJson(result: MediaResult): Json {
  if (result.kind === 'succeeded') {
    return {
      kind: 'succeeded',
      files: result.files.map((f) => ({ url: f.url, contentType: f.contentType })),
    };
  }
  return { kind: result.kind };
}

export function resultFromJson(value: unknown): MediaResult | null {
  const parsed = resultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Crédits d'une génération : la grille du niveau × le nombre de visuels, jamais un montant reçu du client. */
export function creditsFor(
  level: {
    unit: 'image' | 'second';
    credits: number;
    creditsByDuration: Readonly<Record<string, number>> | null;
  },
  count: number,
  durationS: number | null,
): number | null {
  if (level.unit === 'image') return level.credits * count;
  if (durationS === null) return null;
  const perVisual = level.creditsByDuration?.[String(durationS)];
  return perVisual === undefined ? null : perVisual * count;
}

/** Découpe `count` visuels en envois de `perRequest` images au plus : slots 0, k, 2k… (EC-CRED-03). */
export function planAttempts(
  count: number,
  perRequest: number,
): { slot: number; expectedCount: number }[] {
  const out: { slot: number; expectedCount: number }[] = [];
  for (let slot = 0; slot < count; slot += perRequest) {
    out.push({ slot, expectedCount: Math.min(perRequest, count - slot) });
  }
  return out;
}

/**
 * `meta` d'un refus faute de crédits (API_SPEC §3) : le manque réel, jamais moins de 1. Le solde est relu APRÈS le refus : il a pu
 * changer entre-temps (achat), d'où le plancher à 1. `reclaimable` : crédits rendus par la même transaction (bascule).
 */
export function creditsMeta(
  needed: number,
  balance: number,
  reclaimable = 0,
): { credits_needed: number; credits_available: number; credits_missing: number } {
  const available = Math.max(0, balance + reclaimable);
  return {
    credits_needed: needed,
    credits_available: available,
    credits_missing: Math.max(1, needed - available),
  };
}
