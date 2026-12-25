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

const CHEMIN = `("[^"]+"|'[^']+'|[^\\s;&|)]+)`;
const DEPLACEMENT = new RegExp(`(?:^|[;&|(\\n])[ \\t]*(?:cd|Set-Location)\\s+${CHEMIN}|\\bgit\\s+-C\\s+${CHEMIN}`, 'g');
/** Vrai si le texte ne contient que des réglages (`export A=1 B=2`). Dans le doute, faux : le dossier est alors contrôlé. */
const queDesReglages = (texte) =>
  texte.split(/[\s;&]+/).every((mot) => mot === '' || mot === 'export' || /^\w+=[^`(]*$/.test(mot));
/** Chemin écrit dans une commande : guillemets retirés, « /c/x » de Git Bash rendu à Windows. */
const lisible = (c) => {
  const net = c.replace(/^["']|["']$/g, '');
  return process.platform === 'win32' ? net.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:') : net;
};

/**
 * Dossiers de travail (worktrees de CE dépôt) où un historique montre du travail. `cwd` ne suffit pas : pour un sous-agent, Claude
 * Code donne celui de la conversation principale, même s'il a travaillé ailleurs avec `cd`.
 * `ecrits` : fichiers modifiés par un outil d'écriture, ou commit. `visites` : dossiers où une commande a tourné.
 */
export function dossiersDeTravail(historique, root) {
  const cle = (p) => {
    const c = path.resolve(p).replaceAll('\\', '/');
    return process.platform === 'win32' ? c.toLowerCase() : c;
  };
  const connus = (git(root, 'worktree', 'list', '--porcelain') ?? '')
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length).trim())
    .filter((d) => existsSync(d))
    // Le plus précis d'abord : un worktree peut être rangé dans le dépôt principal.
    .sort((a, b) => b.length - a.length);
  const dossierDe = (p) => connus.find((d) => cle(p) === cle(d) || cle(p).startsWith(`${cle(d)}/`));
  const ecrits = new Set();
  const visites = new Set();
  let lignes = [];
  try {
    lignes = readFileSync(historique, 'utf8').split('\n');
  } catch {
    // Historique absent : l'appelant garde le dossier courant.
  }
  for (const ligne of lignes) {
    if (!ligne.includes('"tool_use"')) continue;
    let entree;
    try {
      entree = JSON.parse(ligne);
    } catch {
      continue;
    }
    const contenu = entree.message?.content;
    for (const outil of Array.isArray(contenu) ? contenu : []) {
      if (outil.type !== 'tool_use') continue;
      const fichier = outil.input?.file_path ?? outil.input?.notebook_path;
      if (/^(?:Edit|Write|NotebookEdit)$/.test(outil.name) && typeof fichier === 'string') {
        const d = dossierDe(path.resolve(root, fichier));
        if (d !== undefined) ecrits.add(d);
      }
      const commande = outil.input?.command;
      if (!/^(?:Bash|PowerShell)$/.test(outil.name) || typeof commande !== 'string') continue;
      let ici = entree.cwd ?? root;
      // Ce qui précède le premier déplacement s'exécute dans le dossier de départ (les simples réglages ne comptent pas).
      const premier = commande.search(DEPLACEMENT);
      if (!queDesReglages(premier === -1 ? commande : commande.slice(0, premier))) {
        const d = dossierDe(ici);
        if (d !== undefined) visites.add(d);
      }
      for (const [, cd, gitC] of commande.matchAll(DEPLACEMENT)) {
        const cible = path.resolve(ici, lisible(cd ?? gitC));
        if (cd !== undefined) ici = cible;
        const d = dossierDe(cible);
        if (d !== undefined) (/\bgit\b[^;&|\n]*\bcommit\b/.test(commande) ? ecrits : visites).add(d);
      }
    }
  }
  return { ecrits: [...ecrits], visites: [...visites] };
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

export function verifier(root, base, fin) {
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
  return essais > MAX_ESSAIS
    ? { rouge: true, systemMessage: `Contrôle de fin toujours rouge après ${MAX_ESSAIS} essais : travail NON vérifié.` }
    : { rouge: true, decision: 'block', reason: `${raison}\n(essai ${essais}/${MAX_ESSAIS} ; ensuite, arrête-toi et explique le blocage)` };
}

/** Mémoire des contrôles d'un dossier, rangée dans son dossier git. */
function memoireDe(root) {
  const chemin = path.join(git(root, 'rev-parse', '--absolute-git-dir'), 'pubeka-controle.json');
  let memoire = {};
  try {
    memoire = JSON.parse(readFileSync(chemin, 'utf8'));
  } catch {
    // Premier contrôle de ce dossier.
  }
  return { memoire, ecrire: (m) => writeFileSync(chemin, JSON.stringify(m)) };
}

/** Contrôle un dossier ; null si tout est vert ou s'il n'y a rien à contrôler. */
function controler(root, qui, fin) {
  // `main` et les têtes détachées portent les fichiers locaux de la personne : on n'y touche pas.
  const nomBranche = branche(root);
  if (nomBranche === '' || nomBranche === 'main') return null;
  const mergeBase = git(root, 'merge-base', 'origin/main', 'HEAD');
  if (mergeBase === null) return { systemMessage: 'Contrôle de fin NON fait : `origin/main` introuvable (git fetch).' };
  const fichiers = fichiersModifies(root, mergeBase);
  const trace = empreinte(root, fichiers);
  const { memoire, ecrire } = memoireDe(root);
  if (!fichiers.some((f) => FORMAT.test(f)) || memoire.verte === trace) return null;
  const pret = existsSync(path.join(root, 'node_modules/turbo/bin/turbo'));
  const r = pret
    ? verifier(root, mergeBase, fin)
    : { rouge: 'dépendances', sortie: 'node_modules absent : lance `pnpm install --frozen-lockfile`.' };
  if (r.rouge !== null)
    return bloquer(memoire, ecrire, `${qui}:${r.rouge}`, `Contrôle « ${r.rouge} » en échec dans ${root} : corrige la cause, sans désactiver de test.\n${r.sortie}`);
  // Un contrôle non fait n'est jamais enregistré comme vert.
  ecrire(r.nonFaits.length > 0 ? { ...memoire, verte: undefined } : { verte: trace, essais: {} });
  return r.nonFaits.length > 0 ? { systemMessage: `Contrôle trop long, NON fait dans ${root} : ${r.nonFaits.join(', ')}.` } : null;
}

if (estLance(import.meta.url)) {
  const e = lireEntree();
  const root = racine(e.cwd ?? process.cwd());
  if (root !== null) {
    // Le hook entier est arrêté à 600 s (settings.json) : garder de quoi répondre, tous dossiers compris.
    const fin = Date.now() + 540_000;
    const qui = e.agent_id ?? e.session_id ?? 'principal';
    const agent = e.hook_event_name === 'SubagentStop' ? e.agent_type : undefined;
    const concerne = agent === undefined || (AGENTS.includes(agent) && !AGENTS_LECTURE.includes(agent));
    const reponses = [];
    if (concerne) {
      const { ecrits, visites } = dossiersDeTravail(agent === undefined ? e.transcript_path : e.agent_transcript_path, root);
      // Un agent répond de TOUS les dossiers où il est passé : une commande peut écrire sans que cela se voie (sed, script).
      // La conversation principale répond du sien et de ceux où elle a écrit : elle lit souvent ceux de ses agents.
      const siens = [...ecrits, ...visites];
      const dossiers = agent === undefined ? [root, ...ecrits] : siens.length > 0 ? siens : [root];
      const uniques = new Map(dossiers.map((d) => [path.resolve(d).toLowerCase(), d]));
      for (const d of uniques.values()) {
        const r = controler(d, qui, fin);
        if (r !== null) reponses.push(r);
        if (r?.decision === 'block') break;
      }
    }
    if (!reponses.some((r) => r.rouge) && agent !== undefined && relaisManquant(agent, e.last_assistant_message)) {
      const { memoire, ecrire } = memoireDe(root);
      reponses.push(bloquer(memoire, ecrire, `${qui}:relais`, 'Ton compte-rendu doit suivre le modèle de ta fiche et finir par « Passe à : <agent> — <ce qu’il doit faire> ».'));
    }
    const blocage = reponses.find((r) => r.decision === 'block');
    const messages = reponses.map((r) => r.systemMessage).filter(Boolean);
    if (reponses.length > 0)
      process.stdout.write(
        JSON.stringify({
          ...(blocage && { decision: 'block', reason: blocage.reason }),
          ...(messages.length > 0 && { systemMessage: messages.join('\n') }),
        }),
      );
  }
}
