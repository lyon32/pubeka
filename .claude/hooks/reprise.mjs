// SessionStart : rappelle où en est la session de la branche courante (docs/suivi/SNN.md).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { branche, estLance, git, lireEntree, racine } from './commun.mjs';

/** `feat/s18b-modifier` → `S18b` ; null si la branche n'est pas celle d'une session. */
export function sessionDe(nomBranche) {
  const m = nomBranche.match(/(?:^|\/)s(\d{2})([a-z]?)(?=-|$)/i);
  return m === null ? null : `S${m[1]}${m[2].toLowerCase()}`;
}

export const MAX = 3000;

if (estLance(import.meta.url)) {
  const root = racine(lireEntree().cwd ?? process.cwd());
  const session = root === null ? null : sessionDe(branche(root));
  if (session !== null) {
    const tete = git(root, 'log', '-1', '--oneline');
    let suivi;
    try {
      suivi = readFileSync(path.join(root, 'docs/suivi', `${session}.md`), 'utf8').slice(0, MAX);
    } catch {
      suivi = `Pas encore de docs/suivi/${session}.md : le créer depuis docs/suivi/MODELE.md avant de coder.`;
    }
    process.stdout.write(`Reprise de ${session} (tête ${tete}).\n${suivi}`);
  }
}
