// Petites images PNG valides pour les fausses implémentations (développement, tests) : aucune bibliothèque d'images, aucun réseau.
// Le rendu des calques (S22) décode la scène et le détourage : des octets quelconques ne suffisent plus.
import { crc32, deflateSync } from 'node:zlib';

type Pixel = readonly [number, number, number, number];

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** PNG RGBA de `width` × `height` ; `pixel(x, y)` donne [r, g, b, a] (0 à 255). */
export function makePng(width: number, height: number, pixel: (x: number, y: number) => Pixel) {
  const row = width * 4 + 1;
  const raw = Buffer.alloc(row * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      raw.set(pixel(x, y), y * row + 1 + x * 4);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

/** Une scène : aplat opaque 4:5. */
export function fakeScenePng(color: readonly [number, number, number] = [122, 143, 107]) {
  return makePng(64, 80, () => [color[0], color[1], color[2], 255]);
}

/** Un détourage : disque opaque sur fond transparent (environ 21 % de pixels transparents). */
export function fakeCutoutPng() {
  return makePng(64, 64, (x, y) =>
    (x - 31.5) ** 2 + (y - 31.5) ** 2 <= 32 ** 2 ? [200, 60, 40, 255] : [0, 0, 0, 0],
  );
}

/** Une photo opaque (sans alpha utile) : un « détourage » qui n'en est pas un. */
export function fakeOpaquePng() {
  return makePng(64, 64, () => [200, 60, 40, 255]);
}
