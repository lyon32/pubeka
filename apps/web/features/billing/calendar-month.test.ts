// Le mois civil des parcours coïncide avec celui du serveur (EC-PAY-09) : un début tardif ne déborde pas.
import { describe, expect, it } from 'vitest';
import { addCalendarMonth } from '../../e2e/journeys/calendar-month';

const plus = (iso: string) => addCalendarMonth(new Date(iso)).toISOString();

describe('addCalendarMonth', () => {
  it.each([
    ['2027-01-31T10:20:30.000Z', '2027-02-28T10:20:30.000Z'],
    ['2027-01-30T00:00:00.000Z', '2027-02-28T00:00:00.000Z'],
    ['2026-12-31T23:59:59.000Z', '2027-01-31T23:59:59.000Z'],
    ['2028-01-31T12:00:00.000Z', '2028-02-29T12:00:00.000Z'],
    ['2027-03-31T00:00:00.000Z', '2027-04-30T00:00:00.000Z'],
    ['2027-01-15T08:00:00.000Z', '2027-02-15T08:00:00.000Z'],
  ])('%s → %s', (start, end) => {
    expect(plus(start)).toBe(end);
  });
});
