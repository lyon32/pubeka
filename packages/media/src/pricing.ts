// Prix d'une génération en crédits (LLD §6.4, ARCHITECTURE §9, TR-PAY-04).
// Le prix affiché à l'écran et le prix réservé viennent du même appel, fait côté serveur.

/** Marge maximale acceptée par la base (`model_quality_levels.min_margin`, contrôle ≤ 0,95). */
const MAX_MARGIN = 0.95;

/** Absorbe l'erreur des flottants (0,15 × 5 × 600 = 450,00000000000006) avant d'arrondir. */
const PRECISION_DECIMALS = 9;

function assertFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(
      `${name} doit être un nombre fini et positif ou nul (reçu : ${String(value)})`,
    );
  }
}

function round(value: number): number {
  const factor = 10 ** PRECISION_DECIMALS;
  return Math.round(value * factor) / factor;
}

/**
 * Crédits à facturer pour une génération :
 * `max(minCredits, arrondi au-dessus(costUsd × units × usdToXaf ÷ thresholdXaf))`.
 * `costUsd` est le coût fournisseur d'une unité (une image, ou une seconde de vidéo) ;
 * le coût fournisseur est en dollars décimaux (0,0032 $ l'image), seul le résultat est un entier.
 */
export function creditsFor(args: {
  costUsd: number;
  units: number;
  usdToXaf: number;
  thresholdXaf: number;
  minCredits: number;
}): number {
  const { costUsd, units, usdToXaf, thresholdXaf, minCredits } = args;
  assertFinite('costUsd', costUsd);
  assertFinite('units', units);
  assertFinite('usdToXaf', usdToXaf);
  assertFinite('thresholdXaf', thresholdXaf);
  assertFinite('minCredits', minCredits);
  if (thresholdXaf === 0) throw new RangeError('thresholdXaf doit être supérieur à 0');
  if (!Number.isInteger(minCredits) || minCredits < 1) {
    throw new RangeError('minCredits doit être un entier supérieur ou égal à 1');
  }
  const costXaf = costUsd * units * usdToXaf;
  return Math.max(minCredits, Math.ceil(round(costXaf / thresholdXaf)));
}

/**
 * Seuil en XAF par crédit : `prix d'un crédit × (1 − marge minimale)`.
 * Ex. 500 XAF et 75 % donnent 125 ; 500 XAF et 65 % donnent 175.
 * Le coût réel d'un crédit ne dépasse jamais ce seuil, donc la marge reste au moins `minMargin`.
 */
export function thresholdFromMargin(creditPriceXaf: number, minMargin: number): number {
  if (!Number.isFinite(creditPriceXaf) || creditPriceXaf <= 0) {
    throw new RangeError(
      `creditPriceXaf doit être un nombre fini supérieur à 0 (reçu : ${String(creditPriceXaf)})`,
    );
  }
  if (!Number.isFinite(minMargin) || minMargin < 0 || minMargin > MAX_MARGIN) {
    throw new RangeError(
      `minMargin doit être compris entre 0 et ${String(MAX_MARGIN)} (reçu : ${String(minMargin)})`,
    );
  }
  return round(creditPriceXaf * (1 - minMargin));
}
