// Ce que le serveur lit des réponses de SasPay : strict sur ce qu'il utilise, tolérant aux champs en plus.
// Source : https://docs.saspay.me/api-reference/openapi.json (exemples de réponse) ; l'enveloppe annoncée est { success, data | error, code },
// mais les exemples montrent aussi l'objet nu : les deux formes sont lues.
import { z } from 'zod';
import { parseDecimalAmount } from './amount';
import type {
  CheckoutStatusReading,
  CreatedCheckout,
  FeeChargeMode,
  VerifiedTransaction,
} from './types';

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

export type Envelope =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly code: string | undefined };

/** `{ success: true, data }` → `data` ; `{ success: false, error }` → refus ; sans `success` : l'objet lui-même. */
export function unwrapEnvelope(body: unknown): Envelope {
  if (typeof body === 'object' && body !== null && 'success' in body) {
    if (body.success === true && 'data' in body) return { ok: true, data: body.data };
    const error: unknown = 'error' in body ? body.error : undefined;
    const code =
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof error.code === 'string'
        ? error.code
        : undefined;
    return { ok: false, code };
  }
  return { ok: true, data: body };
}

const id = z.string().min(1).max(100);
const httpsUrl = z.url({ protocol: /^https$/ });
const amount = z.string().transform((text, ctx) => {
  const value = parseDecimalAmount(text);
  if (value === undefined) {
    ctx.addIssue({ code: 'custom', message: 'montant illisible' });
    return z.NEVER;
  }
  return value;
});
const isoDate = z.string().transform((text, ctx) => {
  const time = Date.parse(text);
  if (Number.isNaN(time)) {
    ctx.addIssue({ code: 'custom', message: 'date illisible' });
    return z.NEVER;
  }
  return new Date(time).toISOString();
});

const CreatedSchema = z.object({
  id,
  checkout_url: httpsUrl,
  expires_at: isoDate.nullish(),
});

const StatusSchema = z.object({
  id,
  status: z.enum(['PENDING', 'PAID', 'EXPIRED', 'CANCELLED']),
  transaction_id: id.nullish(),
  transaction_status: z.enum(['PENDING', 'SUCCESS', 'FAILED', 'CANCELLED']).nullish(),
});

const feeMode = z
  .string()
  .nullish()
  .transform((v): FeeChargeMode | null => (v === 'ADD_ON' || v === 'DEDUCTED' ? v : null));

const VerifySchema = z.object({
  id,
  status: z.enum(['PENDING', 'SUCCESS', 'FAILED', 'CANCELLED']),
  requested_amount: amount,
  debited_amount: amount,
  currency: z.string().length(3),
  fee_charge_mode: feeMode,
});

function run<S extends z.ZodType, T>(
  schema: S,
  data: unknown,
  build: (value: z.infer<S>) => T,
): Parsed<T> {
  const result = schema.safeParse(data);
  return result.success ? { ok: true, value: build(result.data) } : { ok: false };
}

export function parseCreatedCheckout(data: unknown): Parsed<CreatedCheckout> {
  return run(CreatedSchema, data, (v) => ({
    checkoutId: v.id,
    checkoutUrl: v.checkout_url,
    expiresAt: v.expires_at ?? null,
  }));
}

export function parseCheckoutStatus(data: unknown): Parsed<CheckoutStatusReading> {
  return run(StatusSchema, data, (v) => ({
    checkoutId: v.id,
    status: v.status,
    transactionId: v.transaction_id ?? null,
    transactionStatus: v.transaction_status ?? null,
  }));
}

export function parseVerifiedTransaction(data: unknown): Parsed<VerifiedTransaction> {
  return run(VerifySchema, data, (v) => ({
    transactionId: v.id,
    status: v.status,
    requestedAmount: v.requested_amount,
    debitedAmount: v.debited_amount,
    currency: v.currency,
    feeChargeMode: v.fee_charge_mode,
  }));
}
