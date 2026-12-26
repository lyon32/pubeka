// Les pages de `/visuels` sont rendues côté serveur : une fonction importée d'un fichier « use client » n'y est pas appelable
// (« Attempted to call canWriteVisuals() from the server but … is on the client »). Ce test lit les imports et l'aurait vu.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../app/console/(shell)/visuels');
const FEATURE = resolve(__dirname);

function pages(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return pages(full);
    return name === 'page.tsx' ? [full] : [];
  });
}

describe('pages de /visuels : frontière serveur / client', () => {
  const files = pages(ROOT);
  it('trouve les quatre pages', () => {
    expect(files.length).toBe(4);
  });
  for (const file of files) {
    it(`TR-PLT : ${file.slice(ROOT.length)} n'appelle côté serveur que des composants des fichiers « use client »`, () => {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(
        /import \{([^}]+)\} from '[^']*features\/generation\/([\w-]+)'/g,
      )) {
        const [, names, module] = match;
        const path = join(FEATURE, module ?? '');
        const text = existsSync(`${path}.tsx`)
          ? readFileSync(`${path}.tsx`, 'utf8')
          : readFileSync(`${path}.ts`, 'utf8');
        const target = text.startsWith("'use client'");
        if (!target) continue;
        for (const raw of (names ?? '').split(',')) {
          const name = raw.replace(/type\s+/, '').trim();
          if (name === '' || raw.trim().startsWith('type ')) continue;
          expect(name, `${name} vient d'un fichier client`).toMatch(/^[A-Z]/);
        }
      }
    });
  }
});
