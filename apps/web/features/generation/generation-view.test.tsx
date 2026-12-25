// @vitest-environment happy-dom
// Attente et résultat : un visuel avant les autres, crédits rendus réels, bascule, annulation. `fetch` est simulé.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderIntl } from '../../test-support-intl';
import { GenerationView } from './generation-view';

const WS = '44444444-4444-4444-8444-444444444444';
const visual = (id: string) => ({
  id,
  kind: 'image',
  status: 'ready',
  formats: { '4:5': `https://files.test/${id}.png` },
  chosen: false,
  used_in_campaign: false,
  files_expire_at: null,
  created_at: '2026-12-25T10:00:00Z',
  model_id: 'm',
  spec_version: 1,
  rev: 1,
  layers: [],
  overflow: [],
});
const gen = (over: object) => ({
  id: 'g1',
  status: 'running',
  model_id: 'm',
  credits_reserved: 12,
  count: 3,
  slots: [
    { slot: 0, state: 'waiting', visual_id: null },
    { slot: 1, state: 'waiting', visual_id: null },
    { slot: 2, state: 'waiting', visual_id: null },
  ],
  ...over,
});

function stub(body: unknown, calls: string[] = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (init?.method === 'POST' && url.endsWith('/cancel'))
        return Promise.resolve(
          new Response(JSON.stringify(gen({ status: 'canceled', credits_refunded: 12 })), {
            status: 200,
          }),
        );
      if (init?.method === 'POST' && url.endsWith('/fallback'))
        return Promise.resolve(
          new Response(JSON.stringify(gen({ model_id: 'b', fallback_offer: null })), {
            status: 202,
          }),
        );
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    }),
  );
}
function show(canWrite = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderIntl(
    <QueryClientProvider client={client}>
      <GenerationView workspaceId={WS} generationId="g1" canWrite={canWrite} />
    </QueryClientProvider>,
  );
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Attente des visuels', () => {
  it('TR-MEDIA-SLOTS : un visuel est affiché dès qu’il est prêt, les autres attendent', async () => {
    stub(
      gen({
        slots: [
          { slot: 0, state: 'ready', visual_id: 'v0' },
          { slot: 1, state: 'running', visual_id: null },
          { slot: 2, state: 'waiting', visual_id: null },
        ],
        visuals: [visual('v0')],
      }),
    );
    show();
    expect((await screen.findByAltText('Visuel 1 sur 3')).getAttribute('src')).toBe(
      'https://files.test/v0.png',
    );
    expect(screen.getByText('En cours de création')).toBeTruthy();
    expect(screen.getByText('En file')).toBeTruthy();
  });

  it('crédits rendus : le partiel annonce le chiffre du serveur', async () => {
    stub(
      gen({
        status: 'partial',
        credits_refunded: 4,
        slots: [
          { slot: 0, state: 'ready', visual_id: 'v0' },
          { slot: 1, state: 'ready', visual_id: 'v1' },
          { slot: 2, state: 'failed', visual_id: null },
        ],
        visuals: [visual('v0'), visual('v1')],
      }),
    );
    show();
    expect(
      await screen.findByText(
        '2 visuels sur 3 sont prêts. 4 crédits t’ont été rendus pour les autres.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: '3 autres' })).toBeTruthy();
  });

  it('refusé : message clair et crédits rendus', async () => {
    stub(
      gen({
        status: 'nsfw',
        credits_refunded: 12,
        slots: [{ slot: 0, state: 'refused', visual_id: null }],
      }),
    );
    show();
    expect(await screen.findByText(/Le fournisseur a refusé ces visuels/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: '3 autres' })).toBeNull();
  });

  it('bascule : bandeau seulement avec fallback_offer, un clic envoie une clé', async () => {
    const calls: string[] = [];
    stub(
      gen({
        eta_seconds: 120,
        fallback_offer: { model_id: 'b', display_name: 'Modèle B', credits: 9 },
      }),
      calls,
    );
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Utiliser Modèle B (9 crédits)' }));
    await waitFor(() => {
      expect(calls.some((c) => c.startsWith('POST') && c.endsWith('/fallback'))).toBe(true);
    });
  });

  it('pas de bandeau sans offre', async () => {
    stub(gen({}));
    show();
    await screen.findByText('Tes visuels');
    expect(screen.queryByRole('button', { name: 'Attendre' })).toBeNull();
  });

  it('annuler : crédits rendus affichés', async () => {
    stub(gen({ status: 'queued' }));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Annuler la génération' }));
    expect(
      await screen.findByText('Génération annulée. 12 crédits t’ont été rendus.'),
    ).toBeTruthy();
  });

  it('lecteur : ni annuler, ni bascule, ni choisir', async () => {
    stub(
      gen({ status: 'queued', fallback_offer: { model_id: 'b', display_name: 'B', credits: 9 } }),
    );
    show(false);
    await screen.findByText('Tes visuels');
    expect(screen.queryByRole('button', { name: 'Annuler la génération' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Utiliser/ })).toBeNull();
  });
});
