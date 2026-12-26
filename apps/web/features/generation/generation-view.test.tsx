// @vitest-environment happy-dom
// Attente et résultat : un visuel avant les autres, crédits rendus réels, bascule, annulation. `fetch` est simulé.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderIntl } from '../../test-support-intl';
import { GenerationView, type EmbeddedChoice } from './generation-view';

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
function show(canWrite = true, embedded?: EmbeddedChoice, locale: 'fr' | 'en' = 'fr') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderIntl(
    <QueryClientProvider client={client}>
      <GenerationView
        workspaceId={WS}
        generationId="g1"
        canWrite={canWrite}
        {...(embedded === undefined ? {} : { embedded })}
      />
    </QueryClientProvider>,
    locale,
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
    expect(within(screen.getByRole('list')).getByText('En cours de création')).toBeTruthy();
    expect(screen.getByText('En file')).toBeTruthy();
  });

  it('TR-PRF-07 la position dans la file s’affiche avec le temps estimé (3 devant = 4e place), en français', async () => {
    stub(gen({ status: 'queued', queue_position: 3, eta_seconds: 40 }));
    show();
    expect((await screen.findAllByText('En file · position 4')).length).toBe(3);
    // Le bandeau dit la même place que les cases.
    expect(screen.getByRole('status').textContent).toContain('En file · position 4');
    expect(screen.getAllByText('~40 s').length).toBe(3);
  });

  it('TR-PRF-07 la position dans la file s’affiche aussi en anglais', async () => {
    stub(gen({ status: 'queued', queue_position: 3, eta_seconds: 40 }));
    show(true, undefined, 'en');
    expect((await screen.findAllByText('In queue · position 4')).length).toBe(3);
  });

  it('TR-PRF-07 personne devant : « première place », jamais « position 0 » ni « position 1 »', async () => {
    stub(gen({ status: 'queued', queue_position: 0, eta_seconds: 40 }));
    show();
    expect((await screen.findAllByText('En file · première place')).length).toBe(3);
    expect(screen.getByRole('status').textContent).toContain('En file · première place');
    expect(screen.queryByText(/position/)).toBeNull();
    cleanup();
    show(true, undefined, 'en');
    expect((await screen.findAllByText('In queue · next up')).length).toBe(3);
  });

  it('TR-PRF-07 position inconnue (Higgsfield) : « En file » et le temps, rien d’inventé', async () => {
    stub(gen({ status: 'queued', queue_position: null, eta_seconds: 40 }));
    show();
    expect((await screen.findAllByText('En file')).length).toBe(3);
    expect(screen.getAllByText('~40 s').length).toBe(3);
    expect(screen.queryByText(/position/)).toBeNull();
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
        '2 visuels sur 3 sont prêts. 4 crédits t’ont été rendus pour l’autre.',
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

  // Accords : un seul visuel manquant, un seul crédit, un seul visuel demandé (B2).
  it.each([
    [1, '1 visuel sur 3 est prêt. 2 crédits t’ont été rendus pour les autres.', 2],
    [2, '2 visuels sur 3 sont prêts. 1 crédit t’a été rendu pour l’autre.', 1],
  ])('accord du partiel : %i prêt(s) sur 3', async (ready, text, refunded) => {
    const slots = [0, 1, 2].map((i) =>
      i < ready
        ? { slot: i, state: 'ready', visual_id: `v${String(i)}` }
        : { slot: i, state: 'failed', visual_id: null },
    );
    stub(
      gen({
        status: 'partial',
        credits_refunded: refunded,
        slots,
        visuals: slots.flatMap((x) => (x.visual_id === null ? [] : [visual(x.visual_id)])),
      }),
    );
    show();
    expect(await screen.findByText(text)).toBeTruthy();
  });

  it('accord en anglais : un crédit, un visuel manquant', async () => {
    stub(
      gen({
        status: 'partial',
        credits_refunded: 1,
        slots: [
          { slot: 0, state: 'ready', visual_id: 'v0' },
          { slot: 1, state: 'ready', visual_id: 'v1' },
          { slot: 2, state: 'failed', visual_id: null },
        ],
        visuals: [visual('v0'), visual('v1')],
      }),
    );
    show(true, undefined, 'en');
    expect(
      await screen.findByText(
        '2 visuals out of 3 are ready. 1 credit was returned for the other one.',
      ),
    ).toBeTruthy();
  });

  it('un seul visuel demandé : « Ton visuel est prêt. »', async () => {
    stub(
      gen({
        status: 'completed',
        count: 1,
        slots: [{ slot: 0, state: 'ready', visual_id: 'v0' }],
        visuals: [visual('v0')],
      }),
    );
    show();
    expect(await screen.findByText('Ton visuel est prêt.')).toBeTruthy();
  });

  describe('dans l’assistant (embedded)', () => {
    const done = () =>
      gen({
        status: 'completed',
        slots: [
          { slot: 0, state: 'ready', visual_id: 'v0' },
          { slot: 1, state: 'ready', visual_id: 'v1' },
          { slot: 2, state: 'failed', visual_id: null },
        ],
        visuals: [visual('v0'), visual('v1')],
      });
    it('un bouton « Utiliser ce visuel » par visuel prêt, aucun lien qui fait quitter l’étape', async () => {
      stub(done());
      const onUse = vi.fn();
      show(true, { onUse, usingId: null, onRestart: vi.fn() });
      fireEvent.click(await screen.findByRole('button', { name: 'Utiliser le visuel 2' }));
      expect(onUse).toHaveBeenCalledExactlyOnceWith('v1');
      expect(screen.queryByRole('link')).toBeNull();
      expect(screen.queryByRole('button', { name: /^Choisir$/ })).toBeNull();
    });

    it('pendant l’enregistrement, tous les boutons attendent', async () => {
      stub(done());
      show(true, { onUse: vi.fn(), usingId: 'v0', onRestart: vi.fn() });
      const first = await screen.findByRole('button', { name: 'Utiliser le visuel 1' });
      expect(first.hasAttribute('disabled')).toBe(true);
      expect(first.textContent).toBe('Enregistrement…');
      expect(
        screen.getByRole('button', { name: 'Utiliser le visuel 2' }).hasAttribute('disabled'),
      ).toBe(true);
    });

    it('aucun visuel prêt : on propose de recommencer', async () => {
      stub(
        gen({
          status: 'failed',
          credits_refunded: 12,
          slots: [{ slot: 0, state: 'failed', visual_id: null }],
        }),
      );
      const onRestart = vi.fn();
      show(true, { onUse: vi.fn(), usingId: null, onRestart });
      fireEvent.click(await screen.findByRole('button', { name: 'Créer un autre visuel' }));
      expect(onRestart).toHaveBeenCalledOnce();
    });

    it('lecteur : rien d’activable', async () => {
      stub(done());
      show(false, { onUse: vi.fn(), usingId: null, onRestart: vi.fn() });
      const button = await screen.findByRole('button', { name: 'Utiliser le visuel 1' });
      expect(button.hasAttribute('disabled')).toBe(true);
    });
  });
});
