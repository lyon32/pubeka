// @vitest-environment happy-dom
// Choix d'un visuel (APPFLOW §8.4 → §8.5) : la lecture « prêt à publier » gardée en mémoire décrit l'ANCIENNE image. Après le choix elle
// ne doit pas survivre, sinon l'Aperçu montrerait un instant la photo de la campagne sous la légende « Ton visuel ».
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readinessKey } from './publish-api';
import { useChooseCampaignVisual } from './visual-api';

const WS = '44444444-4444-4444-8444-444444444444';
const CAMPAIGN = '55555555-5555-4555-8555-555555555555';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useChooseCampaignVisual', () => {
  it('EC-VIS : après le choix, la lecture « prêt » de l’ancienne image est retirée de la mémoire (pas servie périmée)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              id: CAMPAIGN,
              status: 'draft',
              version: 5,
              name: 'Ma campagne',
              editable: true,
              visual_id: '77777777-7777-4777-8777-777777777772',
              copy: { headline: 'Baskets' },
              cost: { status: 'incomplete' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        ),
      ),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(readinessKey(WS, CAMPAIGN), { visual: { status: 'ready', url: 'photo' } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useChooseCampaignVisual(WS, CAMPAIGN), { wrapper });
    await act(async () => {
      result.current.mutate({ version: 4, visualId: '77777777-7777-4777-8777-777777777772' });
      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true);
      });
    });
    expect(client.getQueryData(readinessKey(WS, CAMPAIGN))).toBeUndefined();
  });
});
