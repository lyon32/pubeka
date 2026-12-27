import { describe, expect, it } from 'vitest';
import type { PlanCode } from '../context';
import { campaignsLimitOf, type PlanLimits } from './plan-limits';

const limits = new Map<PlanCode, PlanLimits>([
  ['starter', { max_members: 1, max_pages: 1, campaigns_per_period: 2 }],
  ['pro', { max_members: 2, max_pages: 3, campaigns_per_period: 5 }],
]);

describe('campaignsLimitOf (S24, décision 6)', () => {
  it('0 sans essai ni formule', () => {
    expect(campaignsLimitOf(null, limits, 1)).toBe(0);
  });
  it('la limite de l’essai pendant l’essai, même si la ligne porte une formule', () => {
    expect(campaignsLimitOf({ status: 'trialing', limitsOf: 'pro' }, limits, 1)).toBe(1);
  });
  it('sinon celle de la formule', () => {
    expect(campaignsLimitOf({ status: 'active', limitsOf: 'pro' }, limits, 1)).toBe(5);
    expect(campaignsLimitOf({ status: 'canceled', limitsOf: 'starter' }, limits, 1)).toBe(2);
  });
});
