// Vérification Standard Webhooks (Higgsfield). Documentation :
// https://docs.higgsfield.ai/docs/how-to/webhooks (« Verify manually »).
// Corps BRUT seulement : un JSON re-sérialisé ne correspond plus à la signature.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { WebhookVerification } from './types';

export const STANDARD_WEBHOOK_TOLERANCE_S = 300;

export interface StandardWebhookArgs {
  /** `HIGGSFIELD_WEBHOOK_SECRET`. Absent ou vide : tout est refusé. */
  secret: string | undefined;
  headers: Headers;
  rawBody: string;
  now: Date;
}

function decodeKey(secret: string | undefined): Buffer | null {
  if (secret === undefined) return null;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return key.length === 0 ? null : key;
}

export function verifyStandardWebhook(args: StandardWebhookArgs): WebhookVerification {
  const key = decodeKey(args.secret);
  if (key === null) return { ok: false, reason: 'secret_missing' };

  const id = args.headers.get('webhook-id');
  const timestamp = args.headers.get('webhook-timestamp');
  const signatures = args.headers.get('webhook-signature');
  if (id === null || timestamp === null || signatures === null) {
    return { ok: false, reason: 'missing_header' };
  }

  const seconds = /^\d{1,12}$/.test(timestamp) ? Number(timestamp) : Number.NaN;
  if (
    Number.isNaN(seconds) ||
    Math.abs(args.now.getTime() / 1000 - seconds) > STANDARD_WEBHOOK_TOLERANCE_S
  ) {
    return { ok: false, reason: 'timestamp' };
  }

  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${args.rawBody}`).digest();

  // Une ou plusieurs entrées `v1,<base64>` (rotation : deux secrets pendant 24 h).
  for (const entry of signatures.split(' ')) {
    const [version, value] = entry.split(',');
    if (version !== 'v1' || value === undefined) continue;
    const candidate = Buffer.from(value, 'base64');
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: 'signature' };
}
