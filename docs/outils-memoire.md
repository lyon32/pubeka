# Outils de mémoire : Graphify et context-mode

Deux outils pour réduire les jetons consommés par les sessions Claude Code. Ils sont **locaux** : le code ne quitte pas la machine.

## Graphify (graphe de connaissance)

- Dépôt officiel : `Graphify-Labs/graphify` (Apache-2.0, paquet PyPI `graphifyy`). Version testée : 0.9.103.
- **Installation (une fois par poste)** : `uv tool install graphifyy`, puis dans le dépôt `graphify install --project` (déjà fait : `.claude/skills/graphify`, `.claude/settings.json` avec des hooks qui *conseillent* d'interroger le graphe avant de lire, et une section dans `CLAUDE.md`). Mode strict (bloque la première lecture brute) : `graphify install --project --strict`, non activé.
- **Générer / relancer** : `GRAPHIFY_BACKEND=none graphify update .` (analyse du code par AST, sans modèle d'IA, sans coût, sans clé). Les exclusions sont dans `.graphifyignore` (`node_modules`, `.next`, `supabase/.temp`, `docs/rapports`, verrous, builds). Durée : environ 3 à 4 minutes la première fois. À relancer après un gros changement ou un `git pull`.
- Sortie dans `graphify-out/` (`graph.json`, `GRAPH_REPORT.md`, `graph.html`) : **non versionnée** (`.gitignore`), car lourde (environ 11 Mo) et réécrite en entier à chaque build.
- Documents Markdown : le mode `GRAPHIFY_BACKEND=none` n'extrait que leur structure (titres). L'analyse sémantique des documents utiliserait un modèle (coût) : non fait.

**Usage par les agents** : pour une question sur le code, lancer d'abord `graphify query "<question>"`, `graphify path "<A>" "<B>"` ou `graphify explain "<concept>"`, puis ne lire que les lignes localisées. Ne pas ouvrir `GRAPH_REPORT.md` (85 Ko) sauf revue d'architecture. Les documents de `docs/` restent la source de vérité : le graphe localise, il ne remplace pas la lecture d'une exigence.

## context-mode (sortie des outils hors du contexte)

- Dépôt : `mksglu/context-mode` (licence ELv2, version 2.1.5 installée). Les sorties volumineuses (commandes, fichiers, pages) sont traitées dans un bac à sable local et indexées en SQLite (`~/.context-mode`) ; seul l'extrait demandé entre dans le contexte. Aucune télémétrie selon le README.
- **Installation** (portée projet, déjà déclarée dans `.claude/settings.json`) :
  `claude plugin marketplace add mksglu/context-mode --scope project` puis `claude plugin install context-mode@context-mode --scope project`. Vérifier : `claude plugin list`. Mise à jour : `claude plugin update context-mode@context-mode`.
- Prérequis du plugin : Node 24.15.0 ou plus (le poste a 24.13.1, voir ci-dessous) et Git Bash sous Windows.
- Redémarrer Claude Code (ou `/reload-plugins`) et accepter la confiance du plugin à la première ouverture du dépôt.

**Usage par les agents** : préférer les outils `ctx_*` du plugin aux lectures brutes pour tout ce qui produit beaucoup de texte (journaux de test, gros fichiers, pages web), et chercher dans l'index avant de relire.

## Limites connues

- Node du poste (24.13.1) inférieur au minimum annoncé (24.15.0) : mettre à jour Node si le plugin se plaint (`context-mode doctor`).
- Les hooks Graphify sont des conseils : un agent peut les ignorer.
