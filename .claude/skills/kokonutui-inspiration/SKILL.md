---
name: kokonutui-inspiration
description: S'inspirer des interactions de Kokonut UI (boutons à confirmation, cartes, saisies) pour Pubeka, via le registre shadcn, sans copier-coller brut.
---
# Kokonut UI : inspiration
Source : https://github.com/kokonut-labs/kokonutui · Licence : MIT. Docs en texte : https://kokonutui.com/llms.txt. Les composants Pro (kokonutui.pro) sont payants : ne pas les reproduire.

- Registre shadcn : `https://kokonutui.com/r/{name}.json`. Pour consulter un composant, lire ce JSON ou sa page de docs. Installer (`npx shadcn@latest add @kokonutui/<nom>`) seulement en S08 ou S32.
- Utile pour l'application : confirmation d'une action sensible (publier, payer), saisie de montant, cartes de statut.
- Chaque composant importé : le réécrire avec les jetons Pubeka, retirer couleurs et animations décoratives, vérifier le clavier et `prefers-reduced-motion`.
- Ne pas modifier `components.json` : noté pour S08/S32.

## Interdits communs
- Couleurs figées : ne jamais modifier ni ajouter de couleur (jetons de `docs/design/DESIGN-SYSTEM.md` et `packages/ui`). Besoin réel : le dire à la personne, attendre sa décision.
- Éviter le look « généré par IA » (mémoire `design-eviter-look-ia`) : pas de bento, pas de néon ni de lueurs, pas de dégradé violet, pas d'Inter ni de Geist, pas de trois cartes de prix identiques, pas d'emoji en guise d'icône.
- S'inspirer sans copier : comprendre le principe, réécrire avec les jetons Pubeka ; jamais de copier-coller brut.
- Tester en responsive : téléphone 390 px, tablette 768 px, ordinateur 1280 px, clair et sombre, sans défilement horizontal.
