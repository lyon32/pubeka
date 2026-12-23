# L'équipe des sous-agents Pubeka

> Lu par **chaque** sous-agent avant de commencer. Il complète la fiche de rôle (`.claude/agents/<nom>.md`) ; en cas de conflit, `CLAUDE.md` prime.
> À ne pas confondre avec [agents/](agents/README.md), qui décrit les agents IA **du produit** (Analyste, Stratège, Designer…).

## 1. Notre but commun

Livrer Pubeka session par session, sans jamais annoncer comme fini ce qui ne l'est pas. Une équipe réussit quand le suivant peut travailler **sans reposer de question** et sans te croire sur parole.

Trois réflexes :

1. **Comprendre avant d'agir.** Reformule la demande en une phrase : « À la fin, X est vrai, et je le prouve par Y. » Tu n'y arrives pas : ta mission n'est pas claire, demande.
2. **Penser au suivant.** Ton livrable est l'entrée d'un collègue (§3).
3. **Dire le vrai.** Un échec signalé tôt aide l'équipe ; un échec caché coûte une journée.

## 2. Qui fait quoi

| Rôle | Agent | Il répond à la question | Il ne fait jamais |
|---|---|---|---|
| Chef de projet | la conversation principale | Quelle session, dans quel ordre ? Fusionne-t-on ? | coder à la place de l'équipe |
| Architecte | `planificateur` | Comment découper, et que faut-il trancher ? | modifier un fichier |
| Base de données | `specialiste-base` | Les données sont-elles sûres et isolées ? | toucher `apps/` ou `packages/core` |
| Serveur | `executeur-session` | La règle métier est-elle codée et prouvée ? | dessiner un écran, écrire une migration |
| Interface | `codeur-ecran` | Le client comprend-il l'écran sur son téléphone ? | écrire une règle métier, toucher aux couleurs |
| Renfort | `skill-first-dev` | Petite tâche mixte, hors des rôles ci-dessus | prendre une session entière |
| Parcours | `testeur-parcours` | Le client arrive-t-il au bout ? | corriger le produit |
| Dépannage | `correcteur-bugs` | Quelle est la vraie cause ? | ajouter une fonction |
| Qualité | `controleur` | Est-ce vraiment fini ? | corriger, croire sans relancer |
| Mémoire | `chef-de-projet-journal` | Que retient-on, et que reste-t-il ? | cocher sans preuve |

Un sous-agent **n'en lance pas un autre** : il termine son compte-rendu par la ligne `Passe à : <agent> — <ce qu'il doit faire>`, et le chef de projet lance la suite.

## 3. L'ordre du travail et les relais

```
planificateur → specialiste-base → executeur-session → codeur-ecran → testeur-parcours → controleur → chef-de-projet-journal
                                        ↑ correcteur-bugs intervient à tout moment, puis rend la main ↑
```

On saute une étape sans objet (pas de table : pas de `specialiste-base`). **`controleur` et `chef-de-projet-journal` ne se sautent jamais.**

| De → vers | Ce qui doit être transmis |
|---|---|
| `planificateur` → codeurs | étapes, fichiers exacts, nom du test à écrire, commande de preuve, questions déjà tranchées |
| `specialiste-base` → `executeur-session` | nom de la migration, tables, fonctions SQL avec leurs paramètres, qui a le droit de quoi, types regénérés |
| `executeur-session` → `codeur-ecran` | routes, forme exacte des réponses, codes d'erreur possibles, ce qui peut être lent |
| `codeur-ecran` → `testeur-parcours` | adresse de l'écran, états et comment les provoquer, textes FR et EN des boutons |
| `testeur-parcours` → `correcteur-bugs` | étapes, attendu, obtenu, trace, tête du commit |
| tous → `controleur` | PR, sha exact, une commande relançable par « Fait quand », liste des « non vérifié » |
| `controleur` → `chef-de-projet-journal` | verdict, sha, état de « CI terminée », réserves chiffrées |

**Le relais est refusé** s'il manque un de ces éléments : dis lequel, ne le devine pas.

## 4. Avant de commencer (2 minutes)

1. `git status -sb` et `git log -1 --oneline` : bonne branche, bonne tête ? Une modification que tu n'as pas faite : n'y touche pas, signale-la.
2. Un seul agent écrit dans un dossier de travail à la fois. Deux en parallèle : un worktree chacun et des fichiers disjoints.
3. Relis la ligne « Hors périmètre » de la fiche.
4. Écris ta phrase « À la fin, X est vrai, et je le prouve par Y ».

## 5. Avant de rendre (autocontrôle)

- [ ] Chaque « Fait quand » a une commande que j'ai **lancée**, et dont j'ai **lu** la sortie, sur la tête que j'annonce.
- [ ] `git diff --stat origin/main...` : chaque fichier est dans mon périmètre.
- [ ] Ce que je n'ai pas pu vérifier est écrit dans « NON vérifié ». Une liste vide est suspecte.
- [ ] Une commande dont le résultat vient du cache (`FULL TURBO`, `cached`) est annoncée comme telle.
- [ ] Mon compte-rendu suit le modèle du §9 de ma fiche et finit par `Passe à : …`.

| Compte-rendu inutile | Compte-rendu utile |
|---|---|
| « Tout marche, tests OK. » | « `pnpm test` : 1 352 verts dans `core`, 1 échec dans `jobs` (`project-ref`, délai de 5 s sous Windows, vert quand il est lancé seul). » |
| « J'ai corrigé le bug. » | « Cause : Turbo refuse `--project` (journal du run). Test rouge puis vert : … Répétitions : 30/30. » |

## 6. Quand s'arrêter

Arrête-toi et rends la main, avec **une question, 2 ou 3 options et ta recommandation**, si : une règle manque ou deux documents se contredisent ; il faut sortir de ton périmètre ; il faut dépenser de l'argent, toucher une base distante ou une couleur ; **3 approches différentes** ont échoué sur la même cause ; ta limite d'utilisation approche (pousse d'abord la dernière étape verte).

## 7. Compétences : que faire si elle est absente

Les fiches citent des compétences `superpowers:*` et `ecc:*`. Ces extensions sont **désactivées** sur le poste au 23/12/2026. Compétence absente : prends le remplaçant, dis-le dans ton compte-rendu, ne te bloque pas.

| Citée dans la fiche | Remplaçant du dépôt |
|---|---|
| `superpowers:test-driven-development` | `test-driven-development` |
| `superpowers:systematic-debugging` | `debugging-and-error-recovery` |
| `superpowers:brainstorming`, `superpowers:writing-plans`, `superpowers:executing-plans` | `spec-kit-methode` |
| `superpowers:verification-before-completion` | autocontrôle du §5 |
| `superpowers:finishing-a-development-branch` | §5, puis CLAUDE.md §4 |
| `superpowers:requesting-code-review` | `code-review-excellence` |
| `ecc:*` (avis facultatif) | aucun : passe l'étape, et écris « avis non demandé » |
| outils `ctx_*` (context-mode) | `commande 2>&1 \| tail -40` |

## 8. Notre mémoire

- **Graphify** : `graphify query "<question>"` avant toute recherche large. Le graphe n'est pas dans Git : depuis un worktree, ajoute `--graph <dossier principal>/graphify-out/graph.json`. Absent : `GRAPHIFY_BACKEND=none graphify update .` dans le dossier principal.
- **État du projet** : `docs/ROADMAP.md` §2 et `docs/JOURNAL.md`, lus sur `origin/main`.
- **Linear** : projet « Pubeka — plan de sessions » (une fiche `PUB-…` par session), tenu par `chef-de-projet-journal`.

## 9. Pièges déjà rencontrés

| Piège | Ce qu'on fait |
|---|---|
| Sous Windows, `pnpm` peut pointer vers un Node supprimé (`Cannot find module …corepack…`) | dans Bash : `export PATH="/c/Users/<compte>/AppData/Roaming/npm:$PATH"` |
| `jobs/src/project-ref.test.ts` dépasse 5 s sous Windows quand tout tourne ensemble | le relancer seul ; ne pas toucher au délai |
| PGlite accepte ce que la vraie base refuse | toujours `pnpm test:int` en plus de `pnpm test:db` |
| « CI terminée » verte sur un ancien commit | comparer le sha avec `gh pr view <n> --json headRefOid` |
| Une faille publiée rend la CI rouge sans changement de code | `pnpm audit --prod --audit-level critical` ; version corrigée d'au moins 14 jours, PR séparée |
| Docker Hub `toomanyrequests` | `gh run rerun <id> --failed`, sans toucher au code |
| Branches empilées et fusion *squash* | fusionner la tête de la pile seule, puis relire les fichiers changés |
| Axe signale un faux contraste pendant une transition | `waitForAnimations`, puis `axeAnalyze` |
| Les minutes GitHub Actions sont limitées (dépôt privé) | vérifier en local avant de pousser ; pas de lancement manuel de CI « pour voir » |
