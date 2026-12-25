// Accroches commerciales qu'un agent n'a le droit d'écrire que si le client les a données (R3, décision du 25/12/2026) :
// promotion, rareté (« stock limité »), livraison gratuite, cadeau. « Affiche de vente » ne veut dire ni promotion ni urgence.
// Deux mots de même sens se valent : une « remise » dans la fiche autorise « promotion » dans le texte.

export const CLAIMS = ['promotion', 'scarcity', 'free_delivery', 'free'] as const;
export type Claim = (typeof CLAIMS)[number];

export const CLAIM_LABELS: Readonly<Record<Claim, string>> = {
  promotion: 'une promotion',
  scarcity: 'un stock ou une durée limités',
  free_delivery: 'une livraison gratuite',
  free: 'un cadeau ou une gratuité',
};

const words = (source: string, flags = 'giu') =>
  new RegExp(`(?<![\\p{L}\\p{N}-])(?:${source})(?![\\p{L}\\p{N}-])`, flags);

const FREE_DELIVERY = words(
  'livraisons? (?:(?!et |avec )\\p{L}+ ){0,3}(?:gratuites?|offertes?)|livrée?s? gratuitement|free (?:(?!gifts? |with |and )\\p{L}+ ){0,3}(?:delivery|shipping)|(?:delivery|shipping) (?:is )?free',
);

const PATTERNS: Readonly<Record<Exclude<Claim, 'free_delivery'>, readonly RegExp[]>> = {
  promotion: [
    words(
      'promos?|promotions?|promotionnel(?:le)?s?|promotional|soldes|soldée?s?|remises?|rabais|réductions?|offres? (?:spéciale|exclusive|exceptionnelle|flash)s?|prix (?:cassé|réduit|barré|promo)s?|ventes? flash|liquidation|black friday|discount(?:s|ed)?|special offers?|exclusive offers?|flash sales?|clearance|half price|on sale|big sales?|(?:%|percent|pour cent) off',
    ),
    // « SALE » en capitales est toujours l'accroche anglaise ; « sale » en français veut dire autre chose.
    words('SALE', 'gu'),
  ],
  scarcity: [
    words(
      '(?:stocks?|quantités?|places?|éditions?|séries?|offres?|durée|temps)(?: est| sont)?(?: très)? limitée?s?|derni[eè]re?s? (?:chances?|pièces?|paires?|places?|jours?|heures?|articles?|exemplaires?|stocks?)|épuisement|bientôt (?:épuisé|fini|terminé)e?s?|dépêchez(?:-vous)?|dépêche-toi|faites vite|fais vite|avant (?:la )?rupture|plus que quelques|limited (?:time|stocks?|quantit(?:y|ies)|editions?|offers?|spots?|seats?|suppl(?:y|ies))|last (?:chance|pieces?|pairs?|days?|units?|call)|while (?:stocks?|supplies) lasts?|hurry|ends (?:soon|today|tonight)|selling (?:out )?fast|almost gone|(?:only a )?few left',
    ),
  ],
  // « feel free » et « sugar-free » ne promettent rien.
  free: [words('gratuit(?:e|s|es|ement)?|offerte?s?|(?<!feel )free')],
};
const ENGLISH_SALE = words('(?<!for )sale(?! of)');

/** Négation juste avant l'accroche : « pas de promotion », « aucune remise », « sans badge promotion ». */
const NEGATED =
  /(?<![\p{L}])(?:pas (?:de|d'|en)|aucune?|sans|no|not (?:a|any|on)|without)\s*(?:\p{L}+\s+)?$/iu;

function normalize(text: string): string {
  return text.replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ');
}

/** Accroches présentes dans un texte. `ignoreNegated` : une accroche niée ne compte pas (sources, consigne visuelle). */
export function claimsIn(
  value: string,
  options: { language: 'fr' | 'en'; ignoreNegated?: boolean },
): Set<Claim> {
  const text = normalize(value);
  const found = new Set<Claim>();
  const has = (source: string, pattern: RegExp): boolean =>
    [...source.matchAll(pattern)].some(
      (match) => options.ignoreNegated !== true || !NEGATED.test(source.slice(0, match.index)),
    );
  if (has(text, FREE_DELIVERY)) found.add('free_delivery');
  // La livraison gratuite est retirée : elle ne prouve pas un cadeau.
  const rest = text.replace(FREE_DELIVERY, ' ');
  for (const claim of ['promotion', 'scarcity', 'free'] as const) {
    if (PATTERNS[claim].some((pattern) => has(rest, pattern))) found.add(claim);
  }
  if (options.language === 'en' && has(rest, ENGLISH_SALE)) found.add('promotion');
  return found;
}

/** Accroches données par le client dans ses textes. */
export function groundedClaims(
  texts: readonly string[],
  language: 'fr' | 'en',
): ReadonlySet<Claim> {
  const grounded = new Set<Claim>();
  for (const text of texts) {
    for (const claim of claimsIn(text, { language, ignoreNegated: true })) grounded.add(claim);
  }
  return grounded;
}
