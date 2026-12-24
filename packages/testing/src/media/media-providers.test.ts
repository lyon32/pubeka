import {
  createFalClient,
  createFalWebhookVerifier,
  createHiggsfieldClient,
  parseFalWebhookBody,
  parseHiggsfieldWebhookBody,
  verifyStandardWebhook,
} from '@pubeka/media';
import { describe, expect, it } from 'vitest';
import { mediaProviderContract } from '../contracts/media-provider.contract';
import { fixedClock } from '../clock';
import { FakeMediaProvider } from './fake-media-provider';
import { fakeFalFetch, fakeHiggsfieldFetch } from './fake-http';

const FAL_KEY = 'fake-fal-key-not-real:fake';
const HF_KEY = 'fake-id:fake-secret';

mediaProviderContract('FakeMediaProvider', () => {
  const fake = new FakeMediaProvider();
  return { client: fake, control: fake };
});

mediaProviderContract('fal (fetch simulé sur la documentation)', () => {
  const fake = new FakeMediaProvider({ flavor: 'fal' });
  return { client: createFalClient({ apiKey: FAL_KEY, fetch: fakeFalFetch(fake) }), control: fake };
});

mediaProviderContract('higgsfield (fetch simulé sur la documentation)', () => {
  const fake = new FakeMediaProvider({ flavor: 'higgsfield', idempotent: true });
  return {
    client: createHiggsfieldClient({ credentials: HF_KEY, fetch: fakeHiggsfieldFetch(fake) }),
    control: fake,
  };
});

const ARGS = {
  endpoint: 'owner-test/app-test/v1',
  input: { prompt: 'x' },
  webhookUrl: 'https://app.pubeka.test/api/v1/webhooks/fake?attempt=a1',
  attemptId: 'a1',
};

describe('FakeMediaProvider · délai et file', () => {
  it('TR-MED-08 reste en file jusqu’au délai réglé, sur l’horloge injectée', async () => {
    const clock = fixedClock();
    const fake = new FakeMediaProvider({ now: clock.now, startDelayS: 90 });
    const out = await fake.submit(ARGS);
    if (out.kind !== 'accepted') throw new Error('attendu : accepté');
    const ref = { requestId: out.requestId, endpoint: ARGS.endpoint };
    expect((await fake.getStatus(ref)).kind === 'status').toBe(true);
    clock.advance({ seconds: 89 });
    expect(await fake.getStatus(ref)).toEqual({
      kind: 'status',
      status: { state: 'queued', position: 0 },
    });
    clock.advance({ seconds: 1 });
    expect(await fake.getStatus(ref)).toEqual({ kind: 'status', status: { state: 'running' } });
  });
});

describe('FakeMediaProvider · webhooks signés (TR-SEC-04)', () => {
  it('TR-SEC-04 fal : le webhook du faux passe la vraie vérification et se lit en résultat neutre', async () => {
    const clock = fixedClock();
    const fake = new FakeMediaProvider({ now: clock.now, flavor: 'fal' });
    const out = await fake.submit(ARGS);
    if (out.kind !== 'accepted') throw new Error('attendu : accepté');
    fake.succeed(out.requestId);
    const hook = fake.buildWebhook(out.requestId);
    const verifier = createFalWebhookVerifier({ fetch: fake.falJwksFetch, now: clock.now });
    expect(await verifier.verify({ headers: hook.headers, rawBody: hook.rawBody })).toEqual({
      ok: true,
    });
    expect(await verifier.verify({ headers: hook.headers, rawBody: `${hook.rawBody} ` })).toEqual({
      ok: false,
      reason: 'signature',
    });
    expect(parseFalWebhookBody(hook.rawBody)?.result.kind).toBe('succeeded');
  });

  it('TR-SEC-04 Higgsfield : le webhook du faux passe la vraie vérification, la rejouée aussi (même id)', async () => {
    const clock = fixedClock();
    const fake = new FakeMediaProvider({ now: clock.now, flavor: 'higgsfield' });
    const out = await fake.submit(ARGS);
    if (out.kind !== 'accepted') throw new Error('attendu : accepté');
    fake.markNsfw(out.requestId);
    const hook = fake.buildWebhook(out.requestId);
    const check = (secret: string | undefined) =>
      verifyStandardWebhook({
        secret,
        headers: hook.headers,
        rawBody: hook.rawBody,
        now: clock.now(),
      });
    expect(check(fake.webhookSecret)).toEqual({ ok: true });
    expect(check(undefined)).toEqual({ ok: false, reason: 'secret_missing' });
    clock.advance({ minutes: 6 });
    expect(check(fake.webhookSecret)).toEqual({ ok: false, reason: 'timestamp' });
    expect(parseHiggsfieldWebhookBody(hook.rawBody)?.result).toEqual({ kind: 'nsfw' });
  });

  it('refuse de signer un webhook pour une requête non terminée', async () => {
    const fake = new FakeMediaProvider();
    const out = await fake.submit(ARGS);
    if (out.kind !== 'accepted') throw new Error('attendu : accepté');
    expect(() => fake.buildWebhook(out.requestId)).toThrow('non terminée');
  });
});

describe('Higgsfield · clé d’idempotence (TR-MED-10)', () => {
  it('TR-MED-10 la même tentative rend la même requête, une seule facturation', async () => {
    const fake = new FakeMediaProvider({ flavor: 'higgsfield', idempotent: true });
    const client = createHiggsfieldClient({
      credentials: HF_KEY,
      fetch: fakeHiggsfieldFetch(fake),
    });
    const a = await client.submit(ARGS);
    const b = await client.submit(ARGS);
    expect(a).toEqual(b);
    expect(fake.received()).toHaveLength(1);
  });
});
