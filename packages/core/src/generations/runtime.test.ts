import { createServiceClient } from '@pubeka/db';
import { describe, expect, it } from 'vitest';
import { cutoutPhoto, readPhoto } from '../visuals/cutout';
import { setup, standardModel, WS } from './memory-generation.test-helper';
import { fakeScenePng } from './fake-images';
import { createMediaRuntime, resetFakeMediaProviders, type MediaRuntimeEnv } from './runtime';

const svc = createServiceClient({ url: 'http://127.0.0.1:54321', secretKey: 'sb_secret_x' });
const PHOTO = `${WS}/photos/produit.png`;
const JOB = '44444444-4444-4444-8444-444444444444';

function env(over: Partial<MediaRuntimeEnv>): MediaRuntimeEnv {
  return {
    NEXT_PUBLIC_APP_ENV: 'development',
    NEXT_PUBLIC_APP_URL: 'http://localhost:5173',
    PUBEKA_FAKE_PROVIDERS: 'media',
    ...over,
  };
}

describe('S21 createMediaRuntime : garde de production', () => {
  it.each(['media', 'all', 'meta,media'])(
    'S21 runtime : faux fournisseurs (%s) refusés en production',
    (list) => {
      expect(() =>
        createMediaRuntime(
          env({ NEXT_PUBLIC_APP_ENV: 'production', PUBEKA_FAKE_PROVIDERS: list }),
          svc,
          () => new Date(),
        ),
      ).toThrow(/production/);
    },
  );

  it('S21 runtime : la liste des faux fournisseurs, même sans media, est refusée en production (règle de env.ts)', () => {
    expect(() =>
      createMediaRuntime(
        env({ NEXT_PUBLIC_APP_ENV: 'production', PUBEKA_FAKE_PROVIDERS: 'meta' }),
        svc,
        () => new Date(),
      ),
    ).toThrow(/production/);
  });

  it('S21 runtime : en production, sans faux fournisseur, le runtime se construit', () => {
    expect(() =>
      createMediaRuntime(
        {
          NEXT_PUBLIC_APP_ENV: 'production',
          NEXT_PUBLIC_APP_URL: 'https://app.pubeka.com',
        },
        svc,
        () => new Date(),
      ),
    ).not.toThrow();
  });
});

describe('S21 faux fournisseur : achèvement automatique seulement sur demande', () => {
  it('S21 runtime : sans l option (tests, CI), le faux reste piloté à la main', async () => {
    resetFakeMediaProviders();
    const rt = createMediaRuntime(env({}), svc, () => new Date(), { devAutoComplete: false });
    const fal = rt.deps.clients.fal;
    if (fal === undefined) throw new Error('fal absent');
    const out = await fal.submit({ endpoint: 'o/m', input: {}, attemptId: 'a1' });
    if (out.kind !== 'accepted') throw new Error('refusé');
    await new Promise((r) => setTimeout(r, 2200));
    const read = await fal.getStatus({ requestId: out.requestId, endpoint: 'o/m' });
    expect(read).toMatchObject({ status: { state: 'queued' } });
  }, 10_000);
});

describe('S22 faux fournisseur de développement : une génération avec photo aboutit', () => {
  it('S22 dev : le détourage se termine seul et rend une image avec un vrai canal alpha', async () => {
    resetFakeMediaProviders();
    const rt = createMediaRuntime(env({}), svc, () => new Date(), { devAutoComplete: true });
    const s = setup();
    s.db.models.set(
      'fal:cutout',
      standardModel({
        id: 'fal:cutout',
        providerCode: 'fal',
        capabilities: ['cutout'],
        endpoint: 'owner-test/rmbg',
        level: {
          unit: 'image',
          costUsd: 0.02,
          credits: 0,
          creditsByDuration: null,
          durationsAllowed: null,
          providerParams: { imageField: 'image_url', body: { output_format: 'png' } },
          estSeconds: 5,
        },
      }),
    );
    s.storage.sources.set(PHOTO, fakeScenePng());
    const photo = await readPhoto(s.deps, WS, PHOTO);
    if (photo.kind !== 'ok') throw new Error('photo illisible');
    // Seuls les clients et la lecture de fichier viennent des dépendances de développement ; le sommeil est celui de la boucle.
    const out = await cutoutPhoto(
      s.service,
      { ...s.deps, clients: rt.deps.clients, fetchFile: rt.deps.fetchFile },
      { workspaceId: WS, jobId: JOB, photo },
    );
    expect(out).toMatchObject({ kind: 'ready' });
  }, 15_000);

  it('S22 dev : une scène reste une image pleine, sans transparence', async () => {
    resetFakeMediaProviders();
    const rt = createMediaRuntime(env({}), svc, () => new Date(), { devAutoComplete: true });
    const got = await rt.deps.fetchFile('https://files.fake.test/abc.png', {
      provider: 'fal',
      kind: 'image',
    });
    if (!got.ok) throw new Error('lecture refusée');
    const { transparentShare } = await import('@pubeka/media');
    expect(await transparentShare(got.file.bytes)).toBe(0);
  });
});
