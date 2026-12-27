// Webhook SasPay (https://docs.saspay.me/api-reference/webhooks) : signature, puis lecture d'un simple signal. Le corps ne porte ni
// identifiant de session ni metadata, et son montant n'est jamais cru : l'activation passe par la relecture chez SasPay.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/** Écart maximal entre l'horodatage reçu et notre horloge (documentation SasPay). */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

/** HMAC-SHA256 hexadécimal, en minuscules, de « horodatage.corps brut ». */
export function signSaspayWebhook(secret: string, timestamp: string, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

export type WebhookSignatureCheck =
  { readonly valid: true } | { readonly valid: false; readonly reason: 'timestamp' | 'signature' };

const UNIX_SECONDS = /^\d{1,12}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

/** Vérifie l'âge (±5 min) puis la signature du CORPS BRUT reçu, en temps constant. Aucune valeur n'est jamais renvoyée. */
export function verifySaspayWebhook(input: {
  readonly rawBody: string;
  readonly signature: string;
  readonly timestamp: string;
  readonly secret: string;
  readonly now: Date;
}): WebhookSignatureCheck {
  if (!UNIX_SECONDS.test(input.timestamp)) return { valid: false, reason: 'timestamp' };
  const nowSeconds = Math.floor(input.now.getTime() / 1000);
  if (Math.abs(nowSeconds - Number(input.timestamp)) > WEBHOOK_TOLERANCE_SECONDS) {
    return { valid: false, reason: 'timestamp' };
  }
  if (input.secret === '' || !HEX_SHA256.test(input.signature)) {
    return { valid: false, reason: 'signature' };
  }
  const expected = Buffer.from(
    signSaspayWebhook(input.secret, input.timestamp, input.rawBody),
    'hex',
  );
  const received = Buffer.from(input.signature, 'hex');
  return timingSafeEqual(expected, received)
    ? { valid: true }
    : { valid: false, reason: 'signature' };
}

const WebhookSchema = z.object({
  event: z.string().min(1).max(100),
  data: z
    .object({
      id: z.string().min(1).max(100).optional(),
      reference: z.string().min(1).max(100).optional(),
      amount: z.union([z.string().max(30), z.number()]).optional(),
    })
    .optional(),
});

export interface SaspayWebhookSignal {
  readonly event: string;
  readonly transactionId?: string;
  readonly reference?: string;
  /** Montant annoncé, en francs entiers : sert seulement à restreindre la recherche du paiement, jamais à confirmer. */
  readonly amountXaf?: number;
}

function wholeAmount(amount: string | number | undefined): number | undefined {
  if (amount === undefined || (typeof amount === 'string' && amount.trim() === ''))
    return undefined;
  const value = Number(amount);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Ce que le webhook dit, rien de plus : l'événement, l'identifiant de transaction, la référence. `undefined` si illisible. */
export function parseSaspayWebhook(rawBody: string): SaspayWebhookSignal | undefined {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return undefined;
  }
  const parsed = WebhookSchema.safeParse(json);
  if (!parsed.success) return undefined;
  const { event, data } = parsed.data;
  const amountXaf = wholeAmount(data?.amount);
  return {
    event,
    ...(data?.id === undefined ? {} : { transactionId: data.id }),
    ...(data?.reference === undefined ? {} : { reference: data.reference }),
    ...(amountXaf === undefined ? {} : { amountXaf }),
  };
}
