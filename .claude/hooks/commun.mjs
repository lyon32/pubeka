// Fonctions partagées des hooks Pubeka (docs/dev-agentique.md). Aucune dépendance : Node seul.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/** Agents du dépôt : seuls ceux-ci suivent les règles de relais et de contrôle de fin. */
export const AGENTS_LECTURE = ['planificateur', 'controleur'];
export const AGENTS_ECRITURE = [
  'specialiste-base',
  'executeur-session',
  'codeur-ecran',
  'testeur-parcours',
  'correcteur-bugs',
  'skill-first-dev',
  'chef-de-projet-journal',
];
export const AGENTS = [...AGENTS_LECTURE, ...AGENTS_ECRITURE];

export function lireEntree() {
  try {
    return JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return {};
  }
}

export function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout.trim() : null;
}

export const racine = (cwd) => git(cwd, 'rev-parse', '--show-toplevel');
export const branche = (cwd) => git(cwd, 'branch', '--show-current') ?? '';

/** Chemin relatif à la racine du dépôt, avec des « / » ; null si le fichier est hors du dépôt. */
export function relatif(root, fichier) {
  const rel = path.relative(path.resolve(root), path.resolve(root, fichier)).replaceAll('\\', '/');
  return rel.startsWith('..') || path.isAbsolute(rel) ? null : rel;
}

export function decision(valeur, raison) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: valeur,
        permissionDecisionReason: raison,
      },
    }),
  );
}

/** Vrai si ce fichier est lancé directement (et non importé par un test). */
export const estLance = (url) =>
  process.argv[1] !== undefined &&
  decodeURIComponent(new URL(url).pathname).toLowerCase().endsWith(
    path.resolve(process.argv[1]).replaceAll('\\', '/').toLowerCase(),
  );
