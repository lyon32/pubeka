import { describe, expect, it } from 'vitest';
import { upgradeOffer } from './upgrade-offer';

const STARTER = { code: 'starter', price_xaf: 5000, monthly_credits: 10 };
const PRO = { code: 'pro', price_xaf: 12000, monthly_credits: 15 };
const BUSINESS = { code: 'business', price_xaf: 25000, monthly_credits: 30 };
// Payé le 6 janvier : la période finit le 6 février, la montée se fait le 23 janvier.
const SUB = { period_start: '2027-01-06T09:00:00.000Z', period_end: '2027-02-06T09:00:00.000Z' };
const JAN_23 = new Date('2027-01-23T12:00:00.000Z');

describe('TR-PAY-08 : offre de montée, tout calculé par le serveur', () => {
  it('Starter vers Pro : 7 000 au lieu de 12 000, économie 5 000, +5 crédits, 6 deviennent 11, 15 le mois suivant', () => {
    expect(
      upgradeOffer({ current: STARTER, target: PRO, sub: SUB, now: JAN_23, creditsNow: 6 }),
    ).toEqual({
      amountXaf: 7000,
      savingsXaf: 5000,
      extraCredits: 5,
      creditsNow: 6,
      creditsAfter: 11,
      nextMonthCredits: 15,
      periodEnd: '2027-02-06T09:00:00.000Z',
    });
  });

  it('Starter vers Business : 20 000, jamais une remise des crédits restants', () => {
    const offer = upgradeOffer({
      current: STARTER,
      target: BUSINESS,
      sub: SUB,
      now: JAN_23,
      creditsNow: 0,
    });
    expect(offer).toMatchObject({ amountXaf: 20000, extraCredits: 20, creditsAfter: 20 });
  });

  it('refuse une formule qui n’est pas plus chère', () => {
    expect(
      upgradeOffer({ current: PRO, target: STARTER, sub: SUB, now: JAN_23, creditsNow: 6 }),
    ).toBeNull();
    expect(
      upgradeOffer({ current: PRO, target: PRO, sub: SUB, now: JAN_23, creditsNow: 6 }),
    ).toBeNull();
  });

  it('EC-PAY-09 : rien à offrir quand la fin de l’abonnement dépasse le mois en cours (la base la refuse)', () => {
    const tooLong = { ...SUB, period_end: '2027-03-06T09:00:00.000Z' };
    expect(
      upgradeOffer({ current: STARTER, target: PRO, sub: tooLong, now: JAN_23, creditsNow: 6 }),
    ).toBeNull();
  });

  it('une période née un 31 reste offrable : 31/01 vers 28/02', () => {
    const born31 = {
      period_start: '2027-01-31T09:00:00.000Z',
      period_end: '2027-02-28T09:00:00.000Z',
    };
    expect(
      upgradeOffer({
        current: STARTER,
        target: PRO,
        sub: born31,
        now: new Date('2027-02-10T09:00:00.000Z'),
        creditsNow: 3,
      }),
    ).toMatchObject({ amountXaf: 7000, creditsAfter: 8 });
  });

  it('une différence de crédits négative n’enlève jamais de crédits', () => {
    const odd = { code: 'pro', price_xaf: 12000, monthly_credits: 8 };
    expect(
      upgradeOffer({ current: STARTER, target: odd, sub: SUB, now: JAN_23, creditsNow: 6 }),
    ).toMatchObject({ extraCredits: 0, creditsAfter: 6 });
  });
});
