---
name: shadcn-ui-inspiration
description: Comment s'inspirer de shadcn/ui pour la bibliothèque de composants de Pubeka (code ouvert, composants possédés, registres). Complète la compétence shadcn du dépôt.
---
# shadcn/ui : principes
Source : https://github.com/shadcn-ui/ui · Licence : MIT (code réutilisable avec la mention de licence ; on l'adapte quand même aux jetons Pubeka).

- « Open code » : les composants sont copiés dans `packages/ui` et appartiennent à Pubeka ; on les adapte.
- Les registres (`registries` dans `components.json`) permettent d'installer par nom depuis d'autres sources.
- Commandes et options exactes : compétence `shadcn` du dépôt et https://ui.shadcn.com/docs (vérifier avant d'utiliser).
- Ne pas modifier `components.json` ici : S08 (composants) et S32 (site public) s'en chargent.

## Interdits communs
- Couleurs figées : ne jamais modifier ni ajouter de couleur (jetons de `docs/design/DESIGN-SYSTEM.md` et `packages/ui`). Besoin réel : le dire à la personne, attendre sa décision.
- Éviter le look « généré par IA » (mémoire `design-eviter-look-ia`) : pas de bento, pas de néon ni de lueurs, pas de dégradé violet, pas d'Inter ni de Geist, pas de trois cartes de prix identiques, pas d'emoji en guise d'icône.
- S'inspirer sans copier : comprendre le principe, réécrire avec les jetons Pubeka ; jamais de copier-coller brut.
- Tester en responsive : téléphone 390 px, tablette 768 px, ordinateur 1280 px, clair et sombre, sans défilement horizontal.
