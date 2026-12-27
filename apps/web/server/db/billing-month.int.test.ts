// EC-PAY-09 : la règle TypeScript (`billingMonthAt`) et la fonction SQL `private.billing_month` donnent le même mois sur une
// grille d'ancres (31, 30, 29 du mois, bissextile, heures et millisecondes) et de dates autour des frontières.
import { billingMonthAt } from '@pubeka/core';
import { queryTestDb } from '@pubeka/testing';
import { describe, expect, it } from 'vitest';

const anchors = [
  '2026-01-31T10:30:15.123Z',
  '2026-01-30T00:00:00.000Z',
  '2026-01-29T23:59:59.999Z',
  '2024-02-29T08:00:00.000Z',
  '2026-03-31T00:00:00.000Z',
  '2026-12-31T23:00:00.000Z',
  '2026-05-15T12:00:00.000Z',
];
const DAY = 86_400_000;

function dates(anchor: string): string[] {
  const a = new Date(anchor).getTime();
  const out = new Set<string>([new Date(a - 40 * DAY).toISOString()]);
  for (let k = 0; k <= 26; k += 1) {
    const mid = billingMonthAt(new Date(anchor), new Date(a + k * 30.5 * DAY)).end.getTime();
    for (const d of [-DAY, -1, 0, 1, DAY, 15 * DAY]) out.add(new Date(mid + d).toISOString());
  }
  return [...out];
}

describe('EC-PAY-09 : mois de crédits, TypeScript = SQL', () => {
  it('même début et même fin sur toute la grille', async () => {
    const cases = anchors.flatMap((anchor) => dates(anchor).map((at) => ({ anchor, at })));
    expect(cases.length).toBeGreaterThan(300);
    const rows = await queryTestDb<{ n: number; s: string; e: string }>(
      `select c.n::int as n,
              to_char(m.month_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as s,
              to_char(m.month_end at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as e
       from jsonb_to_recordset($1::jsonb) as c(n int, a text, t text),
            lateral private.billing_month(c.a::timestamptz, c.t::timestamptz) m
       order by c.n`,
      [JSON.stringify(cases.map((c, n) => ({ n, a: c.anchor, t: c.at })))],
    );
    expect(rows).toHaveLength(cases.length);
    const diffs = rows.filter((row) => {
      const c = cases[row.n];
      if (c === undefined) return true;
      const ts = billingMonthAt(new Date(c.anchor), new Date(c.at));
      return ts.start.toISOString() !== row.s || ts.end.toISOString() !== row.e;
    });
    expect(diffs).toEqual([]);
  });
});
