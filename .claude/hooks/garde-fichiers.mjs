// PreToolUse (Edit, Write, NotebookEdit) : protège migrations, fichiers générés, couleurs et garde-fous.
import path from 'node:path';
import { decision, estLance, git, lireEntree, racine, relatif } from './commun.mjs';

const GENERES = [
  /(^|\/)database\.types\.ts$/,
  /(^|\/)openapi\.d\.ts$/,
  /(^|\/)src\/generated\//,
  /^pnpm-lock\.yaml$/,
];
const COULEUR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|color-mix)\(|--(?:color|pubeka)-/i;

/** `rel` : chemin relatif au dépôt ; `texte` : ancien et nouveau contenu ; `existe(rel)` : déjà sur main. */
export function juger(rel, { texte = '', sousAgent = false, existe = () => false } = {}) {
  if (/^supabase\/migrations\/.+\.sql$/.test(rel) && existe(rel))
    return { valeur: 'deny', raison: `${rel} est déjà dans main : crée une NOUVELLE migration (CLAUDE.md §3).` };
  if (GENERES.some((g) => g.test(rel)))
    return { valeur: 'deny', raison: `${rel} est généré : lance la commande qui le produit (pnpm db:types, api:types, install).` };
  if (/^packages\/ui\/src\/styles\/.+\.css$/.test(rel) && COULEUR.test(texte))
    return sousAgent
      ? { valeur: 'deny', raison: 'Les couleurs sont figées : signale le besoin dans ton compte-rendu.' }
      : { valeur: 'ask', raison: 'Cette modification touche une couleur figée : accord de la personne requis.' };
  if (/^\.claude\/(?:hooks\/|settings)/.test(rel))
    return sousAgent
      ? { valeur: 'deny', raison: 'Un agent ne modifie pas ses propres garde-fous.' }
      : { valeur: 'ask', raison: 'Cette modification touche les garde-fous des agents : accord de la personne requis.' };
  return null;
}

if (estLance(import.meta.url)) {
  const entree = lireEntree();
  const t = entree.tool_input ?? {};
  const fichier = t.file_path ?? t.notebook_path;
  if (typeof fichier === 'string') {
    // Le fichier peut être dans un autre worktree que le dossier courant : partir de son dossier.
    const root = racine(path.dirname(fichier)) ?? racine(entree.cwd ?? process.cwd());
    const rel = root === null ? null : relatif(root, fichier);
    const verdict =
      rel === null
        ? null
        : juger(rel, {
            texte: [t.old_string, t.new_string, t.content].filter(Boolean).join('\n'),
            sousAgent: entree.agent_id !== undefined,
            existe: (r) => git(root, 'cat-file', '-e', `origin/main:${r}`) !== null,
          });
    if (verdict) decision(verdict.valeur, verdict.raison);
  }
}
