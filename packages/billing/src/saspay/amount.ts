// Montants SasPay : du texte (« 7000.00 ») dans les deux sens, des entiers de francs CFA chez nous, jamais de flottant sur le chemin normal.

/** Entier de francs CFA → texte à deux décimales, comme l'attend SasPay (`amount: "5000.00"`). */
export function toDecimalText(amountXaf: number): string {
  if (!Number.isSafeInteger(amountXaf) || amountXaf <= 0) {
    throw new RangeError('Le montant envoyé à SasPay doit être un entier positif de francs CFA.');
  }
  return `${String(amountXaf)}.00`;
}

const DECIMAL = /^(\d+)(?:\.(\d+))?$/;

/**
 * Texte de SasPay → francs CFA. Une partie décimale nulle (« 7000.00 ») donne l'entier exact, lu chiffre par chiffre. Un montant à
 * centimes (« 7237.50 ») est rendu tel quel, non entier : la base le refuse (`debited_invalid`) et le paiement part en revue manuelle,
 * au lieu d'être arrondi en silence. `undefined` : texte illisible, négatif ou hors des entiers sûrs.
 */
export function parseDecimalAmount(text: string): number | undefined {
  const match = DECIMAL.exec(text);
  if (match === null) return undefined;
  const whole = Number(match[1]);
  if (!Number.isSafeInteger(whole)) return undefined;
  const fraction = match[2] ?? '';
  if (/^0*$/.test(fraction)) return whole;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}
