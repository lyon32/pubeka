---
name: unslop-inspiration
description: Méthode pour retirer le look « généré par IA » d'un écran Pubeka (audit du slop, direction, passes). Inspiré de heydamir/unslop. À charger avec frontend-design.
---
# Unslop : s'inspirer, pas copier
Source : https://github.com/heydamir/unslop · Licence : CC BY 4.0 (attribution à Damir Sokolovsky). Ce fichier est un résumé personnel ; le texte de la compétence d'origine n'est pas repris. Pour l'utiliser telle quelle, l'installer depuis `skills/unslop` du dépôt en citant l'auteur.

## Méthode retenue
1. Audit d'abord : lister les signes de slop et où ils vivent (dégradés violets, lueurs, libellés en emoji, textes criards, espacements inégaux).
2. Direction tirée du produit Pubeka (Afrique, Mobile Money, FCFA, clarté), pas d'un style à la mode.
3. Passes dans l'ordre : espacement, couleur (jetons existants seulement), icônes, textes, typographie, mise en page, détails, visuels, mouvement.
4. Montrer le produit plutôt qu'une forme abstraite brillante.
5. Écran déjà bon : le dire et proposer de petits raffinements.

Pour S08, S09, S32. Tout texte passe par `t()` (FR et EN).

## Interdits communs
- Couleurs figées : ne jamais modifier ni ajouter de couleur (jetons de `docs/design/DESIGN-SYSTEM.md` et `packages/ui`). Besoin réel : le dire à la personne, attendre sa décision.
- Éviter le look « généré par IA » (mémoire `design-eviter-look-ia`) : pas de bento, pas de néon ni de lueurs, pas de dégradé violet, pas d'Inter ni de Geist, pas de trois cartes de prix identiques, pas d'emoji en guise d'icône.
- S'inspirer sans copier : comprendre le principe, réécrire avec les jetons Pubeka ; jamais de copier-coller brut.
- Tester en responsive : téléphone 390 px, tablette 768 px, ordinateur 1280 px, clair et sombre, sans défilement horizontal.
