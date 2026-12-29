// 409 `page_lost` (APPFLOW §2.1) : chaque écran qui écrit dit la même chose, avec un chemin pour récupérer la Page.
import type { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, isPageLost } from '../../lib/api';
import { getQueryClient } from '../../lib/query-client';
import { checkoutErrorKind } from '../billing/payment-model';
import { failureFrom } from '../campaign-wizard/publish-errors';
import { startErrorKey } from '../campaign-wizard/sources-step';
import { choiceLinkOf, controlFailureOf } from '../campaigns/control-errors';
import { pageErrorKey } from '../meta-connection/pages-panel';

const lost = (): ApiError =>
  new ApiError(409, {
    type: 'x',
    title: 'conflict',
    status: 409,
    code: 'conflict',
    request_id: 'req_T',
    meta: { reason: 'page_lost' },
  });
const otherConflict = (): ApiError =>
  new ApiError(409, {
    type: 'x',
    title: 'conflict',
    status: 409,
    code: 'conflict',
    request_id: 'req_T',
    meta: { reason: 'stale_version' },
  });

describe('409 page_lost', () => {
  it('se reconnaît, et seulement lui', () => {
    expect(isPageLost(lost())).toBe(true);
    expect(isPageLost(otherConflict())).toBe(false);
    expect(isPageLost(new Error('x'))).toBe(false);
  });

  it('activation et changement de Pages : message « perdue »', () => {
    expect(pageErrorKey(lost())).toBe('lost');
    expect(pageErrorKey(otherConflict())).toBe('generic');
  });

  it('paiement avec choix de Pages : message dédié, pas « conflit » générique', () => {
    expect(checkoutErrorKind(lost())).toBe('page_lost');
  });

  it('création : message dédié', () => {
    expect(startErrorKey(lost())).toBe('page_lost');
  });

  it('publication : message dédié', () => {
    expect(failureFrom(lost()).kind).toBe('page_lost');
  });

  it('reprise et modification : message dédié avec lien pour reconnecter Meta', () => {
    const failure = controlFailureOf(lost());
    expect(failure.kind).toBe('page_lost');
    expect(choiceLinkOf(failure.kind)).toEqual({
      href: '/reglages/comptes-meta',
      action: 'page_lost_action',
    });
  });
});

describe('relecture des Pages', () => {
  it('une écriture refusée pour Page perdue relit les Pages et le choix avant paiement', async () => {
    const client: QueryClient = getQueryClient();
    const spy = vi.spyOn(client, 'invalidateQueries');
    await client
      .getMutationCache()
      .build(client, {
        mutationFn: () => Promise.reject(lost()),
      })
      .execute(undefined)
      .catch(() => undefined);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]?.[0]).toEqual({ queryKey: ['meta', 'pages'] });
  });
});
