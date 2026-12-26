// Faux `fetch` qui répond comme la documentation de fal et de Higgsfield, adossé à un
// FakeMediaProvider. Il fait passer les VRAIS clients par leur vrai code, sans réseau.
// Formes des réponses : fal https://fal.ai/docs/documentation/model-apis/inference/queue,
// Higgsfield https://docs.higgsfield.ai/docs/concepts/requests.
import type { SubmitOutcome } from '../providers/types';
import type { FakeMediaProvider, FakeRequest } from './fake-media-provider';

const FAIL_TEXT = 'message du fournisseur';

function urlOf(input: Parameters<typeof fetch>[0]): URL {
  return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
}

function bodyOf(init: RequestInit | undefined): Readonly<Record<string, unknown>> {
  if (typeof init?.body !== 'string') return {};
  const parsed: unknown = JSON.parse(init.body);
  return typeof parsed === 'object' && parsed !== null
    ? Object.fromEntries(Object.entries(parsed))
    : {};
}

/** Une issue d'envoi du faux, rendue comme une réponse HTTP (ou une erreur de réseau). */
function renderSubmit(outcome: SubmitOutcome, accepted: (requestId: string) => unknown): Response {
  if (outcome.kind === 'accepted') return Response.json(accepted(outcome.requestId));
  if (outcome.kind === 'rejected')
    return Response.json({ detail: FAIL_TEXT }, { status: outcome.httpStatus });
  if (outcome.reason === 'timeout') throw new DOMException('délai dépassé', 'TimeoutError');
  if (outcome.reason === 'network') throw new TypeError('fetch failed');
  if (outcome.reason === 'unreadable')
    return new Response('<html>pas du json</html>', { status: 200 });
  return new Response('', { status: 503 });
}

const notFound = (): Response => Response.json({ detail: 'introuvable' }, { status: 404 });

export function fakeFalFetch(fake: FakeMediaProvider): typeof fetch {
  return async (input, init) => {
    const url = urlOf(input);
    if (url.origin !== 'https://queue.fal.run') throw new TypeError('hôte inattendu');
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace(/^\//, '');

    if (method === 'POST') {
      const webhookUrl = url.searchParams.get('fal_webhook') ?? '';
      const attemptId = new URL(webhookUrl).searchParams.get('attempt') ?? webhookUrl;
      const outcome = await fake.submit({
        endpoint: path,
        input: bodyOf(init),
        webhookUrl,
        attemptId,
      });
      return renderSubmit(outcome, (request_id) => ({
        request_id,
        gateway_request_id: request_id,
        // Comme fal : la place devant la nôtre, 0 = la prochaine.
        queue_position: fake.request(request_id)?.position ?? 0,
      }));
    }

    const m = /^([^/]+\/[^/]+)\/requests\/([^/]+)(\/status|\/cancel)?$/.exec(path);
    const requestId = m?.[2];
    if (!m || requestId === undefined) return notFound();
    const ref = { requestId, endpoint: m[1] ?? '' };
    const r = fake.request(requestId);
    const down = (await fake.getStatus(ref)).kind === 'lookup_failed';
    if (down) return new Response('', { status: 503 });
    // Une requête annulée n'a pas d'état documenté chez fal : le faux la rend « introuvable ».
    if (!r || r.state === 'canceled')
      return Response.json({ status: 'NOT_FOUND' }, { status: 404 });

    if (m[3] === '/cancel') {
      const out = await fake.cancel(ref);
      if (out.kind === 'canceled') return Response.json({ status: 'OK' });
      return r.state === 'running'
        ? Response.json({ status: 'CANCELLATION_REQUESTED' }, { status: 202 })
        : Response.json({ status: 'ALREADY_COMPLETED' }, { status: 400 });
    }
    if (m[3] === '/status') return Response.json(falStatus(r));
    return falResult(r);
  };
}

function falStatus(r: FakeRequest): Record<string, unknown> {
  const base = {
    request_id: r.requestId,
    response_url: `https://queue.fal.run/x/requests/${r.requestId}`,
  };
  if (r.state === 'queued') return { ...base, status: 'IN_QUEUE', queue_position: r.position };
  if (r.state === 'running') return { ...base, status: 'IN_PROGRESS', logs: [] };
  if (r.state === 'failed') return { ...base, status: 'COMPLETED', error: FAIL_TEXT };
  return { ...base, status: 'COMPLETED', metrics: { inference_time: 1.2 } };
}

function falResult(r: FakeRequest): Response {
  if (r.state === 'succeeded') {
    return Response.json({
      images: r.files.map((f) => ({ url: f.url, content_type: f.contentType })),
    });
  }
  if (r.state === 'nsfw') {
    return Response.json(
      { detail: [{ loc: ['body', 'prompt'], msg: FAIL_TEXT, type: 'content_policy_violation' }] },
      { status: 422 },
    );
  }
  return Response.json({ detail: FAIL_TEXT }, { status: 400 });
}

export function fakeHiggsfieldFetch(fake: FakeMediaProvider): typeof fetch {
  return async (input, init) => {
    const url = urlOf(input);
    if (url.origin !== 'https://api.higgsfield.ai') throw new TypeError('hôte inattendu');
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace(/^\//, '');

    if (method === 'POST' && !path.startsWith('requests/')) {
      const attemptId = new Headers(init?.headers).get('idempotency-key') ?? '';
      const webhookUrl = url.searchParams.get('hf_webhook') ?? '';
      const outcome = await fake.submit({
        endpoint: path,
        input: bodyOf(init),
        webhookUrl,
        attemptId,
      });
      return renderSubmit(outcome, (request_id) => ({
        status: 'queued',
        request_id,
        expires_after: 604800,
      }));
    }

    const m = /^requests\/([^/]+)\/(status|cancel)$/.exec(path);
    const requestId = m?.[1];
    if (!m || requestId === undefined) return notFound();
    const ref = { requestId, endpoint: '' };
    if ((await fake.getStatus(ref)).kind === 'lookup_failed')
      return new Response('', { status: 503 });
    const r = fake.request(requestId);
    if (!r) return notFound();

    if (m[2] === 'cancel') {
      const out = await fake.cancel(ref);
      return out.kind === 'canceled'
        ? new Response(null, { status: 202 })
        : Response.json({ detail: 'déjà commencée' }, { status: 400 });
    }
    return Response.json(hfStatus(r));
  };
}

function hfStatus(r: FakeRequest): Record<string, unknown> {
  const base = { request_id: r.requestId };
  switch (r.state) {
    case 'queued':
      return { ...base, status: 'queued' };
    case 'running':
      return { ...base, status: 'in_progress' };
    case 'canceled':
      return { ...base, status: 'canceled' };
    case 'nsfw':
      return { ...base, status: 'nsfw' };
    case 'failed':
      return { ...base, status: 'failed', error: FAIL_TEXT };
    case 'succeeded':
      return { ...base, status: 'completed', images: r.files.map((f) => ({ url: f.url })) };
  }
}
