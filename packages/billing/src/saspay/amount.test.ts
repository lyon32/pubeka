import { describe, expect, it } from 'vitest';
import { parseDecimalAmount, toDecimalText } from './amount';

describe('TR-SEC-05 : montants SasPay, des entiers de francs CFA sans flottant', () => {
  it('écrit un entier en texte à deux décimales', () => {
    expect(toDecimalText(7000)).toBe('7000.00');
    expect(toDecimalText(1)).toBe('1.00');
  });

  it.each([0, -5, 7000.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    'refuse d’envoyer %s',
    (value) => {
      expect(() => toDecimalText(value)).toThrow(RangeError);
    },
  );

  it.each([
    ['7000.00', 7000],
    ['7000', 7000],
    ['0.00', 0],
    ['12000.0', 12000],
  ])('lit %s comme l’entier %i', (text, expected) => {
    expect(parseDecimalAmount(text)).toBe(expected);
  });

  it('garde un montant à centimes non entier tel quel : la base le refuse (debited_invalid)', () => {
    expect(parseDecimalAmount('7237.50')).toBe(7237.5);
    expect(Number.isInteger(parseDecimalAmount('7237.50'))).toBe(false);
  });

  it.each(['', 'abc', '-1', '1e3', '1,5', ' 7000', '7000.', '.5', '9007199254740993'])(
    'refuse « %s »',
    (text) => {
      expect(parseDecimalAmount(text)).toBeUndefined();
    },
  );
});
