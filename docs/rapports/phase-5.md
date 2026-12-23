# Rapport de phase 5 : vie de la campagne (S17 à S19b)

> 6 novembre 2026 · Sources : ROADMAP §2 et JOURNAL sur `main` (commit 34eaca9).

## État des sessions

| Session | État | Résumé |
|---|---|---|
| S17 · Statuts et statistiques | ✅ 24/10 (avec réserves) | Synchronisation des statuts (webhook puis relecture chez Meta), statistiques horaires, tableau de bord, page de campagne, pause/reprise/relance. Realtime non livré : interrogation toutes les 30 s. |
| S18 · Refus et Modérateur | ⏳ 26/10 | Code fusionné (#114, #116), non cochée : le banc réel du Modérateur sur `rejections.json` demande un vrai modèle, et les crédits OpenRouter manquent. |
| S19 · Lecture seule et accès | ✅ 26/10 | États `active` / `grace` (3 jours) / `locked`, migration 0021, `workspace_locked`, bandeaux et écran verrouillé. |
| S19b · Pause automatique en fin de grâce | ✅ 06/11 (avec réserves) | PR #121 : migration 0022, routes `pause-all` et `resume-all`, tâche `campaign.lock-pause`, reprise manuelle seulement. |
| S18b · Modifier une publicité lancée | À venir | Ajoutée au ROADMAP le 26/10 (budget, dates, textes, image). Après S18. |

## Réserves ouvertes

- **S18** : banc réel du Modérateur et qualité des explications non prouvés ; republication de bout en bout non prouvée contre le vrai Meta.
- **S19b** :
  1. captures 390 et 1280 px non jointes (le parcours `lock-pause.spec.ts` les produit, mais elles n'ont pas été conservées) ;
  2. jamais prouvé contre le vrai Meta (`getStatus` lit l'état de la première pub) ;
  3. variables d'environnement Trigger.dev non posées (👤) : aucune tâche planifiée ne tourne, la preuve « sur staging » reste ouverte et **S36 est bloqué** ;
  4. une passe reste verte si au moins une pause réussit malgré des échecs partiels (chaque échec est journalisé ; elle échoue si aucune pause ne réussit).
- **S17** : tâches de 15 min et horaire non vérifiées sans variables Trigger.dev ; fin de campagne par la date de Pubeka à valider sur une vraie campagne.

## Décision : suspension admin → pause des pubs (06/11/2026)

Suspendre un espace (`read_only` / `suspended`) met aussi ses publicités en pause chez Meta, avec la logique de S19b : pause automatique, jamais de reprise automatique, reprise manuelle par le client après la levée. Notée dans la fiche **S30** ; rien n'est implémenté. Preuve attendue : espace avec pubs actives suspendu, pubs en pause chez la fausse Meta, levée sans reprise.

## Incident : parcours instables en CI (PR #124)

- **Symptôme** : échec intermittent de `proposal.spec.ts` (« Coût estimé » absent après « Générer la proposition »), surtout sur tablette 768 en thème sombre.
- **Cause (prouvée)** : une course dans `useGenerateProposal`. La lecture de la liste des propositions part avant l'enregistrement et renvoie une liste vide ; si elle est encore en vol à la fin du flux, `invalidateQueries` ne relance rien et la liste vide devient définitive. Ce n'était ni l'hydratation, ni la clé d'idempotence, ni un état partagé.
- **Correctif** : dans `onSuccess`, `cancelQueries`, `setQueryData` (proposition reçue), puis `invalidateQueries`. Test écrit d'abord (rouge).
- **Preuves** : avant, 3 échecs sur 10 sous CPU limité x3 ; après, 0 sur 40 ; 36 passes consécutives sur tablette sombre.
- **Diagnostic durable** : `trace: 'retain-on-failure'` et téléversement des traces en artefact `traces-parcours` (l'ancienne étape visait un dossier inexistant).
- **Non vérifié** : plusieurs exécutions complètes de la CI sur le correctif.

## Autres points à surveiller

- Parcours critiques en CI : 30 à 39 min.
- `jobs/project-ref.test.ts` dépasse parfois 5 s sous charge.
- Pile de PR : fusionner la tête seule ou sans squash (conflits vus sur #114/#115/#116).
- Crédits OpenRouter à obtenir pour clore S14, S15 et S18 ensemble.
