# Développement agentique de Pubeka

> Comment une session avance de l'objectif à la fusion, qui décide, et ce que la machine contrôle toute seule.
> Règles : [CLAUDE.md](../CLAUDE.md). Postes : [equipe-agents.md](equipe-agents.md). Sessions : [ROADMAP](ROADMAP.md).

## 1. La boucle d'une session

```
1 Objectif → 2 Plan → 3 Exécution → 4 Vérification → 5 Fusion et mémoire → session suivante
                          ↑                 │            (nouvelle conversation)
                          └── correction ───┘  3 tours au plus, puis question à la personne
```

| Étape | Qui | Terminé quand |
|---|---|---|
| 1. Objectif | chef de projet | `docs/suivi/SNN.md` créé, chaque « Fait quand » recopié |
| 2. Plan | `planificateur` | chaque « Fait quand » a une étape, un agent, une preuve ; 3 PR au plus |
| 3. Exécution | base → serveur → écran → parcours | chaque étape est verte, commitée et notée dans le suivi |
| 4. Vérification | `controleur` | verdict sur le sha exact, « CI terminée » verte |
| 5. Mémoire | `chef-de-projet-journal` | ROADMAP, JOURNAL, Linear et Obsidian d'accord |

Le chef de projet est la conversation principale. Il lance les agents, lit leurs relais et vérifie lui-même un point sensible avant de fusionner. Une étape sans objet se saute, sauf 4 et 5.

**Une petite tâche ne mobilise pas l'équipe** : question, texte, correction évidente, le chef de projet la fait seul.

## 2. Limites de la boucle

- **3 essais** sur la même cause pour un agent, **3 refus** du contrôleur pour la même raison : arrêt et question à la personne, avec 2 ou 3 options.
- Chaque agent a un nombre maximal d'actions (`maxTurns` dans sa fiche). Limite atteinte : le chef de projet lit le suivi, puis reprend l'agent ou redécoupe l'étape.
- Deux agents en parallèle : fichiers disjoints et un worktree chacun.

### Zéro erreur connue avant de continuer (règle de la personne, 25/12/2026)

Avant **chaque fusion**, et avant **d'ouvrir la session suivante**, le chef de projet lit les quatre points. Un seul rouge : on corrige d'abord, même si le défaut est ancien, minime ou hors de la PR.

1. **Tous** les contrôles de la PR sur sa tête exacte, pas seulement « CI terminée ».
2. Le dernier passage de « Contrôles planifiés » sur `main` (failles chaque jour, trois navigateurs le lundi).
3. La CI de `main` et le déploiement de préproduction.
4. Les « Suites notées » du suivi : chacune est corrigée, ou rattachée à une session précise de la feuille de route **avec l'accord de la personne**.

Origine : S21 et S22 ont été fusionnées alors que l'audit hebdomadaire signalait 120 failles, dont une critique.

## 3. Qui décide

| Le chef de projet seul | Accord de la personne, à chaque fois |
|---|---|
| créer les branches et les PR, fusionner **ses** PR quand « CI terminée » est verte et le contrôleur d'accord | argent réel, vrai Meta, vrai service payant |
| corriger la CI sans tricher | mise en production, base distante |
| passer à la session suivante | couleur, choix produit absent des documents, nouvelle dépendance sensible |
| laisser une session ⏳ et continuer | cocher ✅ une session en attente de preuve réelle : impossible sans cette preuve |

## 4. Outils : liste fermée

`.claude/hooks/outils-autorises.json` est la seule liste. Hors liste : refusé à un agent, soumis à accord dans la conversation principale. La personne peut toujours lancer une compétence avec `/nom`.

| Besoin | Outil |
|---|---|
| Comprendre le code | Graphify (`graphify query`), puis lecture ciblée |
| Code, CI, PR | `git`, `gh` |
| Suivi des sessions | Linear |
| Documentation d'une bibliothèque | Context7, puis le site officiel |
| Voir un écran | navigateur intégré, port 5173 |
| Notes de la personne | Obsidian (§6) |

Pourquoi : mesuré le 24/12/2026 sur 47 conversations, avant tout travail, la liste des compétences prenait en moyenne 62 000 caractères, celle des outils 47 000, celle des agents 27 000 et les consignes des serveurs MCP 20 000. Les compétences elles-mêmes n'avaient été appelées qu'une quinzaine de fois.

Effet mesuré dans une conversation de terminal : 246 outils avant, 30 après ; 325 compétences avant, une quarantaine visibles après.

`.claude/settings.json` masque donc les compétences hors liste (`skillOverrides`), coupe les extensions étrangères au projet (`enabledPlugins`) et refuse les serveurs MCP inutiles (`deniedMcpServers`). **Limite** : les connecteurs du compte Claude (Semrush, Vercel, Tally…) sont fournis par l'application ; ils se coupent dans le menu + → Connecteurs.

## 5. Contrôles automatiques

| Hook | Quand | Effet |
|---|---|---|
| `garde-commandes` | avant une commande | refuse push sur `main`, `--no-verify`, mise en production, fusion sans « CI terminée » verte ; demande l'accord pour une base distante |
| `garde-fichiers` | avant une écriture | refuse une migration déjà dans `main` et les fichiers générés ; couleurs et garde-fous : accord |
| `garde-outils` | avant une compétence ou un outil MCP | applique la liste fermée, 3 compétences au plus par agent |
| `verifie-fin` | quand Claude ou un agent veut finir | format, types et tests liés au code modifié ; exige la ligne « Passe à : ». Contrôle le dossier où l'agent a travaillé (lu dans son historique, car le `cwd` reçu est celui de la conversation principale) ; pour Claude, son dossier et ceux où il a écrit. 3 blocages au plus, puis « NON vérifié » |
| `reprise` | au début d'une conversation | affiche le suivi de la session de la branche |

Ils évitent les erreurs, ils ne remplacent ni la CI ni le contrôleur : une commande déguisée passerait. Un agent ne peut pas les modifier. Tests : `pnpm test:hooks`, lancés aussi par la CI. Référence : [hooks de Claude Code](https://code.claude.com/docs/en/hooks).

## 6. Mémoire

| Quoi | Où | Pour qui |
|---|---|---|
| Où en est la session en cours | `docs/suivi/SNN.md` ([modèle](suivi/MODELE.md)) | l'agent suivant, une nouvelle conversation |
| Ce qui est fini et prouvé | [ROADMAP §2](ROADMAP.md), [JOURNAL](JOURNAL.md) | tous |
| Carte du code | Graphify, dans le dossier principal | les agents |
| Résumé lisible | coffre Obsidian, `Documents/Obsidian Vault/Pubeka/Phase N/SNN - <titre>.md` | la personne |

Modèle de note Obsidian (25 lignes au plus, sans mot technique inutile) :

```
---
session: SNN
statut: terminée | en attente de preuve | en cours
date: AAAA-MM-JJ
tags: [pubeka, phase-N]
---
# SNN · <titre>
**En une phrase :** ce que le client peut faire maintenant.
## Fait
## Preuves
## Reste à faire
## Décisions
## Ce que j'attends de toi
```

## 7. Une conversation par session

1. Session fusionnée et mémoire à jour : le chef de projet ouvre lui-même la conversation suivante, avec le message de [ROADMAP §7](ROADMAP.md#7-message-de-lancement-dune-session).
2. La nouvelle conversation lit CLAUDE.md, la fiche et le suivi. **Pas** l'historique de l'ancienne.
3. L'application doit rester ouverte pour que l'enchaînement continue.

## 8. Est-ce que ça marche ?

À noter dans le journal à la fin de chaque session, et à comparer : durée entre l'ouverture et la dernière fusion, nombre de PR, nombre d'arrêts en attente de la personne, refus du contrôleur, durée de la CI.
