import { describe, expect, it } from 'vitest';
import type { SubmitArgs } from '../providers/types';
import { FakeMediaProvider } from './fake-media-provider';

const ARGS: SubmitArgs = {
  endpoint: 'owner/model',
  input: {},
  attemptId: 'attempt-1',
  webhookUrl: 'https://app.test/hook',
};

function clock(start: string) {
  let t = new Date(start).getTime();
  return { now: () => new Date(t), advanceS: (s: number) => void (t += s * 1000) };
}

async function submit(fake: FakeMediaProvider): Promise<string> {
  const out = await fake.submit(ARGS);
  if (out.kind !== 'accepted') throw new Error('envoi refusé');
  return out.requestId;
}

describe('S21 faux fournisseur : achèvement automatique (option explicite)', () => {
  it('S21 fake : sans l option, une requête reste en file pour toujours (tests pilotés à la main)', async () => {
    const c = clock('2026-10-10T09:00:00Z');
    const fake = new FakeMediaProvider({ now: c.now });
    const id = await submit(fake);
    c.advanceS(100_000);
    const read = await fake.getStatus({ requestId: id, endpoint: ARGS.endpoint });
    expect(read).toMatchObject({ kind: 'status', status: { state: 'queued' } });
  });

  it('S21 fake : avec autoCompleteAfterS, la requête réussit toute seule après le délai de l horloge', async () => {
    const c = clock('2026-10-10T09:00:00Z');
    const fake = new FakeMediaProvider({ now: c.now, autoCompleteAfterS: 3 });
    const id = await submit(fake);
    const early = await fake.getStatus({ requestId: id, endpoint: ARGS.endpoint });
    expect(early).toMatchObject({ kind: 'status', status: { state: 'queued' } });
    c.advanceS(3);
    const late = await fake.getStatus({ requestId: id, endpoint: ARGS.endpoint });
    expect(late).toMatchObject({
      kind: 'status',
      status: { state: 'finished', result: { kind: 'succeeded' } },
    });
    expect(fake.request(id)?.state).toBe('succeeded');
  });

  it('S21 fake : fileFor choisit l adresse du fichier selon la requête', async () => {
    const c = clock('2026-10-10T09:00:00Z');
    const fake = new FakeMediaProvider({
      now: c.now,
      autoCompleteAfterS: 1,
      fileFor: (r) => [
        { url: `https://files.fake.test/${r.attemptId}.png`, contentType: 'image/png' },
      ],
    });
    const id = await submit(fake);
    c.advanceS(1);
    const read = await fake.getStatus({ requestId: id, endpoint: ARGS.endpoint });
    expect(read).toMatchObject({
      status: { result: { files: [{ url: 'https://files.fake.test/attempt-1.png' }] } },
    });
  });

  it('S21 fake : une requête déjà échouée à la main n est pas réussie par l achèvement automatique', async () => {
    const c = clock('2026-10-10T09:00:00Z');
    const fake = new FakeMediaProvider({ now: c.now, autoCompleteAfterS: 1 });
    const id = await submit(fake);
    fake.fail(id);
    c.advanceS(10);
    expect(fake.request(id)?.state).toBe('failed');
  });
});
