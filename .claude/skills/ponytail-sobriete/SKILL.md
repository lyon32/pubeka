---
name: ponytail-sobriete
description: Écrire le minimum de code nécessaire sans jamais retirer validation, sécurité ni accessibilité. Inspiré de DietrichGebert/ponytail. À charger avant d'écrire une fonction ou un composant.
---
# Sobriété du code : inspiré de Ponytail
Source : https://github.com/DietrichGebert/ponytail · Licence : MIT. Résumé personnel ; pour l'outil complet, l'installer depuis cette source officielle seulement.

- Avant d'écrire : chercher l'existant (composant `packages/ui`, fonction `core`, élément natif du navigateur). N'écrire que ce que la tâche exige. Comprendre le flux réel d'abord.
- Ne jamais couper : validation Zod aux frontières, `AppError`, vérification d'espace et de rôle, sécurité, accessibilité, `Idempotency-Key` sur les actions payantes.
- Toute logique avec branche, boucle, argent ou sécurité laisse un petit test.
- Fin de réponse : dire ce qui a été sauté ou non vérifié. En cas de doute, CLAUDE.md et `docs/` priment.
