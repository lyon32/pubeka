// Client Higgsfield. Documentation :
// https://docs.higgsfield.ai/docs/concepts/requests (cycle de vie, annulation)
// https://docs.higgsfield.ai/docs/concepts/idempotency · /errors · /polling · /authentication
// `Idempotency-Key` = identifiant de tentative. Même clé et même corps rendraient le même
// `request_id` sans second débit, mais un envoi ambigu n'est quand même jamais renvoyé par
// le client (CLAUDE.md §3) : la clé protège un renvoi décidé par une personne, plus tard.
import { z } from 'zod';
import { assertEndpoint, assertRef, classifySubmit, createHttp, type Http } from './http';
import { resultFromPayload } from './result';
import type {
  CancelOutcome,
  MediaProviderClient,
  RequestRef,
  StatusOutcome,
  SubmitArgs,
  SubmitOutcome,
} from './types';
import { ProviderConfigError } from './types';

const API_HOST = 'https://api.higgsfield.ai';

export interface HiggsfieldClientDeps {
  /** `<id de clé>:<secret>` (variable `HF_KEY`). Jamais journalisé. */
  credentials: string;
  fetch: typeof fetch;
  timeoutMs?: number;
}

const submitBody = z.object({ request_id: z.string().min(1) });
const statusBody = z.object({
  status: z.enum(['queued', 'in_progress', 'completed', 'failed', 'nsfw', 'canceled']),
  images: z.unknown().optional(),
  video: z.unknown().optional(),
});

export function createHiggsfieldClient(deps: HiggsfieldClientDeps): MediaProviderClient {
  const http: Http = createHttp(deps.fetch, deps.timeoutMs);
  const auth = { Authorization: `Key ${deps.credentials}` };

  return {
    async submit(args: SubmitArgs): Promise<SubmitOutcome> {
      assertEndpoint(args.endpoint);
      // Higgsfield n'a pas de lecture de statut utilisée ici : sans adresse de webhook, rien n'est envoyé.
      if (args.webhookUrl === undefined) throw new ProviderConfigError('webhookUrl absent');
      const res = await http(
        `${API_HOST}/${args.endpoint}?hf_webhook=${encodeURIComponent(args.webhookUrl)}`,
        {
          method: 'POST',
          headers: {
            ...auth,
            'Content-Type': 'application/json',
            'Idempotency-Key': args.attemptId,
          },
          body: JSON.stringify(args.input),
        },
      );
      return classifySubmit(res, (json) => {
        const parsed = submitBody.safeParse(json);
        return parsed.success ? parsed.data.request_id : null;
      });
    },

    async getStatus(ref: RequestRef): Promise<StatusOutcome> {
      if (!assertRef(ref)) return { kind: 'lookup_failed' };
      const res = await http(`${API_HOST}/requests/${ref.requestId}/status`, {
        method: 'GET',
        headers: auth,
      });
      if (res.kind === 'failure') return { kind: 'lookup_failed' };
      if (res.status === 404) return { kind: 'status', status: { state: 'unknown' } };
      const parsed = statusBody.safeParse(res.json);
      if (res.status !== 200 || !parsed.success) return { kind: 'lookup_failed' };
      const body = parsed.data;
      switch (body.status) {
        case 'queued':
          return { kind: 'status', status: { state: 'queued', position: null } };
        case 'in_progress':
          return { kind: 'status', status: { state: 'running' } };
        case 'canceled':
          return { kind: 'status', status: { state: 'canceled' } };
        case 'nsfw':
          return { kind: 'status', status: { state: 'finished', result: { kind: 'nsfw' } } };
        case 'failed':
          return { kind: 'status', status: { state: 'finished', result: { kind: 'failed' } } };
        case 'completed':
          return {
            kind: 'status',
            status: {
              state: 'finished',
              result: resultFromPayload({ images: body.images, video: body.video }),
            },
          };
      }
    },

    async cancel(ref: RequestRef): Promise<CancelOutcome> {
      if (!assertRef(ref)) return { kind: 'failed' };
      const res = await http(`${API_HOST}/requests/${ref.requestId}/cancel`, {
        method: 'POST',
        headers: auth,
      });
      if (res.kind === 'failure') return { kind: 'failed' };
      if (res.status === 202) return { kind: 'canceled' };
      if (res.status === 400) return { kind: 'already_started' };
      if (res.status === 404) return { kind: 'unknown' };
      return { kind: 'failed' };
    },
  };
}
