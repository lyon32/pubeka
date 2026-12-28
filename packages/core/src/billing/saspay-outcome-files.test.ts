import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fileOutcomeSource } from './saspay-outcome-files';

const dirs: string[] = [];
function dir(): string {
  const d = mkdtempSync(join(tmpdir(), 'pubeka-saspay-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('S25 P4 : source d’issues par fichier (PUBEKA_FAKE_SASPAY_DIR)', () => {
  it('lit <dossier>/<checkoutId>.json : issue et identifiant de transaction', () => {
    const d = dir();
    writeFileSync(join(d, 'fake_cs_ab_1.json'), '{"outcome":"success","transactionId":"tx_1"}');
    expect(fileOutcomeSource(d)('fake_cs_ab_1')).toMatchObject({
      outcome: 'success',
      transactionId: 'tx_1',
    });
  });

  it('fichier absent (ou dossier absent) : aucune issue', () => {
    const d = dir();
    expect(fileOutcomeSource(d)('fake_cs_ab_1')).toBeUndefined();
    expect(fileOutcomeSource(join(d, 'nexistepas'))('fake_cs_ab_1')).toBeUndefined();
  });

  it('la clé change quand le contenu change (nouvelle issue après un échec)', () => {
    const d = dir();
    const read = fileOutcomeSource(d);
    writeFileSync(join(d, 'c1.json'), '{"outcome":"failed"}');
    const first = read('c1');
    writeFileSync(join(d, 'c1.json'), '{"outcome":"success"}');
    expect(read('c1')?.key).not.toBe(first?.key);
  });

  it.each([
    ['JSON illisible', '{pas du json'],
    ['issue inconnue', '{"outcome":"paid"}'],
    ['champ en trop', '{"outcome":"success","amount":1}'],
    ['identifiant de transaction hors format', '{"outcome":"success","transactionId":"../x"}'],
  ])('fichier invalide (%s) : erreur claire', (_n, content) => {
    const d = dir();
    writeFileSync(join(d, 'c1.json'), content);
    expect(() => fileOutcomeSource(d)('c1')).toThrow(/PUBEKA_FAKE_SASPAY_DIR/);
  });

  it.each(['../secret', 'a/b', 'a\\b', '', 'x.json', 'a'.repeat(65)])(
    'identifiant de session hors format (%s) : refusé sans toucher au disque',
    (id) => {
      const d = dir();
      mkdirSync(join(d, 'a'));
      expect(() => fileOutcomeSource(d)(id)).toThrow(/identifiant/);
    },
  );
});
