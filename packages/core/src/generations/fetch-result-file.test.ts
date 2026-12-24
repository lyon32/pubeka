// Téléchargement sûr d'un fichier généré (donnée externe) : faux DNS, faux transport, aucune connexion réelle.
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { Transport, TransportRequest, TransportResponse } from '../analysis/node-transport';
import { createFileFetcher, sniffFile } from './fetch-result-file';
import { MAX_IMAGE_BYTES } from './generation-config';

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
const JPG = [0xff, 0xd8, 0xff, 0xe0, 0, 0];
const WEBP = [0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50];
const MP4 = [0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d];

function make(
  body: Uint8Array | AsyncIterable<Uint8Array>,
  status = 200,
  headers: Record<string, string> = {},
) {
  const seen: TransportRequest[] = [];
  const transport: Transport = (req) => {
    seen.push(req);
    const res: TransportResponse = {
      status,
      headers,
      body: body instanceof Uint8Array ? Readable.from([body]) : body,
      close: () => undefined,
    };
    return Promise.resolve(res);
  };
  const resolve = (host: string) =>
    Promise.resolve(host === 'internal.example' ? ['10.0.0.5'] : ['93.184.216.34']);
  return { fetcher: createFileFetcher({ transport, resolve }), seen };
}

const image = { provider: 'fal', kind: 'image' } as const;

describe('fetchResultFile (SSRF, taille, type)', () => {
  it('lit un PNG de fal, sans jamais envoyer d’autorisation', async () => {
    const { fetcher, seen } = make(Uint8Array.from(PNG));
    const r = await fetcher('https://v3b.fal.media/files/a.png', image);
    expect(r).toMatchObject({
      ok: true,
      file: { contentType: 'image/png', ext: 'png', kind: 'image' },
    });
    expect(Object.keys(seen[0]?.headers ?? {}).join()).not.toMatch(/authorization|key/i);
    expect(seen[0]?.address).toBe('93.184.216.34');
  });

  it('refuse http, un hôte fal hors *.fal.media, une adresse invalide', async () => {
    const { fetcher, seen } = make(Uint8Array.from(PNG));
    expect(await fetcher('http://v3b.fal.media/a.png', image)).toEqual({
      ok: false,
      reason: 'not_https',
    });
    expect(await fetcher('https://evil.example/a.png', image)).toEqual({
      ok: false,
      reason: 'host_not_allowed',
    });
    expect(await fetcher('https://fal.media.evil.example/a.png', image)).toEqual({
      ok: false,
      reason: 'host_not_allowed',
    });
    expect(await fetcher('pas une url', image)).toEqual({ ok: false, reason: 'invalid_url' });
    expect(seen).toHaveLength(0);
  });

  it('Higgsfield : hôte libre mais garde IP : une adresse privée est refusée', async () => {
    const { fetcher, seen } = make(Uint8Array.from(PNG));
    const hf = { provider: 'higgsfield', kind: 'image' } as const;
    expect((await fetcher('https://cdn.example.com/a.png', hf)).ok).toBe(true);
    expect(await fetcher('https://internal.example/a.png', hf)).toEqual({
      ok: false,
      reason: 'unreachable',
    });
    expect(await fetcher('https://169.254.169.254/latest', hf)).toEqual({
      ok: false,
      reason: 'unreachable',
    });
    expect(seen).toHaveLength(1);
  });

  it('refuse toute redirection, même vers un hôte permis', async () => {
    const { fetcher, seen } = make(Uint8Array.from([]), 302, {
      location: 'https://v3b.fal.media/b.png',
    });
    expect(await fetcher('https://v3b.fal.media/a.png', image)).toEqual({
      ok: false,
      reason: 'unreachable',
    });
    expect(seen).toHaveLength(1);
  });

  it('refuse un fichier plus gros que la limite (lu en flux, arrêté)', async () => {
    function* big(): Generator<Uint8Array> {
      yield Uint8Array.from(PNG);
      for (let i = 0; i < 30; i += 1) yield new Uint8Array(1024 * 1024);
    }
    const { fetcher } = make(Readable.from(big()));
    expect(await fetcher('https://v3b.fal.media/a.png', image)).toEqual({
      ok: false,
      reason: 'too_large',
    });
    expect(MAX_IMAGE_BYTES).toBe(20 * 1024 * 1024);
  });

  it('TR-DON-04 une lecture coupée en route (connexion perdue) n’est jamais livrée, même si le début est un vrai PNG', async () => {
    async function* cut(): AsyncGenerator<Uint8Array> {
      await Promise.resolve();
      yield Uint8Array.from(PNG);
      throw new Error('connexion perdue');
    }
    const { fetcher } = make(cut());
    expect(await fetcher('https://v3b.fal.media/a.png', image)).toEqual({
      ok: false,
      reason: 'too_large',
    });
  });

  it('le type vient des premiers octets, pas de l’en-tête ; un faux PNG est refusé', async () => {
    const lying = make(new TextEncoder().encode('<html>pas une image</html>'), 200, {
      'content-type': 'image/png',
    });
    expect(await lying.fetcher('https://v3b.fal.media/a.png', image)).toEqual({
      ok: false,
      reason: 'unsupported_type',
    });
    const video = make(Uint8Array.from(MP4));
    expect(await video.fetcher('https://v3b.fal.media/a.mp4', image)).toEqual({
      ok: false,
      reason: 'unexpected_kind',
    });
    expect(
      (await video.fetcher('https://v3b.fal.media/a.mp4', { provider: 'fal', kind: 'video' })).ok,
    ).toBe(true);
  });

  it('un statut autre que 200 est refusé', async () => {
    const { fetcher } = make(Uint8Array.from(PNG), 404);
    expect(await fetcher('https://v3b.fal.media/a.png', image)).toEqual({
      ok: false,
      reason: 'bad_status',
    });
  });

  it('sniffFile reconnaît PNG, JPEG, WebP et MP4', () => {
    expect(sniffFile(Uint8Array.from(PNG))?.ext).toBe('png');
    expect(sniffFile(Uint8Array.from(JPG))?.ext).toBe('jpg');
    expect(sniffFile(Uint8Array.from(WEBP))?.ext).toBe('webp');
    expect(sniffFile(Uint8Array.from(MP4))?.ext).toBe('mp4');
    expect(sniffFile(Uint8Array.from([1, 2, 3]))).toBeNull();
  });
});
