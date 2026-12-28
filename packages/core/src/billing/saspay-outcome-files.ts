// Source d'issues du faux SasPay par fichiers (parcours P4, `PUBEKA_FAKE_SASPAY_DIR`) : `<dossier>/<checkoutId>.json`, contenu
// `{ "outcome": "success" | "failed" | "pending" | "expired", "transactionId"?: "tx_…" }`. Hors du paquet billing : lui n'ouvre aucun fichier.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FakeOutcomeCommand } from '@pubeka/billing';
import { z } from 'zod';

const ID = /^[A-Za-z0-9_-]{1,64}$/;

const FileSchema = z.strictObject({
  outcome: z.enum(['success', 'failed', 'pending', 'expired']),
  transactionId: z.string().regex(ID).optional(),
});

export function fileOutcomeSource(
  dir: string,
): (checkoutId: string) => FakeOutcomeCommand | undefined {
  return (checkoutId) => {
    if (!ID.test(checkoutId)) {
      throw new Error(
        'PUBEKA_FAKE_SASPAY_DIR : identifiant de session hors format, fichier non lu.',
      );
    }
    let raw: string;
    try {
      raw = readFileSync(join(dir, `${checkoutId}.json`), 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw new Error(`PUBEKA_FAKE_SASPAY_DIR : ${checkoutId}.json illisible.`);
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new Error(`PUBEKA_FAKE_SASPAY_DIR : ${checkoutId}.json n'est pas du JSON valide.`);
    }
    const parsed = FileSchema.safeParse(json);
    if (!parsed.success) {
      throw new Error(
        `PUBEKA_FAKE_SASPAY_DIR : ${checkoutId}.json invalide (attendu : { "outcome": "success|failed|pending|expired", "transactionId"?: "…" }).`,
      );
    }
    const { outcome, transactionId } = parsed.data;
    return transactionId === undefined
      ? { key: raw, outcome }
      : { key: raw, outcome, transactionId };
  };
}
