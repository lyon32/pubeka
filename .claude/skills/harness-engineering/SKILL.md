---
name: harness-engineering
description: Repères pour fiabiliser les agents IA de Pubeka (contexte, garde-fous, évaluations, vérification). Inspiré de walkinglabs/awesome-harness-engineering pour concevoir sous-agents, CLAUDE.md et CI.
---
# Harness engineering : repères
Source : https://github.com/walkinglabs/awesome-harness-engineering (liste de liens) · Licence : CC0 1.0 (fichier LICENSE du dépôt ; l'API GitHub la signale « NOASSERTION »). Les ressources liées ont leurs propres licences.

- Contexte : peu de documents, ciblés (fiche de session et « Lire »), lus par grep. C'est le principe de `.claude/agents/`.
- Garde-fous : périmètre de fichiers par session (CLAUDE.md §5), interdits explicites, aucune relance automatique d'une action à effet d'argent.
- Vérification : « Fait quand » relancé par un contrôleur distinct de l'exécutant.
- Évaluations et traces : banc `bench/`, journal de décisions.
- Fichiers d'instructions : courts, pointant vers `docs/`.

Parcourir la liste par section pour une question précise ; ne pas la lire en entier.
