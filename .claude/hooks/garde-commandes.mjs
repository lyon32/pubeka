// PreToolUse (Bash, PowerShell) : bloque les commandes interdites par CLAUDE.md §3.
// Filet contre une erreur d'agent, pas une barrière de sécurité : une commande déguisée passerait.
import { spawnSync } from 'node:child_process';
import { branche, decision, estLance, lireEntree } from './commun.mjs';

/** Retire les textes (heredocs, chaînes) : un message de commit peut citer une commande interdite. */
export function segments(commande) {
  return commande
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|\)|$)/g, ' $3 ')
    .replace(/@'[\s\S]*?\n'@|@"[\s\S]*?\n"@/g, ' TEXTE ')
    .replace(/'[^']*'/g, (t) => (/^'[\w./:@=+-]*'$/.test(t) ? t.slice(1, -1) : 'TEXTE'))
    .replace(/"(?:\\.|[^"\\])*"/g, (t) => (/^"[\w./:@=+-]*"$/.test(t) ? t.slice(1, -1) : 'TEXTE'))
    .replace(/\\\n/g, ' ')
    .split(/&&|\|\||[;|\n&(){}]/)
    .map((s) => s.trim().replace(/^(?:(?:\w+=\S*|command|env|then|do|else)\s+)+/, ''))
    .filter(Boolean);
}

const PROD = 'La mise en production est lancée par la personne (CLAUDE.md §3).';

/** Renvoie { valeur, raison } si la commande est refusée ou demande un accord, sinon null. */
export function juger(commande, { brancheCourante = '', ciVerte = () => true } = {}) {
  for (const s of segments(commande)) {
    const mots = s.split(/\s+/);
    // `git -C dossier push`, `git -c cle=valeur push` : retrouver la sous-commande.
    if (/^git(?:\.exe)?$/.test(mots[0])) {
      let i = 1;
      while (mots[i]?.startsWith('-')) i += /^-[cC]$/.test(mots[i]) ? 2 : 1;
      const sous = mots[i];
      const args = mots.slice(i + 1);
      if (args.includes('--no-verify') || (sous === 'commit' && args.some((a) => /^-[a-z]*n[a-z]*$/.test(a) && !a.startsWith('-m'))))
        return { valeur: 'deny', raison: '`--no-verify` est interdit : corrige ce que le contrôle signale (CLAUDE.md §3).' };
      if (sous === 'push') {
        if (args.includes('--all') || args.includes('--mirror'))
          return { valeur: 'deny', raison: '`--all` et `--mirror` poussent aussi `main` : pousse ta branche par son nom.' };
        const cibles = args.filter((a) => !a.startsWith('-')).slice(1);
        const versMain =
          cibles.some((c) => /^\+?(?:.*:)?(?:refs\/heads\/)?main$/.test(c)) ||
          (cibles.length === 0 && brancheCourante === 'main');
        if (versMain && !args.includes('--dry-run'))
          return { valeur: 'deny', raison: 'Jamais de push direct sur `main` : passe par une pull request.' };
      }
    }
    if (/^gh(?:\.exe)?\s+workflow\s+run\b.*\brelease(?:\.ya?ml)?\b/.test(s)) return { valeur: 'deny', raison: PROD };
    if (/^gh(?:\.exe)?\s+api\b.*\/pulls\/\d+\/merge\b/.test(s))
      return { valeur: 'deny', raison: 'Fusionne avec `gh pr merge`, qui vérifie la CI.' };
    if (/^gh(?:\.exe)?\s+api\b.*\/release\.ya?ml\/dispatches\b/.test(s)) return { valeur: 'deny', raison: PROD };
    if (/\bvercel\b.*(?:\s--prod\b|\s--target[ =]production\b|\spromote\b)/.test(s)) return { valeur: 'deny', raison: PROD };
    if (/\btrigger(?:\.dev)?(?:@\S+)?\s+deploy\b/.test(s) && !/--env[ =](?:staging|preview)\b/.test(s))
      return { valeur: 'deny', raison: `${PROD} Sans \`--env staging\`, Trigger.dev déploie en production.` };
    if (/\bsupabase\s+(?:db\s+push|migration\s+repair)\b/.test(s) && !/--local\b/.test(s))
      return { valeur: 'ask', raison: 'Cette commande modifie une base distante : accord de la personne requis.' };
    if (/^gh(?:\.exe)?\s+pr\s+merge\b/.test(s)) {
      if (/\s--(?:admin|auto)\b/.test(s))
        return { valeur: 'deny', raison: 'Fusion sans `--admin` ni `--auto` : la CI doit déjà être verte.' };
      const numero = s.match(/\smerge\s+(?:-\S+\s+)*(\S+)/)?.[1];
      const cible = numero === undefined || numero.startsWith('-') ? '' : numero;
      const depot = s.match(/\s(?:-R|--repo)[ =](\S+)/)?.[1];
      if (!ciVerte(cible, depot))
        return { valeur: 'deny', raison: '« CI terminée » n’est pas verte (ou illisible) sur la tête de cette PR : pas de fusion.' };
    }
  }
  return null;
}

function lireCi(cwd) {
  return (cible, depot) => {
    const args = ['pr', 'checks', ...(cible ? [cible] : []), ...(depot ? ['-R', depot] : []), '--json', 'name,state'];
    const r = spawnSync('gh', args, { cwd, encoding: 'utf8', timeout: 20_000 });
    try {
      return JSON.parse(r.stdout).some((c) => c.name === 'CI terminée' && c.state === 'SUCCESS');
    } catch {
      return false;
    }
  };
}

if (estLance(import.meta.url)) {
  const entree = lireEntree();
  const cwd = entree.cwd ?? process.cwd();
  const commande = entree.tool_input?.command ?? '';
  if (/git|gh|vercel|trigger|supabase/.test(commande)) {
    const verdict = juger(commande, { brancheCourante: branche(cwd), ciVerte: lireCi(cwd) });
    if (verdict) decision(verdict.valeur, verdict.raison);
  }
}
