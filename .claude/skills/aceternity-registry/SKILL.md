---
name: aceternity-registry
description: Consulter le registre Aceternity UI (ui.aceternity.com/registry/{name}.json) via shadcn pour s'inspirer de sections et d'interactions du site public (S32). Jamais de copier-coller brut.
---
# Registre Aceternity : consultation
Source : https://ui.aceternity.com · registre `https://ui.aceternity.com/registry/{name}.json` (vérifié : renvoie un JSON `registry:ui` avec le code dans `files[].content`). Licence non vérifiée : relire le site avant tout usage ; les composants Pro sont payants, ne pas les reproduire.

1. Lire : `curl -s https://ui.aceternity.com/registry/<nom>.json` dans un dossier temporaire hors du dépôt. Comprendre la structure, les dépendances et l'interaction.
2. Installer (S32 seulement) : déclarer `"@aceternity": "https://ui.aceternity.com/registry/{name}.json"` dans `registries` de `components.json`, puis `npx shadcn@latest add @aceternity/<nom>`. Cette compétence ne modifie pas `components.json` : S08/S32 s'en chargent.
3. Réécrire avec les jetons Pubeka, `t()` FR/EN, accessibilité, `prefers-reduced-motion`. Animation lourde : compétences `gsap-*`.
4. Aucune dépendance sans version exacte publiée depuis au moins 14 jours.

Pour le site public (S32) ; l'application garde une interface sobre.

## Interdits communs
- Couleurs figées : ne jamais modifier ni ajouter de couleur (jetons de `docs/design/DESIGN-SYSTEM.md` et `packages/ui`). Besoin réel : le dire à la personne, attendre sa décision.
- Éviter le look « généré par IA » (mémoire `design-eviter-look-ia`) : pas de bento, pas de néon ni de lueurs, pas de dégradé violet, pas d'Inter ni de Geist, pas de trois cartes de prix identiques, pas d'emoji en guise d'icône.
- S'inspirer sans copier : comprendre le principe, réécrire avec les jetons Pubeka ; jamais de copier-coller brut.
- Tester en responsive : téléphone 390 px, tablette 768 px, ordinateur 1280 px, clair et sombre, sans défilement horizontal.
