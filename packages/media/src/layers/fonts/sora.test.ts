import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SORA_FONTS } from './sora';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

describe('police Sora embarquée', () => {
  it('la police embarquée a l’empreinte SHA-256 du .woff livré', () => {
    const files = ['latin-600', 'latin-800', 'latin-ext-600', 'latin-ext-800'];
    expect(SORA_FONTS).toHaveLength(4);
    for (const file of files) {
      const woff = readFileSync(new URL(`./sora-${file}-normal.woff`, import.meta.url));
      const embedded = SORA_FONTS.find(
        (font) =>
          font.weight === Number(file.slice(-3)) &&
          font.name === (file.startsWith('latin-ext') ? 'SoraExt' : 'Sora'),
      );
      expect(embedded, file).toBeDefined();
      expect(sha256(new Uint8Array(embedded?.data ?? new ArrayBuffer(0))), file).toBe(sha256(woff));
    }
  });

  it('la licence OFL est livrée à côté des polices', () => {
    const licence = readFileSync(new URL('./OFL-LICENSE.txt', import.meta.url), 'utf8');
    expect(licence).toContain('SIL Open Font License');
  });
});
