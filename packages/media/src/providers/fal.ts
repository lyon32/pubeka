// Client fal (file d'attente). Documentation :
// envoi   https://fal.ai/docs/api-reference/inference-api/queue/submit
// file    https://fal.ai/docs/documentation/model-apis/inference/queue (`queue_position` : requêtes devant la nôtre, 0 = la prochaine)
// annul.  https://fal.ai/docs/api-reference/inference-api/queue/cancel
// fiabilité https://fal.ai/docs/documentation/model-apis/inference/reliability
// Aucune clé d'idempotence n'existe chez fal : un envoi ambigu n'est jamais relancé.
import { z } from 'zod';
import { assertEndpoint, assertRef, classifySubmit, createHttp, type Http } from './http';
import { isFalContentPolicyError, resultFromPayload } from './result';
import type {
  CancelOutcome,
  MediaProviderClient,
  RequestRef,
  StatusOutcome,
  SubmitArgs,
  SubmitOutcome,
} from './types';

const QUEUE_HOST = 'https://queue.fal.run';

/**
 * fal garde les fichiers générés sur un CDN public, sans expiration par défaut. Nous les
 * copions dès la fin (TR-DON-04) ; on demande à fal de les effacer après 24 h, assez pour
 * une reprise de collecte (EC-CRED-07), pas davantage. 🔶 durée à confirmer.
 */
export const FAL_FILE_EXPIRATION_S = 86_400;

export interface FalClientDeps {
  apiKey: string;
  fetch: typeof fetch;
  timeoutMs?: number;
}

const submitBody = z.object({ request_id: z.string().min(1) });
/** Lue à part : une position illisible ne rend jamais ambigu un envoi payant accepté. */
const submitPosition = z.object({ queue_position: z.number().int().nonnegative() });
const statusBody = z.object({
  status: z.enum(['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED']),
  queue_position: z.number().int().nonnegative().optional(),
  error: z.unknown().optional(),
});

/** Les URL de file ne portent que `owner/app`, pas le chemin complet du modèle. */
function appPath(endpoint: string): string {
  return endpoint.split('/').slice(0, 2).join('/');
}

export function createFalClient(deps: FalClientDeps): MediaProviderClient {
  const http: Http = createHttp(deps.fetch, deps.timeoutMs);
  const auth = { Authorization: `Key ${deps.apiKey}` };

  function requestUrl(ref: RequestRef, suffix: string): string {
    return `${QUEUE_HOST}/${appPath(ref.endpoint)}/requests/${ref.requestId}${suffix}`;
  }

  return {
    async submit(args: SubmitArgs): Promise<SubmitOutcome> {
      assertEndpoint(args.endpoint);
      const res = await http(
        `${QUEUE_HOST}/${args.endpoint}${args.webhookUrl === undefined ? '' : `?fal_webhook=${encodeURIComponent(args.webhookUrl)}`}`,
        {
          method: 'POST',
          headers: {
            ...auth,
            'Content-Type': 'application/json',
            // fal relance seul jusqu'à 10 fois (503, 504, réseau) : non, un envoi payant
            // ne repart jamais sans nous (TR-MED-10).
            'X-Fal-No-Retry': '1',
            'X-Fal-Object-Lifecycle-Preference': JSON.stringify({
              expiration_duration_seconds: FAL_FILE_EXPIRATION_S,
            }),
          },
          body: JSON.stringify(args.input),
        },
      );
      const outcome = classifySubmit(res, (json) => {
        const parsed = submitBody.safeParse(json);
        return parsed.success ? parsed.data.request_id : null;
      });
      if (outcome.kind !== 'accepted' || res.kind !== 'response') return outcome;
      const position = submitPosition.safeParse(res.json);
      return position.success
        ? { ...outcome, queuePosition: position.data.queue_position }
        : outcome;
    },

    async getStatus(ref: RequestRef): Promise<StatusOutcome> {
      if (!assertRef(ref)) return { kind: 'lookup_failed' };
      const res = await http(requestUrl(ref, '/status'), { method: 'GET', headers: auth });
      if (res.kind === 'failure') return { kind: 'lookup_failed' };
      if (res.status === 404) return { kind: 'status', status: { state: 'unknown' } };
      const parsed = statusBody.safeParse(res.json);
      if (res.status !== 200 || !parsed.success) return { kind: 'lookup_failed' };
      const body = parsed.data;
      if (body.status === 'IN_QUEUE') {
        return {
          kind: 'status',
          status: { state: 'queued', position: body.queue_position ?? null },
        };
      }
      if (body.status === 'IN_PROGRESS') return { kind: 'status', status: { state: 'running' } };
      if (body.error !== undefined && body.error !== null) {
        return { kind: 'status', status: { state: 'finished', result: { kind: 'failed' } } };
      }
      const result = await http(requestUrl(ref, ''), { method: 'GET', headers: auth });
      if (result.kind === 'failure') return { kind: 'lookup_failed' };
      if (result.status === 200) {
        return {
          kind: 'status',
          status: { state: 'finished', result: resultFromPayload(result.json) },
        };
      }
      if (result.status === 422) {
        const nsfw = isFalContentPolicyError(result.json);
        return {
          kind: 'status',
          status: { state: 'finished', result: nsfw ? { kind: 'nsfw' } : { kind: 'failed' } },
        };
      }
      return { kind: 'lookup_failed' };
    },

    async cancel(ref: RequestRef): Promise<CancelOutcome> {
      if (!assertRef(ref)) return { kind: 'failed' };
      const res = await http(requestUrl(ref, '/cancel'), { method: 'PUT', headers: auth });
      if (res.kind === 'failure') return { kind: 'failed' };
      if (res.status === 200) return { kind: 'canceled' };
      // 202 : signal envoyé à un traitement commencé, qui peut encore aboutir et se facturer.
      if (res.status === 202 || res.status === 400) return { kind: 'already_started' };
      if (res.status === 404) return { kind: 'unknown' };
      return { kind: 'failed' };
    },
  };
}
