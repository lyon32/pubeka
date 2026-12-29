// @vitest-environment happy-dom
// Choisir un compte publicitaire dans Réglages : l'étape Publier d'un brouillon relit son état « prêt à publier » au retour,
// au lieu de servir pendant une minute la lecture d'avant (« Choisis ton compte publicitaire »).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useActivateAdAccount } from './api';

const WS = '44444444-4444-4444-8444-444444444444';
const CAMPAIGN = '55555555-5555-4555-8555-555555555555';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useActivateAdAccount', () => {
  it('après le choix du compte, la lecture « prêt à publier » de chaque campagne est périmée (relue au retour)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'a2',
              meta_ad_account_id: 'act_100000000002',
              name: 'Lyon',
              currency: 'USD',
              has_payment_method: null,
              is_active: true,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        ),
      ),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = ['readiness', WS, CAMPAIGN];
    client.setQueryData(key, { meta: { ad_account: null, choose_ad_account: true } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useActivateAdAccount(WS), { wrapper });
    await act(async () => {
      result.current.mutate('a2');
      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true);
      });
    });
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  });
});
