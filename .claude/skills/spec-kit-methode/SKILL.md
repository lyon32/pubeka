---
name: spec-kit-methode
description: Méthode « spécification d'abord » inspirée de GitHub Spec Kit (MIT) : principes, spécification, plan, tâches, implémentation, convergence. À appeler pour cadrer une fonction floue ou vérifier qu'un livrable colle à sa spécification. Inspiration seulement : ne pas installer l'outil `specify`.
---
# Spec Kit : méthode (inspiration)

Source : https://github.com/github/spec-kit (licence MIT). On reprend la **méthode**, pas l'outil : les documents de Pubeka jouent déjà le rôle des fichiers de Spec Kit.

| Étape Spec Kit | Équivalent Pubeka |
|---|---|
| constitution (principes) | `CLAUDE.md` §2-3 + CONVENTIONS |
| specify (quoi, pourquoi) | fiche de session ROADMAP §3 + PRD + TRD (`TR-…`) |
| plan (comment) | `planificateur` (plan ≤ 40 lignes) + LLD |
| tasks (étapes) | étapes numérotées du plan, chacune avec test et commande de preuve |
| implement | `executeur-session` / `codeur-ecran` |
| converge (vérifier l'écart) | `controleur` : chaque « Fait quand » relancé ; recommencer jusqu'à zéro écart |

## Règles
1. Pas de code avant que le « quoi » soit écrit et sans ambiguïté. Ce qui manque devient une **question** à la personne, jamais une supposition.
2. Le plan cite les exigences (`TR-…`, `EC-…`) qu'il couvre.
3. Chaque tâche : fichier(s), test d'abord, commande de preuve.
4. Après l'implémentation : comparer livrable et spécification ligne par ligne ; boucle implémenter → vérifier jusqu'à « aucun écart ».
5. Ne jamais installer ni lancer `specify` ici (Python/uv hors du flux du projet).
