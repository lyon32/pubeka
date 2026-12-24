// Stop et SubagentStop : pas de « fini » tant que format, types et tests du code modifié ne passent pas.
// Résultat gardé par empreinte du code : une réponse sans changement ne relance rien.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AGENTS, AGENTS_LECTURE, branche, estLance, git, lireEntree, racine } from './commun.mjs';

export const MAX_ESSAIS = 3;
const CODE = /\.(?:ts|tsx|mts|mjs|js|jsx)$/;
const FORMAT = /\.(?:ts|tsx|mts|mjs|js|jsx|json|css|yaml|yml)$/;
// Ils demandent une base ou un navigateur : lancés par l'agent et par la CI, pas ici.
const LOURD = /\.int\.test\.|\/e2e\//;

/** Dossier du paquet (celui du package.json le plus proche), « . » pour la racine. */
export function paquetDe(rel, aPackage) {
  let d = path.posix.dirname(rel);
  while (d !== '.' && !aPackage(d)) d = path.posix.dirname(d);
  return d;
}

export function relaisManquant(agent, message) {
  return AGENTS.includes(agent) && !/passe à\s*(?:\*\*)?\s*:/i.test(message ?? '');
}

function fichiersModifies(root, base) {
  const suivis = git(root, 'diff', '--name-only', '--diff-filter=ACMR', base) ?? '';
  const nouveaux = git(root, 'ls-files', '--others', '--exclude-standard') ?? '';
  return [...new Set(`${suivis}\n${nouveaux}`.split('\n').filter(Boolean))].filter((f) =>
    existsSync(path.join(root, f)),
  );
}

function empreinte(root, fichiers) {
  const h = createHash('sha256').update(git(root, 'rev-parse', 'HEAD') ?? '');
  for (const f of fichiers) h.update(f).update(readFileSync(path.join(root, f)));
  return h.digest('hex');
}

function lancer(root, cwd, args, timeout) {
  const env = { ...process.env, CI: '1', NO_COLOR: '1', TURBO_TELEMETRY_DISABLED: '1' };
  // Sous Windows, le pnpm par défaut du poste peut être cassé (docs/equipe-agents.md §9).
  if (process.platform === 'win32' && process.env.APPDATA !== undefined) {
    const cle = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    env[cle] = `${path.join(process.env.APPDATA, 'npm')};${env[cle]}`;
  }
  const r = spawnSync(process.execPath, args, {
    cwd: path.join(root, cwd),
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error?.code === 'ETIMEDOUT') return { etat: 'delai' };
  const sortie = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  return r.status === 0 ? { etat: 'vert' } : { etat: 'rouge', sortie: sortie.slice(-2500) };
}

export function verifier(root, base) {
  const fichiers = fichiersModifies(root, base);
  const bin = (p) => path.join(root, 'node_modules', p);
  const etapes = [];
  const format = fichiers.filter((f) => FORMAT.test(f));
  if (format.length > 0)
    etapes.push(['format', '.', [bin('prettier/bin/prettier.cjs'), '--check', '--ignore-unknown', ...format], 60_000]);
  const code = fichiers.filter((f) => CODE.test(f) && !f.startsWith('.claude/'));
  if (code.length > 0) {
    etapes.push(['types', '.', [bin('turbo/bin/turbo'), 'run', 'typecheck', `--filter=...[${base}]`, '--output-logs=errors-only'], 240_000]);
    const parPaquet = Map.groupBy(
      code.filter((f) => !LOURD.test(f)),
      (f) => paquetDe(f, (d) => existsSync(path.join(root, d, 'package.json'))),
    );
    for (const [paquet, liste] of parPaquet) {
      const vitest = path.join(root, paquet, 'node_modules/vitest/vitest.mjs');
      if (paquet !== '.' && existsSync(vitest))
        etapes.push([
          `tests ${paquet}`,
          paquet,
          [vitest, 'related', '--run', '--passWithNoTests', '--reporter=dot', ...liste.map((f) => path.posix.relative(paquet, f))],
          240_000,
        ]);
    }
  }
  const nonFaits = [];
  // Le hook entier est arrêté à 600 s (settings.json) : garder de quoi répondre.
  const fin = Date.now() + 540_000;
  for (const [nom, cwd, args, timeout] of etapes) {
    const reste = Math.min(timeout, fin - Date.now());
    const r = reste > 5_000 ? lancer(root, cwd, args, reste) : { etat: 'delai' };
    if (r.etat === 'rouge') return { rouge: nom, sortie: r.sortie };
    if (r.etat === 'delai') nonFaits.push(nom);
  }
  return { rouge: null, nonFaits };
}

/** Bloque, sauf au 3e essai sur le même problème : on rend alors la main (docs/dev-agentique.md §2). */
function bloquer(memoire, ecrire, cle, raison) {
  const essais = (memoire.essais?.[cle] ?? 0) + 1;
  ecrire({ ...memoire, essais: { ...memoire.essais, [cle]: essais } });
  process.stdout.write(
    JSON.stringify(
      essais > MAX_ESSAIS
        ? { systemMessage: `Contrôle de fin toujours rouge après ${MAX_ESSAIS} essais : travail NON vérifié.` }
        : { decision: 'block', reason: `${raison}\n(essai ${essais}/${MAX_ESSAIS} ; ensuite, arrête-toi et explique le blocage)` },
    ),
  );
}

if (estLance(import.meta.url)) {
  const e = lireEntree();
  const root = racine(e.cwd ?? process.cwd());
  const nomBranche = root === null ? '' : branche(root);
  const dossierGit = root === null ? null : git(root, 'rev-parse', '--absolute-git-dir');
  if (dossierGit !== null) {
    const chemin = path.join(dossierGit, 'pubeka-controle.json');
    let memoire = {};
    try {
      memoire = JSON.parse(readFileSync(chemin, 'utf8'));
    } catch {
      // Premier contrôle de ce dossier.
    }
    const ecrire = (m) => writeFileSync(chemin, JSON.stringify(m));
    const qui = e.agent_id ?? e.session_id ?? 'principal';
    const agent = e.hook_event_name === 'SubagentStop' ? e.agent_type : undefined;

    // `main` et les têtes détachées portent les fichiers locaux de la personne : on n'y touche pas.
    const surBranche = nomBranche !== '' && nomBranche !== 'main';
    const concerne = agent === undefined || (AGENTS.includes(agent) && !AGENTS_LECTURE.includes(agent));
    const mergeBase = git(root, 'merge-base', 'origin/main', 'HEAD');
    let bloque = false;
    if (surBranche && concerne && mergeBase === null)
      process.stdout.write(JSON.stringify({ systemMessage: 'Contrôle de fin NON fait : `origin/main` introuvable (git fetch).' }));
    if (surBranche && concerne && mergeBase !== null) {
      const fichiers = fichiersModifies(root, mergeBase);
      const trace = empreinte(root, fichiers);
      const aControler = fichiers.some((f) => FORMAT.test(f));
      if (aControler && memoire.verte !== trace) {
        const pret = existsSync(path.join(root, 'node_modules/turbo/bin/turbo'));
        const r = pret
          ? verifier(root, mergeBase)
          : { rouge: 'dépendances', sortie: 'node_modules absent : lance `pnpm install --frozen-lockfile`.' };
        if (r.rouge === null) {
          // Un contrôle non fait n'est jamais enregistré comme vert.
          memoire = r.nonFaits.length > 0 ? { ...memoire, verte: undefined } : { verte: trace, essais: {} };
          ecrire(memoire);
          if (r.nonFaits.length > 0)
            process.stdout.write(JSON.stringify({ systemMessage: `Contrôle trop long, NON fait : ${r.nonFaits.join(', ')}.` }));
        } else {
          bloque = true;
          bloquer(memoire, ecrire, `${qui}:${r.rouge}`, `Contrôle « ${r.rouge} » en échec : corrige la cause, sans désactiver de test.\n${r.sortie}`);
        }
      }
    }
    if (!bloque && agent !== undefined && relaisManquant(agent, e.last_assistant_message))
      bloquer(memoire, ecrire, `${qui}:relais`, 'Ton compte-rendu doit suivre le modèle de ta fiche et finir par « Passe à : <agent> — <ce qu’il doit faire> ».');
  }
}
