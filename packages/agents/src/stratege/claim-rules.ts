// Accroches commerciales qu'un agent n'a le droit d'écrire que si le client les a données (R3, décision du 25/12/2026) :
// promotion, stock limité, durée limitée, urgence, livraison gratuite, cadeau. « Affiche de vente » ne veut dire ni promotion ni urgence.
// Deux mots de même sens se valent : une « remise » dans la fiche autorise « promotion » dans le texte.
import { z } from 'zod';

export const CLAIMS = [
  'promotion',
  'limited_stock',
  'limited_time',
  'urgency',
  'free_delivery',
  'free',
] as const;
export type Claim = (typeof CLAIMS)[number];

export const CLAIM_LABELS: Readonly<Record<Claim, string>> = {
  promotion: 'une promotion',
  limited_stock: 'un stock limité',
  limited_time: 'une durée limitée',
  urgency: 'une urgence',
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
      'promos?|promotions?|promotionnel(?:le)?s?|promotional|soldes|soldée?s?|remises?|rabais|réductions?|offres? (?:spéciale|exclusive|exceptionnelle|flash)s?|prix (?:cassé|réduit|barré|promo)s?|ventes? flash|liquidation|black friday|discount(?:s|ed)?|special offers?|exclusive offers?|flash sales?|clearance|half price|on sale|big sales?|(?:à )?moitié prix|au lieu de \\d+|instead of \\d+|for the price of|save (?:big|up to|\\d+)|économisez (?:jusqu.à )?\\d+|prix (?:imbattable|spécia)(?:l|ux|s)?|meilleurs? prix|best prices?|tarifs? réduits?|offres? de lancement|deals?|early bird|moins \\d+ ?(?:%|pour cent)|\\d+ ?(?:%|percent|pour cent) (?:off|en moins)',
    ),
    /(?<![\p{L}\p{N}])[-−–] ?\d+ ?%/gu,
    // « SALE » en capitales est toujours l'accroche anglaise ; « sale » en français veut dire autre chose.
    words('SALE', 'gu'),
  ],
  limited_stock: [
    words(
      '(?:stocks?|quantités?|places?|éditions?|séries?)(?: est| sont)?(?: très)? limitée?s?|derni[eè]re?s? (?:pièces?|paires?|places?|articles?|exemplaires?|stocks?)|épuisement|(?:bientôt|presque) épuisée?s?|avant (?:la )?rupture|plus que (?:quelques|\\d+)|(?:il )?(?:ne |n.en )?reste (?:plus )?(?:que )?(?:quelques|\\d+)|seulement \\d+ (?:pièces?|paires?|places?|articles?|exemplaires?)|limited (?:stocks?|quantit(?:y|ies)|editions?|spots?|seats?|suppl(?:y|ies))|last (?:pieces?|pairs?|units?)|while (?:stocks?|supplies) lasts?|selling (?:out )?fast|almost gone|before it.s gone|(?:only )?(?:\\d+|(?:a )?few) left',
    ),
  ],
  limited_time: [
    words(
      "(?:durée|temps) (?:très )?limitée?(?! de)|derniers? jours?|dernières? heures?|bientôt (?:fini|terminé)e?s?|(?:aujourd'hui|(?:cette|ce) (?:semaine|week-end|mois)) seulement|seulement (?:aujourd'hui|(?:cette|ce) (?:semaine|week-end|mois))|(?:valable|valide) jusqu.\\p{L}+|limited time|last (?:days?|hours?)|(?:today|this week|this weekend) only|valid until|ends (?:soon|today|tonight)",
    ),
  ],
  // Autorisée dès que le client a donné un stock limité ou une date de fin.
  urgency: [
    words(
      'offres? (?:très )?limitée?s?|dernières? chances?|dépêchez(?:-vous)?|dépêche-toi|faites vite|fais vite|(?:ça )?part(?:ent)? vite|limited offers?|last (?:chance|call)|hurry|act now',
    ),
  ],
  // « feel free » et « sugar-free » ne promettent rien.
  free: [
    words(
      'gratuit(?:e|s|es|ement)?|offerte?s?|cadeaux? (?:pour|à) (?:chaque|tout)|(?<!feel )free(?! to )',
    ),
  ],
};
const ENGLISH_SALE = words('(?<!for )sale(?! of)');

/** Négation juste avant l'accroche : « pas de promotion », « aucune remise », « sans badge promotion ». */
const NEGATED =
  /(?<![\p{L}])(?:pas (?:de|d'|en)|aucune?|sans|no|not (?:a|any|on)|without|ni|nor)\s*(?:\p{L}+\s+)?$/iu;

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
  for (const claim of ['promotion', 'limited_stock', 'limited_time', 'urgency', 'free'] as const) {
    if (PATTERNS[claim].some((pattern) => has(rest, pattern))) found.add(claim);
  }
  if (options.language === 'en' && has(rest, ENGLISH_SALE)) found.add('promotion');
  return found;
}

/** Accroches données par le client : dans ses textes, ou (`given`) par un champ dédié de sa fiche. */
export function groundedClaims(
  texts: readonly string[],
  language: 'fr' | 'en',
  given: readonly Claim[] = [],
): ReadonlySet<Claim> {
  const grounded = new Set<Claim>(given);
  for (const text of texts) {
    for (const claim of claimsIn(text, { language, ignoreNegated: true })) grounded.add(claim);
  }
  if (grounded.has('limited_stock') || grounded.has('limited_time')) grounded.add('urgency');
  return grounded;
}

const promotionsSchema = z.array(
  z.object({ text: z.string(), valid_until: z.string().nullable().optional() }),
);

/** Le champ « promotions » de la fiche prouve une promotion, quels que soient les mots du client ; sa date prouve une durée. */
export function claimsFromPromotions(promotions: unknown): Claim[] {
  const parsed = promotionsSchema.safeParse(promotions);
  const real = parsed.success ? parsed.data.filter((p) => p.text.trim() !== '') : [];
  if (real.length === 0) return [];
  return real.some((p) => (p.valid_until ?? '').trim() !== '')
    ? ['promotion', 'limited_time']
    : ['promotion'];
}
