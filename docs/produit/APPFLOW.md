# AppFlow — Parcours et écrans Pubeka

> Version 1 · 10 octobre 2026 · Décrit **chaque écran, chaque parcours, chaque état** (chargement, vide, erreur, limites) du site public, de l'application et de l'administration.
> Documents liés : [PRD](PRD.md) · [TRD](TRD.md) · [Plans et crédits](plans-et-credits.md) · [Architecture](../architecture/ARCHITECTURE.md) · [Design system](../design/DESIGN-SYSTEM.md) · [Prototype choix du modèle](../design/prototype-choix-modele.html).
> Conventions : `→` = action de l'utilisateur ; **[Bouton]** = libellé exact ; ⟶ = transition automatique ; ⚠ = cas limite. Le ton de l'interface **tutoie** l'utilisateur ; les pubs générées vouvoient par défaut (`ad_address`).

---

## 0. Sommaire
1. Carte des écrans et adresses
2. Navigation globale (ordinateur, téléphone), loader, langue
3. Visiteur : site public
4. Inscription, connexion, mot de passe
5. Première configuration (onboarding)
6. Connexion Meta et bilan de santé
7. Tableau de bord
8. Créer une campagne (parcours principal)
9. Choix du modèle et génération de visuels
10. Atelier visuels
11. Aperçu, publication et vie de la campagne
12. Refus de la plateforme (Modérateur)
13. Statistiques et Optimiseur
14. Réglages
15. Abonnement, paiement, crédits
16. Notifications
17. Aide et support
18. Parrainage
19. Fin d'abonnement, grâce, espace verrouillé, suppression du compte
20. Administration
21. États transverses (chargement, vide, erreurs)
22. Différences téléphone / ordinateur

---

## 1. Carte des écrans et adresses

### Site public — `pubeka.com/{fr|en}`
| Écran | Adresse |
|---|---|
| Accueil | `/fr` |
| Fonctionnement | `/fr/fonctionnement` |
| Tarifs | `/fr/tarifs` |
| Page pays | `/fr/pays/cameroun`, `/fr/pays/cote-divoire`, … |
| Guides d'aide (publics) | `/fr/aide`, `/fr/aide/{guide}` |
| Blog | `/fr/blog`, `/fr/blog/{article}` |
| Légal | `/fr/confidentialite`, `/fr/conditions`, `/fr/suppression-des-donnees` |

### Application — `app.pubeka.com`
| Écran | Adresse |
|---|---|
| Connexion / inscription | `/connexion`, `/inscription`, `/mot-de-passe-oublie` |
| Première configuration | `/bienvenue/{etape}` |
| Tableau de bord | `/` |
| Campagnes | `/campagnes`, `/campagnes/nouvelle`, `/campagnes/{id}` |
| Visuels (atelier) | `/visuels`, `/visuels/nouveau`, `/visuels/{id}` |
| Statistiques | `/statistiques` |
| Réglages | `/reglages/{profil|kit-de-marque|pages|comptes-meta|notifications|equipe|abonnement|mes-donnees}` |
| Crédits et paiement | `/abonnement` (la fenêtre d'achat de crédits s'ouvre dessus), `/abonnement/verification`, `/abonnement/preuve` (à venir, S26) |
| Support | `/support`, `/support/{ticket}` |
| Parrainage | `/parrainage` |
| Administration | `/{chemin-secret}/…` (404 pour tout non-administrateur) |

---

## 2. Navigation globale

### 2.1 Ordinateur (≥ 980 px)
```
┌──────────────┬─────────────────────────────────────────────────────┐
│ [Page ▾]     │ Fil d'Ariane                🔍 Rechercher   🔔  ◯ │
│              │                                                     │
│ MENU         │  Bandeau : Campagnes actives · Dépensé ce mois ·    │
│ ▣ Accueil    │            Crédits restants  (3 infos max)          │
│ ▢ Campagnes  │                                                     │
│ ▢ Visuels    │  Contenu de l'écran                                 │
│ ▢ Statistiques│                                                    │
│ COMPTE       │                                                     │
│ ▢ Abonnement │                                                     │
│ ▢ Réglages   │                                                     │
│ ▢ Aide       │                                                     │
│ [Passer à Pro]│                                         (💬 Aide)  │
│ [Awa N.  ⇥]  │                                                     │
└──────────────┴─────────────────────────────────────────────────────┘
```
- **Menu « Page »** en haut de la barre latérale :
  - **aucune Page** : « Connecter une Page » ; **une seule** : son nom, un clic ouvre ses réglages ; **plusieurs** : une Page affichée et une liste Pubeka (jamais celle du navigateur) pour permuter, avec « Gérer mes Pages » en bas (vrai lien, clavier et lecteur d'écran).
  - Changer de Page change tout de suite les résultats de l'Accueil **et** les campagnes de la liste, sans recharger ; cela ne met rien en pause et n'active rien. Le bandeau du haut suit la même Page (même lecture que la liste : il ne contredit jamais ce qui est dessous). Les brouillons sans Page restent visibles quelle que soit la Page. Une campagne ouverte par son lien s'affiche normalement, quelle que soit sa Page.
  - La dernière Page choisie est retenue sur l'appareil, par espace et par personne ; si elle n'est plus utilisable, une Page active s'affiche à la place, sans message. Si la mémoire de l'appareil est refusée, la première Page active s'affiche, rien n'est retenu.
  - Pages grisées et non choisissables : **« Hors de ta formule »** (limite atteinte), **« Page perdue chez Meta »**, **« Pas activée »** (inactive alors qu'il reste une place). Une Page perdue puis retrouvée après une reconnexion redevient normale mais **reste inactive** : on l'active (et on relance ses publicités) soi-même, depuis « Gérer mes Pages » puis « Changer de Page active ».
  - Pendant le chargement ou en cas d'erreur, jamais « Connecter une Page ». Accueil et liste vides pour la Page affichée : « Aucune campagne pour « {Page} » » (différent du « Crée ta première pub » d'un espace sans campagne). Création d'une campagne : la Page affichée est proposée d'office.
  - Ailleurs, la Page perdue reste visible, grisée et « Page perdue chez Meta » : « Choisis ce que tu gardes » (non cochable, jamais comptée), « Changer de Page active » et Réglages > Pages (avec « Reconnecter Meta »). Une écriture refusée parce que la Page est perdue (409 `page_lost`) dit « Cette Page n'est plus accessible chez Meta. Reconnecte Meta pour la récupérer. » et relit les Pages.
  - Une Page **sans droit de publicité** (EC-META-13) : inactive, elle est grisée « Tu n'as pas le droit de faire de la publicité avec cette Page » et ne s'active pas (409 `page_no_ads_right`) ; **active**, elle reste choisissable (ses chiffres restent visibles), la ligne le dit, rien n'est mis en pause, et seule sa prochaine publication est refusée (étape Publier : « Tu n'as pas le droit de faire de la publicité avec cette Page » + « Changer de Page active »). Droit inconnu : rien n'est dit ni bloqué. Ce n'est jamais la Page qui paie : le moyen de paiement est celui du **compte publicitaire**.
  - Bilan de connexion (EC-META-14, EC-META-15) : une lecture que Meta n'a pas pu donner est « Impossible de vérifier » (ni vert ni rouge, sans guide, jamais « manquant ») ; WhatsApp et Instagram sont ceux de **la Page**, relus pour chaque Page active ; un compte publicitaire personnel est « Compte personnel, sans portefeuille » (utilisable, pas une erreur).
- **Bandeau du haut** (PRD §10.1) : affiché **seulement si le compte a de l'activité** ; sinon remplacé par un appel à l'action.
- **Carte « Passer à Pro »** : visible pour Starter uniquement.
- **Carte utilisateur** en bas : nom, formule, menu (Réglages, Langue, Thème, **[Se déconnecter]**).
- **Bulle d'aide** (💬) en bas à droite sur tous les écrans de l'application.

### 2.2 Téléphone (< 980 px)
- Barre du haut : logo, 🔔, avatar.
- **Barre d'onglets en bas** : Accueil · Campagnes · Visuels · Compte.
- Bouton d'action principal **pleine largeur** en haut de l'écran d'accueil : **[Nouvelle campagne]**.
- Le menu « Page » passe dans l'onglet Compte, et se répète en tête de l'Accueil et de l'écran Campagnes (pour voir quelle Page l'écran montre).

### 2.3 Loader
- **Ouverture de l'application** (première page d'une session) : animation d'ouverture (3 s : le « p » du logo se dessine, puis le soulignement file sous « pubeka »), puis fondu.
- **Changement de page** : rien si la page arrive en moins de 300 ms ; sinon version courte en boucle (les deux blocs qui se dessinent) jusqu'à l'affichage.
- « Réduire les animations » activé : logo fixe, pas d'animation.

### 2.4 Langue et thème
- Langue de l'interface : menu utilisateur → **Français / English**. Le site public conserve l'adresse `/fr` ou `/en`.
- Thème : **Clair** (défaut) / **Sombre** / **Système**.

---

## 3. Visiteur : site public

### 3.1 Accueil `/fr`
1. Barre : logo · Fonctionnement · Tarifs · Aide · **[Se connecter]**.
2. Pastille « Nouveau » + annonce.
3. Titre : **« Tes pubs en ligne, prêtes en quelques clics. »**
4. Texte : « Colle le lien de ton site. Pubeka écrit la campagne, crée le visuel et la publie sur la plateforme de ton choix. Tu valides, c'est tout. »
5. **Champ héros** : `https://ta-boutique.com` + **[Créer ma pub]**.
6. Pastilles plateformes : Meta Ads (Disponible) · Google Ads (Bientôt) · TikTok Ads (Bientôt) · Et d'autres (À venir).
7. Liens « Pas de site ? **Envoie une photo** ou **décris ton business** ».
8. Capture de l'application, grille de fonctionnalités, liste « Le problème », tarifs, pied de page.

**Parcours du champ héros**
```
Colle un lien → [Créer ma pub]
   ⟶ lien gardé en mémoire de la session
   ⟶ /inscription (le lien est rappelé : « On analysera ta-boutique.com après ton inscription »)
   ⟶ après la première configuration : la création de campagne démarre avec ce lien déjà rempli
```
⚠ Lien invalide → message sous le champ : « Ce lien ne semble pas valide. Exemple : https://ta-boutique.com ».

### 3.2 Tarifs `/fr/tarifs`
- 3 cartes : Starter 5 000 XAF · **Pro 12 000 XAF (Recommandé, carte sombre)** · Business 25 000 XAF ; crédits, campagnes, Pages, membres, fonctions.
- Encadré « Crédits supplémentaires : 1 000 XAF le crédit ».
- Explication en 3 lignes : « 1 crédit = 1 image standard · une vidéo à partir de 2 crédits · le budget des pubs est payé directement à la plateforme ».
- FAQ : paiement Mobile Money, pas de prélèvement automatique, pas de remboursement, essai gratuit.
- **[Commencer l'essai gratuit]** → `/inscription`.

### 3.3 Pages pays, aide, blog
- Page pays : prix en monnaie locale, moyens de paiement du pays, TVA de la plateforme expliquée, **[Commencer l'essai gratuit]**.
- Guides publics : liste par catégorie (Payer ses pubs, Lier WhatsApp, Créer un pixel…), chaque guide finit par **[Essayer Pubeka]**.

---

## 4. Inscription, connexion, mot de passe

### 4.1 Inscription `/inscription`
```
[Continuer avec Google]   [Continuer avec Apple]
───────────── ou ─────────────
E-mail · Mot de passe (8 caractères min.) · [Créer mon compte]
☐ J'accepte les conditions d'utilisation et la politique de confidentialité (obligatoire)
```
- E-mail : envoi d'un **lien de confirmation** → écran « Vérifie ta boîte mail » (bouton **[Renvoyer le lien]** actif après 60 s).
- Google / Apple : compte créé directement.
- ⟶ `/bienvenue/pays`.

⚠ Cas limites :
| Situation | Message |
|---|---|
| E-mail déjà utilisé | « Un compte existe déjà avec cet e-mail. **Se connecter** » |
| Mot de passe trop court | « 8 caractères minimum. » |
| Lien de confirmation expiré | « Ce lien a expiré. **[Recevoir un nouveau lien]** » |
| Conditions non cochées | Bouton désactivé + « Accepte les conditions pour continuer. » |

### 4.2 Connexion `/connexion`
Google · Apple · e-mail + mot de passe · **[Mot de passe oublié ?]**.
⚠ 5 échecs d'affilée → connexion bloquée **15 minutes**, puis à nouveau possible + « Trop d'essais. Réessaie dans 15 minutes ou réinitialise ton mot de passe. »

### 4.2 bis Déconnexion pour inactivité
- **Après 10 minutes sans activité**, la session est fermée et l'utilisateur est renvoyé vers `/connexion`.
- **1 minute avant**, une fenêtre s'affiche : « Tu vas être déconnecté dans 60 s pour ta sécurité. **[Rester connecté]** ».
- Activité = clic, saisie, défilement, navigation. Une **génération ou une publication en cours n'est pas interrompue** : elle continue côté serveur et l'utilisateur est prévenu (notification + e-mail).
- Saisie en cours (brouillon de campagne) : enregistrée automatiquement avant la déconnexion, retrouvée à la reconnexion.
- Après reconnexion : retour à l'écran d'origine.

### 4.3 Mot de passe oublié
E-mail → lien de réinitialisation (valable 1 h) → nouveau mot de passe → connexion automatique.

---

## 5. Première configuration (onboarding)

Barre de progression « Étape X sur 5 ». Chaque étape a **[Continuer]** ; les étapes 4 et 5 ont aussi **[Plus tard]**.

| Étape | Écran | Contenu | Ce qui est enregistré |
|---|---|---|---|
| 1 | `/bienvenue/pays` | Pays (liste), ville, devise d'affichage (XAF/XOF, pré-remplie selon le pays) | `country_code`, `city`, `timezone`, `currency_display` |
| 2 | `/bienvenue/langue` | Langue de l'interface (FR/EN) | `ui_language` |
| 3 | `/bienvenue/essai` | « Ton essai gratuit commence : **1 campagne, 3 visuels, 7 jours**. Aucune carte demandée. » **[Commencer]** | abonnement `trialing`, crédits `trial` |
| 4 | `/bienvenue/meta` | Connexion Meta (voir §6) | connexion, Pages, comptes |
| 5 | `/bienvenue/marque` | Kit de marque : logo, couleurs, numéro WhatsApp, ton des pubs (vous/tu) | `brand_kits`, `pages.ad_address` |

⟶ Fin : si un lien a été saisi sur l'accueil → `/campagnes/nouvelle?source=lien` ; sinon → tableau de bord avec carte « Crée ta première pub ».

⚠ Essai déjà utilisé sur ce compte → l'étape 3 affiche « Ton essai a déjà été utilisé » + **[Choisir une formule]**.

---

## 6. Connexion Meta et bilan de santé

### 6.1 Connecter
```
Écran : « Connecte ton compte Meta »
Texte : ce que Pubeka pourra faire (créer et suivre tes campagnes) et ne fera jamais
        (publier sans ton accord, voir tes messages).
[Connecter mon compte Meta]  → fenêtre Facebook (Login for Business)
   → l'utilisateur choisit le portefeuille business, les Pages, les comptes publicitaires
   ⟶ retour Pubeka ⟶ bilan de santé
```
⚠ Fenêtre fermée ou permissions refusées → « La connexion n'a pas abouti. Sans accès à ton compte publicitaire, Pubeka ne peut pas publier. **[Réessayer]** ».

### 6.2 Choisir la Page active
- Liste des Pages ; la formule limite le nombre activable (1 / 3 / 10). Seul le **propriétaire** choisit les Pages actives (décision du 28/12/2026) ; l'éditeur règle la langue et le ton des pubs.
- **Le client change de Page active quand il veut** : bouton **[Changer de Page active]**, fenêtre avec cases à cocher (jamais plus que la formule), puis **[Confirmer le changement]**. Aucun verrou par mois (l'ancien texte « Tu pourras changer de Page le mois prochain… » n'existe plus). Pour chaque Page quittée, la fenêtre dit « N publicités de « nom » seront mises en pause » (ou « aucune publicité en cours »). Après confirmation, ces publicités sont mises en pause chez Meta (Meta d'abord et confirmé) ; **le client les relance lui-même** si la Page redevient active ; un message dit combien sont en pause et s'il en reste (« Pubeka continue, regarde leur état dans tes campagnes »).
- Espace au-dessus de la formule sans choix fait : bandeau « Tu as N Pages actives, ta formule en permet M. Choisis… » et **[Choisir mes Pages]** ; tant que ce n'est pas fait, aucune publication, modification ni reprise.
- **Limite connue** : une Page perdue chez Meta peut encore être choisie.
- Compte publicitaire : liste déroulante, changeable à tout moment (hors formule). **Choisi d'office une seule fois (décision du 29/12/2026)** : au premier branchement, si l'espace ne connaissait aucun compte et qu'un seul est utilisable. Ensuite Pubeka n'en prend **jamais** un autre : si le compte choisi disparaît chez Meta, aucun compte n'est actif, l'écran dit « Choisis ton compte publicitaire » (bilan de santé : « à choisir », jamais « prêt », même avec un seul compte) et la publication est bloquée jusqu'au choix du client. Après une déconnexion volontaire puis une reconnexion, l'espace connaît déjà un compte : le client choisit lui-même (une sélection dans la liste).

### 6.3 Bilan de santé (F1)
Liste verte / rouge, chaque ligne rouge a **[Comment faire]** qui ouvre le guide pas à pas (panneau latéral, ou plein écran sur téléphone) :

| Élément | Si rouge |
|---|---|
| Portefeuille business | Guide « Créer un portefeuille business » |
| Compte publicitaire | Guide « Créer un compte publicitaire » |
| Moyen de paiement Meta | Guide « Ajouter une carte ou des fonds prépayés » + lien **Keecash** pour une carte virtuelle |
| Page Facebook | Guide « Créer une Page » |
| Instagram lié | Facultatif · **[Ignorer]** possible |
| WhatsApp Business lié | **Fortement recommandé** (bandeau orange) |
| Pixel | Facultatif · guide par plateforme de site (Shopify, WordPress, Wix, sur mesure) |

**[Revérifier]** relance le bilan. **[Continuer quand même]** reste possible sauf si le compte publicitaire manque.

### 6.4 Expiration du jeton
- J-7 : bandeau + notification + e-mail « Ta connexion Meta expire le JJ/MM. **[Renouveler en 1 clic]** ».
- Expiré : bandeau rouge sur tous les écrans, synchronisation des statistiques suspendue, publication bloquée jusqu'à reconnexion.

---

## 7. Tableau de bord `/`

### 7.1 Contenu (compte actif)
1. **« Bonjour Awa »** ou **« Bonsoir Awa »** (heure locale) + phrase d'état (« 2 campagnes en diffusion, 1 en vérification chez Meta »).
2. **[Nouvelle campagne]** (bouton principal).
3. Bandeau 3 chiffres : Campagnes actives · Dépensé ce mois (FCFA, $ dessous) · Crédits restants.
4. Graphique des résultats (barres hachurées, mois sélectionné en Lime) — sélecteur Semaine / Mois.
5. Carte **Optimiseur** (Pro, Business) : une suggestion à la fois, **[Appliquer]** / **[Ignorer]**.
6. Tableau des campagnes (nom, état, résultats, dépensé, coût par résultat) → clic = détail.

**Monnaie des montants.** **Règle d'affichage des montants (décision du 18/10/2026)** : la plupart des clients africains ouvrent leur compte publicitaire Meta en dollars, certains en euros ; un compte en naira, shilling kényan, livre égyptienne, rand ou dinar algérien (monnaies acceptées par Meta ET disponibles dans leur pays) est direct. Si la monnaie du compte publicitaire est la MÊME que la monnaie choisie dans Pubeka (celle du pays du client), les montants sont montrés tels quels ; sinon ils sont CONVERTIS avec les taux réels stockés (par le dollar, en entiers, arrondi au plus proche : `displayInClientCurrency`, `core/fx/convert-between.ts`) pour que le client comprenne ce qu'il dépense, avec le lien d'attribution du taux. L'euro est pris en charge (exposant ISO 4217 : 2) et son taux est rafraîchi avec ceux des pays actifs.

### 7.2 États
| État | Affichage |
|---|---|
| Aucune campagne | Illustration sobre + « Aucune campagne pour l'instant. Colle le lien de ton site pour créer ta première pub. » + champ lien + **[Créer ma pub]** |
| Meta non connecté | Carte « Connecte ton compte Meta pour publier » **[Connecter]** |
| Essai en cours | Bandeau « Essai : X jours restants · 1 campagne · 3 visuels » **[Choisir une formule]** |
| Grâce (paiement en retard) | Bandeau orange « Ton abonnement a expiré le JJ/MM. Il te reste X jours pour renouveler. **[Payer]** » |
| Lecture seule (administration) ou grâce | Bandeau (voir §19) |
| Maintenance | Page dédiée avec le message de l'administrateur |

---

## 8. Créer une campagne `/campagnes/nouvelle`

Assistant en **une colonne** (max 640 px), avec aperçu à droite sur grand écran. Étapes indiquées en haut : **Sources → Questions → Proposition → Visuel → Aperçu → Publier**. **[Retour]** à chaque étape ; brouillon enregistré automatiquement.

### 8.0 Vérifications à l'entrée
| Condition | Écran affiché à la place |
|---|---|
| Meta non connecté | « Connecte ton compte Meta pour publier. » **[Connecter]** (on peut quand même préparer la campagne : **[Préparer sans publier]**) |
| Quota de campagnes atteint | « Tu as publié tes X campagnes de ce mois. » **[Passer à Pro]** · **[Préparer quand même]** (publication bloquée) |
| Verrouillé | Écran bloqué unique (voir §19.2) |

### 8.1 Étape « Sources »
```
Plateforme : (●) Meta Ads   ( ) Google Ads — Bientôt   ( ) TikTok Ads — Bientôt
Page : [Ma Boutique Akwa ▾]

Qu'as-tu sous la main ?
[🔗 Lien de site]  [📷 Photo du produit]  [📝 Publication]  [📄 Document PDF/Word]  [✍ Description]
(plusieurs choix possibles)

Ce que tu veux comme pub (facultatif) : [                         ]
[Analyser]
```
- Lien : champ URL. Photo : jusqu'à 10 images (10 Mo chacune). Document : PDF/Word 20 Mo. Publication : lien Facebook/Instagram/X ou capture.
- **[Analyser]** ⟶ écran d'attente « Je lis ton site… » (étapes cochées : lecture → compréhension → questions) ⟶ Analyste.

⚠ Cas limites :
| Situation | Comportement |
|---|---|
| Site illisible (protégé, vide) | Lecture interne → Jina en secours → si échec : « Je n'arrive pas à lire ce site. Ajoute une description ou une photo. » |
| Fichier trop lourd / mauvais format | « Ce fichier dépasse 10 Mo » / « Formats acceptés : JPG, PNG, WEBP, PDF, DOCX » |
| **Produit illégal évident** (drogue, armes, contrefaçon, médicaments sans ordonnance, arnaque) | Arrêt : « Pubeka ne peut pas créer de publicité pour ce produit : il est interdit par la loi et par les plateformes. » Aucun crédit, aucun quota consommé |
| Instruction cachée dans le site (injection) | Ignorée silencieusement, enregistrée pour l'administration |

### 8.2 Étape « Questions »
- 3 à 5 questions de l'Analyste, une par carte, champ adapté (téléphone, choix, lieu, nombre, texte).
- Chaque question affiche son « Pourquoi ? » en petit.
- Réponses pré-remplies si connues (kit de marque).
- **[Générer la proposition]**.

### 8.3 Étape « Proposition »
Affichage **progressif** (les champs se remplissent pendant l'écriture du Stratège). Bloc empilé :
```
┌───────────────── Proposition 1 · par l'IA ─────────── [Modifier] ┐
│ Objectif : Messages WhatsApp       (pourquoi : …)                │
│ Zone : Douala · 10 km              Budget : 3 000 FCFA/jour       │
│ Dates : 11 → 17 oct.               Ciblage : automatique (Advantage+) │
│ Texte : « … »  Titre : « … »  Bouton : Écrivez-nous sur WhatsApp  │
│ Coût : 21 000 FCFA · ≈ 35,00 $                                    │
└──────────────────────────────────────────────────────────────────┘
[Autre proposition]   [Continuer]
```
- **Coût** : budget par jour × nombre de jours (début et fin compris), **sans TVA** (TVA retirée pour le moment (décision du 17/10/2026), à réactiver sur décision). L'exemple ci-dessus suppose 7 jours à 3 000 FCFA par jour, soit 5 $ par jour, avec 1 $ = 600 FCFA : ce sont des **valeurs d'essai pour l'exemple**, jamais des valeurs du produit (le taux de change réel de chaque monnaie vient du marché, voir ARCHITECTURE §9.3). Calcul exact en entiers : 5 $ × 7 = 35,00 $ = 21 000 FCFA. Taux de change indisponible ou trop ancien : l'écran n'affiche que le dollar.
- **Estimation de la portée** : à venir avec la publication (S16), fournie par Meta (estimation de diffusion). L'écran n'affiche aucun chiffre inventé avant.
- **Ciblage** : automatique (Advantage+) d'abord. Le formulaire [Modifier] n'a pas de champ de centres d'intérêt ; les intérêts proposés par l'IA viendront plus tard (voir ROADMAP, « À planifier »).
- **[Modifier]** ouvre chaque champ en édition : objectif (avec description courte de chaque objectif), zone (carte + rayon), budget (min 1 $ ≈ 600 FCFA, conversion en direct), dates, textes (compteur de caractères, limite 125), bouton, langue de la pub.
- **[Autre proposition]** : nouvelle proposition avec un angle différent ; les précédentes restent accessibles (onglets « Proposition 1, 2, 3 »).
- Pixel : si objectif Ventes ou Trafic et pixel disponible → liste déroulante ; sans pixel : « Sans pixel, on ne verra pas ce qui se passe sur ton site. **[Installer un pixel]** · **[Continuer sans]** ».
- WhatsApp non lié et objectif Messages → bascule automatique sur Messenger + avertissement.

### 8.4 Étape « Visuel »
Trois choix :
1. **[Créer avec l'IA]** → §9 (choix du modèle, génération).
2. **[Utiliser un visuel de mon atelier]** → galerie des visuels existants (non expirés).
3. **[Importer mon visuel ou ma vidéo]** → envoi de fichier (vérification du format).

Option **[Tester 2 visuels (test A/B)]** : sélection de 2 visuels ; compte pour une seule campagne.

### 8.5 Étape « Aperçu »
- Onglets : Fil Facebook · Fil Instagram · Stories · Reels · Messenger.
- Formats manquants : « Ce visuel n'existe qu'en 4:5. **[Créer le format 9:16]** (inclus, sans crédit) » → extension par IA si nécessaire.
- Récapitulatif final (objectif, zone, budget, dates, coût total, sans TVA).

### 8.6 Étape « Publier »
- **Montant à prévoir** (décision de la personne du 18/10/2026) : sous le coût, « À prévoir sur ta carte ou tes fonds Meta : environ X (ton budget + une marge pour les taxes et frais de Meta) », marqué **Indicatif**, en monnaie du client ET en dollars (lien d'attribution du taux sous le montant converti) : budget + marge de **20 %** (constante `META_FEES_MARGIN_PERCENT`, réglable plus tard par l'administration S31), arrondi au dollar supérieur (10 $ → 12 $). Texte : « Meta peut ajouter des taxes et des frais, qui varient selon les résultats de ta pub. Prévois un supplément : pour une campagne de 10 $, mets 12 à 13 $. » Aucun pourcentage de frais de Meta n'est annoncé.
- **Première publication de l'espace de travail** : fenêtre de responsabilité, à accepter **une seule fois par espace de travail** (la date et l'utilisateur sont enregistrés) — « La plateforme vérifie chaque pub. Pubeka n'est pas responsable si ton compte publicitaire est restreint à cause du contenu publié. **[J'ai compris]** ».
- **[Publier la campagne]** ⟶ « Publication en cours… » ⟶ quota de campagnes décompté ⟶ écran de succès :
  « Ta campagne est envoyée à Meta. Meta la vérifie, en général sous 24 heures. On te prévient dès qu'elle est en diffusion. » **[Voir ma campagne]** · **[Créer une autre pub]**.

⚠ Erreurs de publication :
| Situation | Message et action |
|---|---|
| Aucun moyen de paiement sur le compte publicitaire | « Ton compte publicitaire n'a pas de moyen de paiement. » **[Voir le guide]** · la campagne reste en brouillon, quota non décompté |
| Jeton Meta expiré | « Reconnecte ton compte Meta. » **[Reconnecter]** |
| Erreur Meta (code connu) | Traduction simple de l'erreur + action proposée ; quota non décompté |
| Erreur inconnue | « La publication a échoué. Réessaie dans quelques minutes. » + ticket proposé |

---

## 9. Choix du modèle et génération de visuels

Prototype : [prototype-choix-modele.html](../design/prototype-choix-modele.html).

### 9.1 Écran « Créer un visuel »
1. **Que veux-tu créer ?** Mon produit en situation · Un visuel sans photo · Modifier un visuel · Une vidéo (Bientôt, V2).
2. **Choisis un modèle** : 3 modèles (+ **[Voir tous les modèles]**) issus du catalogue ; chaque carte : nom, fournisseur, « Pour… », points forts (+), limite (–), coût en crédits pour la génération, durée estimée ; un modèle **« Recommandé pour ton cas »** présélectionné.
3. **Qualité** : Standard · Haute qualité (le coût se met à jour).
4. **Ta photo et tes références** : photo produit (obligatoire pour « produit en situation »), références (max selon le modèle, affiché) ; masqué pour « sans photo ».
5. Questions visuelles du Designer (3 à 5) : style, éléments à afficher (prix, numéro, logo), ambiance, couleurs, présence humaine.
6. Récapitulatif (bloc empilé) : modèle, qualité, nombre de visuels (3, format 4:5), durée, **coût en crédits**, crédits restants après. **[Générer 3 visuels]**.

### 9.2 Pendant la génération
```
Visuel 1  ████████░░  prêt dans ~10 s
Visuel 2  ██░░░░░░░░  en file · position 4 · ~40 s
Visuel 3  ░░░░░░░░░░  en file
« Tu peux quitter cette page : on te prévient quand c'est prêt. »
```
- Chaque visuel apparaît **dès qu'il est prêt**.
- Quitter la page ⟶ notification + e-mail à la fin.
- **Attente > 60 s** ⟶ bandeau : « Ce modèle est très demandé. Attente estimée : ~2 min. » **[Utiliser {modèle équivalent} (X crédits)]** · **[Attendre]**.

### 9.3 Résultat
- 3 visuels en grille 4:5 ; sélection = bordure Lime ; actions par visuel : **[Choisir]** · **[Modifier]** · **[Télécharger]** · **[Utiliser dans une campagne]**.
- **[3 autres]** : nouvelle génération (nouveau coût), en s'inspirant des visuels choisis.
- Mention : « Les fichiers non utilisés sont supprimés après 7 jours (le JJ/MM). »

### 9.4 Modifier un visuel
- Barre de saisie : « Que veux-tu changer ? » (ex. « change le numéro », « fond plus clair »).
- **Changement de texte, numéro, prix, logo** ⟶ instantané, **0 crédit**, sans IA.
- **Changement de scène** (fond, lumière) ⟶ modèle de modification choisi, coût en crédits affiché avant.
- Avant / après côte à côte ; **[Garder]** · **[Annuler]**.

### 9.5 Crédits
| Situation | Comportement |
|---|---|
| Crédits suffisants | Crédits **réservés** au lancement, **consommés** au succès |
| Échec, contenu refusé par le fournisseur, annulation | Crédits **rendus** + message « Ce visuel n'a pas pu être créé. Tes crédits t'ont été rendus. » |
| Crédits insuffisants | Bouton remplacé par « Il te manque X crédits. » **[Acheter des crédits]** · **[Choisir un modèle moins cher]** |
| Plafond quotidien atteint | « Tu as atteint la limite de générations du jour. Reviens demain. » |
| Essai | Limité à 3 visuels au total |

---

## 10. Atelier visuels `/visuels`

- Grille de tous les visuels (filtres : Choisis · Utilisés en campagne · Expirent bientôt · Vidéos).
- Chaque vignette : date, modèle, format, état d'expiration (« Supprimé dans 2 jours »).
- **[Nouveau visuel]** → §9 (sans campagne).
- Détail d'un visuel : formats disponibles, **[Créer un autre format]**, **[Modifier]**, **[Télécharger]**, **[Créer une campagne avec ce visuel]** (ouvre §8 avec le visuel déjà choisi), **[Proposer des visuels similaires]**.
- Références : **[Ajouter une référence]** (épingler dans le kit de marque = conservée au-delà de 7 jours).
- État vide : « Aucun visuel. Crée ton premier visuel à partir d'une photo de ton produit. » **[Créer un visuel]**.

---

## 11. Vie de la campagne `/campagnes/{id}`

### 11.1 En-tête
Nom, plateforme, Page, **pastille d'état**, actions : **[Mettre en pause]** / **[Reprendre]** · **[Modifier]** · **[Dupliquer]** · **[Relancer]** (F9).

### 11.2 États et transitions
```mermaid
stateDiagram-v2
  [*] --> Brouillon
  Brouillon --> Publication : Publier
  Publication --> Vérification : envoyée à Meta
  Publication --> Erreur : échec d'envoi
  Vérification --> EnDiffusion : validée
  Vérification --> Refusée : refusée par Meta
  Vérification --> Arrêtée : supprimée chez Meta ou paiement refusé pendant la vérification
  Refusée --> Vérification : corrigée, même publicité (sans quota)
  Refusée --> Publication : corrigée mais disparue chez Meta (sans quota), puis Vérification
  EnDiffusion --> Vérification : textes, photo ou zone modifiés
  EnDiffusion --> EnPause : Mettre en pause
  EnPause --> EnDiffusion : Reprendre
  EnDiffusion --> Terminée : date de fin / budget épuisé
  EnDiffusion --> Arrêtée : paiement Meta refusé
  Arrêtée --> EnDiffusion : paiement corrigé, le client relance (Relancer)
```
*Une campagne « Refusée » corrigée repart vers « Vérification » : la même publicité est modifiée (S18b). Elle ne repasse par « Publication » que si Meta l'a supprimée. Une campagne « Arrêtée » repart vers « En diffusion » quand le client, après avoir réglé sa facture ou alimenté ses fonds publicitaires chez Meta, revient sur Pubeka et la relance lui-même (événement `recover`, route `relaunch` de S16).*
| Pastille | Texte affiché |
|---|---|
| Brouillon | « Pas encore publiée » |
| Vérification | « Meta vérifie ta pub, en général sous 24 heures. » |
| En diffusion | « Ta pub est visible. » |
| En pause | « Mise en pause par toi le JJ/MM. » |
| Refusée | « Meta a refusé ta pub. **[Voir pourquoi]** » |
| Arrêtée | « Le paiement Meta a échoué. Paie ta facture ou alimente tes fonds sur Meta, puis reviens ici. **[Voir le guide]** · **[Relancer]** » |
| Terminée | « Terminée le JJ/MM. **[Relancer]** » |

### 11.3 Onglets
- **Résultats** : résultat principal traduit en argent (« 42 messages WhatsApp, soit 357 FCFA par client potentiel »), graphique, statistiques détaillées repliées (portée, impressions, clics, CTR, CPM, fréquence), statistiques du pixel ; mis à jour toutes les heures, **[Actualiser]** ; l'écran se rafraîchit seul.
- **Pubs** : chaque pub et son visuel ; test A/B : gagnante indiquée.
- **Réglages** : nom, budget, date de fin, zone, textes et photo, avec **[Modifier]** (envoyé à Meta sans recréer la pub). Une fenêtre prévient avant une dépense en hausse et avant une nouvelle vérification. Objectif, Page et date de début : **[Dupliquer]**.
- **Historique** : événements (publication, vérification, pauses, refus, modifications).

### 11.4 Relancer (F9)
**[Relancer]** → choix : « Même visuel » · « 2 nouveaux visuels similaires » · « Changer de visuel » → retour à l'étape Aperçu avec la proposition copiée → **[Publier]** (compte comme une nouvelle campagne).

### 11.5 Page non active (hors formule)
La campagne d'une Page que le client n'a pas gardée est **mise en pause** chez Meta (par la tâche `campaign.lock-pause`, jusqu'à environ 10 minutes après la baisse payée) ; elle ne peut plus être modifiée ni reprise, la pause reste permise. Message « Cette Page n'est pas active dans ta formule. » avec **[Changer de Page active]**. Le client relance lui-même la publicité après avoir réactivé la Page. Choix des Pages ou de l'équipe manquant : « Choisis tes Pages avant de publier » / « Choisis ton équipe avant de publier ».

---

## 12. Refus de la plateforme (Modérateur)

```
Webhook Meta « refusée » ⟶ Modérateur ⟶ rapport
⟶ notification + e-mail « Ta pub a été refusée. On t'explique pourquoi. »
```
Écran **[Voir pourquoi]** :
1. **Ce qui s'est passé** (3 à 5 phrases simples).
2. **L'élément en cause** surligné (texte, visuel ou page de destination).
3. **La correction proposée** (texte complet prêt, ou consigne pour le visuel).
4. Boutons : **[Appliquer la correction et republier]** (sans consommer de quota) · **[Modifier moi-même]** (ouvre l'onglet Réglages) · **[Demander un nouvel examen]** (si le Modérateur pense que Meta s'est trompé : guide de la démarche).
5. Produit interdit par la plateforme (`can_fix = false`) : explication respectueuse, aucun bouton de republication.

---

## 13. Statistiques et Optimiseur `/statistiques`

- Sélecteur de période et de Page ; cartes chiffres (dépensé, résultats, coût par résultat, portée) ; graphique ; tableau par campagne.
- **Premium (Pro, Business)** : comparaison avec tes campagnes précédentes ; **[Exporter en PDF]** ; analyse des concurrents (bibliothèque publicitaire, selon disponibilité).
- Starter : ces blocs sont visibles mais verrouillés avec **[Passer à Pro]**.
- **Optimiseur** : liste des suggestions (« Ta pub 2 coûte 3 fois plus cher par message que la 1. La mettre en pause ? ») avec preuve chiffrée ; **[Appliquer]** (action envoyée à Meta, confirmée) · **[Ignorer]**. Données insuffisantes : « Attends encore 2 jours pour une recommandation fiable. »

---

## 14. Réglages `/reglages/…`

| Section | Contenu | Remarques |
|---|---|---|
| Profil | Nom, e-mail, téléphone, pays, ville, devise, langue, thème | Changer de pays recalcule fuseau et monnaie |
| Kit de marque (par Page) | Logo, couleurs, police, numéro WhatsApp, slogan, **ton des pubs (vous / tu)**, langue des pubs, afficher le numéro sur les visuels | Lignes de réglage avec interrupteurs |
| Pages | Pages connectées, activation selon la formule, changement de Page active quand on veut (propriétaire) | Message de limite, bandeau « Choisir mes Pages » |
| Comptes Meta | Connexion, type (utilisateur système / classique), date d'expiration, comptes publicitaires, **[Revérifier]**, **[Déconnecter]** (refusé tant que des publicités tournent : l'écran affiche leur nombre et **[Mettre mes publicités en pause]**, puis le client déconnecte ; connexion expirée : non bloqué, renvoi vers le Gestionnaire de publicités de Meta) | Bilan de santé |
| Notifications | Par type : cloche / e-mail | |
| Équipe | Membres, rôles (Propriétaire, Éditeur, Lecteur), **[Inviter]** (e-mail), limite selon la formule | Pro 2, Business 5 |
| Abonnement | Voir §15 | |
| Mes données | **[Télécharger mes données]**, **[Supprimer mon compte]** (§19.3) | |

---

## 15. Abonnement, paiement, crédits

### 15.1 Écran Abonnement `/abonnement`
- Formule actuelle, période (du JJ/MM au JJ/MM), crédits du mois restants, crédits achetés, historique des paiements : pour chacun, prix, frais SasPay et total débité (« Pas encore connu » tant que le paiement n'est pas confirmé) ; le reçu part par e-mail. **Pas de bouton de téléchargement du reçu : décidé le 28/12/2026, le reçu arrive par e-mail seulement.**
- Sur chaque formule plus chère que la sienne : **[Passer à Pro]** (le nom de la formule change), au prix de la différence ; **[Acheter des crédits]** ouvre une fenêtre sur cet écran. Pas de bouton « Payer le mois suivant » : **aucun paiement d'avance** (décisions du 27/12 et du 28/12/2026). L'écran n'explique rien à ce sujet et ne propose jamais 2 mois ou plus : pendant la période payée, seule la montée vers une formule plus chère est possible ; une fois la période finie, le client paie un mois, n'importe quelle formule.
- Sans formule et essai déjà utilisé : la phrase « Commence ton essai gratuit… » n'est pas affichée (« Ton essai a déjà été utilisé » suffit) ; elle reste si l'essai est encore disponible (décision du 28/12/2026).

### 15.2 Payer une formule
```mermaid
flowchart LR
  A[Choisir la formule] --> B[Récapitulatif : prix + frais SasPay]
  B --> C[Payer] --> D[Page SasPay : Mobile Money ou carte]
  D --> E{Webhook signé}
  E -- succès --> F[Abonnement activé · e-mail de reçu · crédits du mois ajoutés]
  E -- échec --> G[« Le paiement n'a pas abouti » · Choisir à nouveau]
  E -- rien reçu --> H[« Paiement en cours de vérification » · vérification automatique]
  H --> I[Envoyer une preuve de paiement · à venir, S26]
```
Le webhook signé n'est qu'un **signal** : l'activation n'a lieu qu'après relecture du paiement chez SasPay (jamais sur la foi du webhook ou de l'adresse de retour). Une tâche toutes les 5 minutes relit les paiements en attente et rattrape un webhook perdu. Sur la page SasPay, « Réessayer » est le bouton de SasPay ; sur Pubeka, l'échec et l'expiration proposent « Choisir à nouveau » (lien vers `/abonnement`).
- Récapitulatif : fenêtre « Avant de payer » avec deux lignes, « Tu paies » (« Starter, un mois ») et « Prix » (5 000 F, sous-titré « + frais de paiement SasPay », **sans montant** : les frais dépendent de l'opérateur choisi sur la page SasPay ; le montant exact est écrit sur le reçu). Phrase du bas : « Aucun remboursement. Pas de prélèvement automatique : tu renouvelles chaque mois. » Boutons [Payer] et [Annuler].
- Pour des crédits : choix de la quantité, mêmes lignes, et la phrase du bas devient « Aucun remboursement. Pas de prélèvement automatique. Ces crédits n'expirent jamais. »
- **Formule plus petite que l'état actuel** (plus de Pages actives ou de membres que la formule n'en permet) : avant de payer, la fenêtre « Choisis ce que tu gardes » liste les Pages (cases, compteur « N sur M choisies ») et les personnes (le propriétaire reste toujours ; une case de confirmation « les personnes non cochées perdent l'accès »). **[Payer]** reste grisé tant que le choix n'est pas fait ; Pubeka ne choisit jamais à la place du client. À la confirmation du paiement, les Pages non gardées sont désactivées et leurs publicités mises en pause, les personnes non gardées perdent l'accès à l'espace (leur travail reste). Si le choix manque malgré tout, un encadré « Il reste un choix à faire » avec **[Choisir mes Pages]** / **[Choisir mon équipe]** et la publication reste refusée.
- Pour une montée : encadré « Ton abonnement Pro finira le JJ mois. », puis « Il te reste X crédits. Avec Pro, tu en reçois Y de plus : tu auras Z crédits. Le mois prochain, si tu renouvelles Pro, tu recevras N crédits. » (valeurs calculées par le serveur).
- Retour de SasPay : écran « Paiement en cours de vérification », rafraîchi seul toutes les 15 secondes jusqu'à la confirmation (par le webhook ou par la tâche de relecture). Échec ou expiration : lien « Choisir à nouveau ».

### 15.3 Acheter des crédits (fenêtre sur `/abonnement`)
- Choix de la quantité (1, 5, 10, 20, saisie libre) × **1 000 XAF** ; rappel : « 1 crédit = 1 image standard · vidéo à partir de 2 crédits · ces crédits n'expirent jamais ».
- Même parcours de paiement.
- **Pas fait en S25** : le rappel « 1 crédit = 1 image standard · vidéo à partir de 2 crédits » n'est pas affiché ; la fenêtre montre « {prix} par crédit » et « Ces crédits n'expirent jamais ». Quantités du code : 1, 5, 10, 20 ou une saisie libre de 1 à 1 000.

### 15.4 Changer de formule
- **Monter** (ex. Starter → Pro) : le client **paie la différence de prix** (Pro 12 000 − Starter 5 000 = **7 000 XAF**) ; la **période reste la même** (même date de fin) ; il reçoit **la différence de crédits** du mois (15 − 10 = **+5 crédits**) et les nouvelles limites (Pages, campagnes, membres) immédiatement.
- **Descendre** : rien n'est programmé (aucun engagement, décision du 27/12/2026). À la fin de la période, le client choisit librement une formule moins chère ou plus chère, au prix plein. S'il a plus de Pages ou de membres que la nouvelle formule n'en permet, **il choisit lui-même ce qu'il garde avant de payer** (§15.2, décision du 28/12/2026). **À faire avant S26** : aujourd'hui Pages, membres et limites changent à la confirmation du paiement ; avec le paiement du mois suivant dès J-5, ils ne devront changer qu'au début du nouveau mois.

### 15.5 Preuve de paiement `/abonnement/preuve` (à venir, S26)
Formulaire : numéro de transaction, capture, montant, date → **[Envoyer]** ⟶ ticket « Paiement » créé ⟶ visible dans l'administration ⟶ activation manuelle ⟶ notification + e-mail.

### 15.6 Rappels
Décision du 27/12/2026 : à **J-3** et **J-1**, bandeau + notification + e-mail « Ton abonnement finit le JJ/MM », **sans bouton** (le client ne peut pas payer d'avance). Le bouton **[Payer]** apparaît **le jour de la fin** (J0), puis pendant les **3 jours de délai** (grâce). Le mois payé en retard commence le jour du paiement.

**Décidé le 28/12/2026, pas encore fait (corrections avant S26, voir ROADMAP fiche S25) : ce §15.6 et le §19 restent les règles actuelles jusqu'à leur livraison.** Rappels à **J-5** et **J-3** (remplacent J-3, J-1 et J0) avec la phrase sur les crédits d'abonnement perdus à la fin ; **paiement du mois suivant possible dès J-5**, un seul mois, qui commence à la fin de la période en cours ; plus de grâce de 3 jours : fin à 23:59 heure du pays du client, puis coupure et pause automatique. Rappels par e-mail et avertissement la veille de la fin de l'essai : S26.

---

## 16. Notifications

- 🔔 avec compteur ; panneau : liste chronologique, **[Tout marquer comme lu]**, clic = écran concerné.
- Types : génération prête · pub validée · pub refusée · paiement Meta échoué · budget épuisé · campagne terminée · quota presque atteint · abonnement qui se termine · jeton Meta à renouveler · réponse du support · résumé du lundi · suggestion de l'Optimiseur.
- Chaque type existe aussi par e-mail (selon les préférences).

---

## 17. Aide et support

### 17.1 Bulle d'aide (Assistant)
- 💬 en bas à droite → panneau de conversation.
- L'Assistant connaît l'état du compte : « Ta pub ne peut pas démarrer car ton compte publicitaire n'a pas de moyen de paiement. » + étapes + lien vers l'écran ou le guide.
- Hors sujet : réponse polie et retour au sujet Pubeka.
- Ne sait pas : **[Écrire au support]** → ticket pré-rempli avec la conversation.

### 17.2 Support `/support`
- Liste des tickets (Ouvert · En attente de ta réponse · Fermé).
- **[Nouveau ticket]** : sujet, catégorie (Paiement, Campagne, Compte, Autre), message, pièces jointes.
- Fil de messages ; réponse de l'équipe reçue **ici et par e-mail** ; l'utilisateur peut **répondre directement depuis l'e-mail** (sa réponse s'ajoute au ticket) ou dans l'application.

---

## 18. Parrainage `/parrainage`

- Lien et code personnels, **[Copier]**, **[Partager sur WhatsApp]**.
- Règle affichée : « Quand ton filleul paie sa première formule, **vous recevez chacun 2 crédits**. » (crédits bonus, n'expirent pas).
- Liste : inscrit · a payé · récompensé.

---

## 19. Fin d'abonnement, lecture seule, suppression

### 19.1 Délai de grâce (3 jours)
> **À faire, avant S26 (décidé le 28/12/2026)** : la grâce disparaît (fin à 23:59 heure du pays du client, puis coupure) ; abonnement fini : achat de crédits et création de visuels seulement ; essai fini sans abonnement : ni achat ni visuels ; crédits d'abonnement perdus à la fin, crédits achetés gardés ; visuels non utilisés supprimés après 7 jours (« Garder 7 jours »), voir et télécharger ses visuels possibles dans l'espace bloqué. Le texte ci-dessous décrit l'état actuel du code.

Formule payée échue (ou annulée) : **lecture**, **achat de crédits** et **mise en pause** seulement (décision de la personne 26/10/2026). Bandeau orange permanent : « Renouvelle avant le JJ/MM », « Il te reste X jours », « Passé le JJ/MM, tu n'auras plus accès à rien et toutes tes publicités seront mises en pause » (promesse honorée par la pause automatique de S19b), et **[Payer]** (grisé, « Bientôt disponible », jusqu'à S24/S25).

### 19.2 Espace verrouillé (décision de la personne 26/10/2026)
Essai terminé **sans abonnement** (tout de suite), ou grâce de 3 jours écoulée.
- **Un seul écran** remplace l'application : « Ton essai est terminé » + **[Choisir une formule]**, ou « Ton abonnement est terminé » + **[Renouveler]** (boutons grisés, « Bientôt disponible », jusqu'à S24/S25). Les campagnes déjà lancées continuent chez Meta **jusqu'à la pause automatique**. Sous le message, pour le propriétaire et l'éditeur : le bouton **[Mettre toutes mes publicités en pause]** (chargement, puis bilan : « N publicités sont en pause chez Meta », ou les raisons d'un échec ; rien n'est annoncé en pause tant que Meta ne l'a pas confirmé) ; sinon la tâche `campaign.lock-pause` les met en pause dans les 10 minutes qui suivent le verrouillage (S19b).
- L'API refuse tout (`403 workspace_locked`), lecture des statistiques comprise, **sauf** : s'abonner ou renouveler (paiement, preuve de paiement), **mettre en pause** une campagne qui diffuse chez Meta, écrire au support, exporter et supprimer son compte, se déconnecter, lire l'état de l'espace.
- À la fin de la grâce, Pubeka **met en pause toutes les publicités en cours** du compte jusqu'au renouvellement. **Reprise MANUELLE** : après le renouvellement, un bandeau « N publicités sont en pause » avec **[Reprendre mes pubs]** apparaît (propriétaire et éditeur) ; une fenêtre de confirmation dit que Meta recommence à dépenser le budget (jusqu'à X par jour au total) ; seules les publicités mises en pause par le verrouillage sont reprises, jamais celles que la personne avait mises en pause elle-même ; rien ne repart tout seul.
- Les **crédits achetés restent** et redeviennent utilisables au renouvellement.
- **Lecture seule** et **suspension** décidées par l'administration restent distinctes : bandeau dédié, écriture refusée (`workspace_read_only` / `workspace_suspended`), lecture et pause permises ; boutons d'écriture désactivés avec infobulle.

### 19.3 Supprimer son compte
```
Réglages > Mes données > [Supprimer mon compte]
⟶ écran d'explication : ce qui est supprimé (tout chez Pubeka), ce qui reste (campagnes chez Meta,
   factures conservées par obligation légale), crédits perdus
⟶ saisir « SUPPRIMER » + mot de passe (ou reconnexion Google/Apple)
⟶ e-mail de confirmation ⟶ suppression effective ⟶ déconnexion
```

---

## 20. Administration `app.pubeka.com/{chemin-secret}`

### 20.1 Accès
```
Non-administrateur ⟶ 404 (page « introuvable » standard)
Administrateur ⟶ connexion Pubeka ⟶ code à 6 chiffres (application d'authentification)
   5 échecs ⟶ blocage temporaire + e-mail d'alerte
Chaque action ⟶ journal (qui, quoi, quand, avant/après)
```

### 20.2 Écrans
| Écran | Actions |
|---|---|
| Vue d'ensemble | Abonnés par formule, revenus du mois, coûts IA, marge, générations, temps d'attente moyen par file, soldes fournisseurs, alertes |
| Utilisateurs | Recherche ; fiche : profil, formule, crédits (registre), Pages, campagnes, tickets ; **[Modifier]**, **[Suspendre]**, **[Voir comme le client]** (lecture seule, journalisé) |
| Abonnements et paiements | Paiements SasPay, preuves en attente → **[Activer]** / **[Refuser]** avec note ; prolonger ; changer de formule |
| Crédits | **[Offrir]** / **[Retirer]** avec motif obligatoire |
| Tickets | File des tickets, réponse (envoyée dans l'application et par e-mail), fermeture |
| Catalogue de modèles | Visibilité (en test / actif / désactivé), recommandé par usage, fiche FR/EN, niveaux Standard/Haute qualité (réglages, coût mesuré, crédits), durées vidéo |
| Routage et fournisseurs | Principal / secours par capacité, attente max (60 s), budget mensuel (15 $), soldes, limites simultanées |
| Coûts | Par utilisateur, par agent, par modèle, par fournisseur ; marge réelle |
| TVA et change | Taux par pays (source, date de vérification) ; taux de change, valeur forçable |
| Bibliothèque de références | Ajouter, classer (secteur, style, format), noter |
| Refus et mémoire | Refus récents, motifs mémorisés |
| Contenu public | Articles de blog générés (brouillon IA → relu → publié), guides d'aide |
| Paramètres | Prix du crédit, seuils de marge, quotas des formules, plafond quotidien, essai, **mode maintenance** (message, activer/désactiver) |
| Journal | Toutes les actions d'administration |

---

## 21. États transverses

| Situation | Comportement |
|---|---|
| Chargement d'une page | Loader (voir §2.3) ; contenu en squelettes gris pour les listes et graphiques |
| Liste vide | Une phrase qui dit quoi faire + un bouton d'action |
| Hors connexion | Bandeau « Pas de connexion internet. Tes modifications seront envoyées au retour du réseau. » ; ce qui est saisi (brouillons, réglages) est **gardé sur l'appareil** et envoyé automatiquement au retour du réseau ; les actions irréversibles (publier, payer, générer) sont désactivées hors connexion |
| Erreur serveur | « Une erreur est survenue. Réessaie. » + identifiant d'erreur (Sentry) + **[Écrire au support]** |
| Session expirée (10 min d'inactivité) | Avertissement 60 s avant, puis retour à la connexion et à l'écran d'origine (voir §4.2 bis) |
| Droits insuffisants (rôle Lecteur) | Boutons d'action absents ; message « Demande à un propriétaire de l'espace. » |
| Fonction réservée à une formule | Bloc visible mais verrouillé + **[Passer à Pro]** |
| Maintenance | Page dédiée avec le message de l'administrateur ; site public accessible |
| Fournisseur en panne | Modèles concernés marqués « Indisponible » ; bascule proposée |
| Notifications d'action | Petite bannière sombre en bas, 5 s : « Campagne mise en pause », « Visuel enregistré »… |

---

## 22. Différences téléphone / ordinateur

| Élément | Téléphone | Ordinateur |
|---|---|---|
| Navigation | Onglets en bas | Barre latérale |
| Création de campagne | Une étape par écran, aperçu en fin de parcours | Colonne + aperçu permanent à droite |
| Choix du modèle | Cartes empilées, coût sous la description | Cartes avec coût à droite, récapitulatif collant |
| Statistiques | Cartes empilées, graphique pleine largeur | Grille, graphique + tableau |
| Guides d'aide | Plein écran | Panneau latéral |
| Bouton principal | Pleine largeur | Taille normale, en haut à droite |
| Réglages | Sous-menu en rangée défilante | Double navigation (barre latérale + sous-menu) |

---

