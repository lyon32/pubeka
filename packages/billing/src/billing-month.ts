// Mois de crédits (EC-PAY-09). Même règle que `private.billing_month` (migration 0033) : UTC, toujours calculé depuis l'ancre
// (31/01 → 28/02 → 31/03, sans dérive), dernier jour du mois quand le jour n'existe pas, heure de l'ancre gardée, borne de fin
// exclue, avant l'ancre : le premier mois. Un test compare ce code à la fonction SQL sur une grille de dates.

export interface BillingMonth {
  start: Date;
  end: Date;
}

/** Début du mois n° k depuis l'ancre. */
function monthStart(anchor: Date, k: number): Date {
  const total = anchor.getUTCFullYear() * 12 + anchor.getUTCMonth() + k;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      year,
      month,
      Math.min(anchor.getUTCDate(), lastDay),
      anchor.getUTCHours(),
      anchor.getUTCMinutes(),
      anchor.getUTCSeconds(),
      anchor.getUTCMilliseconds(),
    ),
  );
}

/** Le mois de crédits qui contient `at`. Une date illisible lève. */
export function billingMonthAt(anchor: Date, at: Date): BillingMonth {
  if (Number.isNaN(anchor.getTime()) || Number.isNaN(at.getTime()))
    throw new RangeError('Date illisible');
  let k = Math.max(
    0,
    (at.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + at.getUTCMonth() - anchor.getUTCMonth(),
  );
  if (monthStart(anchor, k).getTime() > at.getTime()) k = Math.max(0, k - 1);
  return { start: monthStart(anchor, k), end: monthStart(anchor, k + 1) };
}
