// Corps de webhook (lu APRÈS la vérification de signature) vers un résultat neutre commun.
// Enveloppes : fal https://fal.ai/docs/documentation/model-apis/inference/webhooks ;
// Higgsfield https://docs.higgsfield.ai/docs/how-to/webhooks.
import { z } from 'zod';
import { isFalContentPolicyError, resultFromPayload } from './result';
import type { WebhookResult } from './types';

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

const falEnvelope = z.object({
  request_id: z.string().min(1).max(200),
  status: z.enum(['OK', 'ERROR']),
  payload: z.unknown().optional(),
});

export function parseFalWebhookBody(raw: string): WebhookResult | null {
  const parsed = falEnvelope.safeParse(parseJson(raw));
  if (!parsed.success) return null;
  const { request_id: requestId, status, payload } = parsed.data;
  if (status === 'OK') return { requestId, result: resultFromPayload(payload) };
  return {
    requestId,
    result: isFalContentPolicyError(payload) ? { kind: 'nsfw' } : { kind: 'failed' },
  };
}

const higgsfieldEnvelope = z.object({
  request_id: z.string().min(1).max(200),
  status: z.enum(['completed', 'failed', 'nsfw']),
  payload: z.unknown().optional(),
});

export function parseHiggsfieldWebhookBody(raw: string): WebhookResult | null {
  const parsed = higgsfieldEnvelope.safeParse(parseJson(raw));
  if (!parsed.success) return null;
  const { request_id: requestId, status, payload } = parsed.data;
  if (status === 'nsfw') return { requestId, result: { kind: 'nsfw' } };
  if (status === 'failed') return { requestId, result: { kind: 'failed' } };
  return { requestId, result: resultFromPayload(payload) };
}
