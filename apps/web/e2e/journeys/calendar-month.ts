// Début + un mois civil, en UTC, comme le serveur (`billingMonthAt`, EC-PAY-09) : un début le 29, 30 ou 31 se borne au dernier jour du
// mois suivant (31/01 → 28/02), il ne déborde pas sur le mois d'après.
export function addCalendarMonth(start: Date): Date {
  const lastDay = new Date(
    Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 2, 0),
  ).getUTCDate();
  return new Date(
    Date.UTC(
      start.getUTCFullYear(),
      start.getUTCMonth() + 1,
      Math.min(start.getUTCDate(), lastDay),
      start.getUTCHours(),
      start.getUTCMinutes(),
      start.getUTCSeconds(),
      start.getUTCMilliseconds(),
    ),
  );
}
