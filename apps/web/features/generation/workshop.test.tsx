// @vitest-environment happy-dom
// Atelier et détail : expiré grisé, état vide, ancien visuel v0, débordement, avant / après avec Annuler. `fetch` est simulé.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderIntl } from '../../test-support-intl';
import { VisualDetail } from './visual-detail';
import { VisualsWorkshop } from './visuals-workshop';

const nav = vi.hoisted(() => ({ replace: vi.fn(), search: '' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: nav.replace }),
  usePathname: () => '/visuels',
  useSearchParams: () => new URLSearchParams(nav.search),
}));

const WS = '44444444-4444-4444-8444-444444444444';
const visual = (id: string, over: object = {}) => ({
  id,
  kind: 'image',
  status: 'ready',
  formats: { '4:5': `https://files.test/${id}.png` },
  chosen: false,
  used_in_campaign: false,
  files_expire_at: null,
  created_at: '2026-12-20T10:00:00Z',
  model_id: 'm1',
  spec_version: 1,
  rev: 1,
  layers: [{ role: 'price', text: '5 000' }],
  overflow: [],
  ...over,
});

function stub(
  handler: (url: string, init?: RequestInit) => unknown,
  calls: { url: string; body: unknown }[] = [],
) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      calls.push({
        url,
        body:
          init?.body === undefined
            ? undefined
            : JSON.parse(typeof init.body === 'string' ? init.body : '{}'),
      });
      const out = handler(url, init);
      return Promise.resolve(new Response(JSON.stringify(out), { status: 200 }));
    }),
  );
  return calls;
}
const wrap = (ui: React.ReactNode) =>
  renderIntl(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {ui}
    </QueryClientProvider>,
  );
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Atelier', () => {
  it('état vide : invitation à créer', async () => {
    stub(() => ({ data: [] }));
    wrap(<VisualsWorkshop workspaceId={WS} canWrite />);
    expect(await screen.findByText(/Aucun visuel\. Crée ton premier visuel/)).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'Créer un visuel' })).toHaveLength(1);
  });

  it('TR-MEDIA-EXPIRED : un visuel supprimé est grisé et sans image', async () => {
    stub(() => ({ data: [visual('v1', { status: 'expired', formats: {} })] }));
    wrap(<VisualsWorkshop workspaceId={WS} canWrite />);
    const item = await screen.findByRole('listitem');
    expect(item.querySelector('.grayscale')).not.toBeNull();
    // Ses fichiers n'existent plus : rien à ouvrir, donc pas de lien.
    expect(screen.queryByRole('link', { name: /Ouvrir le visuel du/ })).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('lecteur : pas de bouton Nouveau visuel', async () => {
    stub(() => ({ data: [visual('v1')] }));
    wrap(<VisualsWorkshop workspaceId={WS} canWrite={false} />);
    await screen.findByRole('link', { name: /Ouvrir le visuel du/ });
    expect(screen.queryByRole('link', { name: 'Nouveau visuel' })).toBeNull();
  });
});

describe('Détail', () => {
  it('TR-MEDIA-V0 : un visuel d’avant les calques ne se modifie pas', async () => {
    stub(() => visual('v0', { spec_version: 0, layers: [] }));
    wrap(<VisualDetail workspaceId={WS} visualId="v0" canWrite />);
    expect(await screen.findByText(/pas le modifier/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Enregistrer les textes' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Créer le format/ })).toBeNull();
  });

  it('débordement : message clair, rien n’est enregistré', async () => {
    stub((url, init) =>
      init?.method === 'POST'
        ? {
            type: 'layers',
            saved: false,
            overflow: [{ role: 'price', reason: 'too_long', min_font_px: 18 }],
            visual: visual('v1'),
          }
        : visual('v1'),
    );
    wrap(<VisualDetail workspaceId={WS} visualId="v1" canWrite />);
    fireEvent.change(await screen.findByLabelText('Prix'), {
      target: { value: '5 000 000 000 000' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Enregistrer les textes' }));
    expect(await screen.findByText(/est trop long pour tenir/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Garder' })).toBeNull();
  });

  it('avant / après : Annuler renvoie le texte d’avant, à 0 crédit', async () => {
    let current = visual('v1');
    const calls = stub((url, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as {
          layers: { value: string }[];
        };
        current = visual('v1', { layers: [{ role: 'price', text: body.layers[0]?.value }] });
        return { type: 'layers', saved: true, overflow: [], visual: current };
      }
      return current;
    });
    wrap(<VisualDetail workspaceId={WS} visualId="v1" canWrite />);
    fireEvent.change(await screen.findByLabelText('Prix'), { target: { value: '6 000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enregistrer les textes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Annuler' }));
    await waitFor(() => {
      const posts = calls.filter((c) => c.body !== undefined);
      expect(posts[1]?.body).toEqual({
        layers: [{ role: 'price', op: 'set_text', value: '5 000' }],
      });
    });
  });

  // Les adresses de téléchargement ne viennent QUE du détail : la réponse d'une modification n'en porte pas. Après un
  // enregistrement, le lien « Télécharger le format 4:5 » doit revenir (défaut vu en sombre à 1280 px : il disparaissait).
  it('B3 : après « Enregistrer les textes », le lien de téléchargement du détail est relu et reste là', async () => {
    const downloads = { '4:5': 'https://dl.test/v1-4x5.png' };
    stub((url, init) =>
      init?.method === 'POST'
        ? { type: 'layers', saved: true, overflow: [], visual: visual('v1') }
        : { ...visual('v1'), download_urls: downloads },
    );
    wrap(<VisualDetail workspaceId={WS} visualId="v1" canWrite />);
    expect(
      (await screen.findByRole('link', { name: 'Télécharger le format 4:5' })).getAttribute('href'),
    ).toBe(downloads['4:5']);
    fireEvent.change(screen.getByLabelText('Prix'), { target: { value: '6 000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enregistrer les textes' }));
    await screen.findByRole('button', { name: 'Annuler' });
    expect(
      (await screen.findByRole('link', { name: 'Télécharger le format 4:5' })).getAttribute('href'),
    ).toBe(downloads['4:5']);
  });

  it('visual_published : la modification des textes est refusée, on propose un visuel similaire', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) =>
        Promise.resolve(
          init?.method === 'POST'
            ? new Response(
                JSON.stringify({
                  type: 'x',
                  title: 'conflict',
                  status: 409,
                  code: 'conflict',
                  request_id: 'req_T',
                  meta: { reason: 'visual_published' },
                  errors: [],
                }),
                { status: 409, headers: { 'content-type': 'application/json' } },
              )
            : new Response(JSON.stringify(visual('v1')), { status: 200 }),
        ),
      ),
    );
    wrap(<VisualDetail workspaceId={WS} visualId="v1" canWrite />);
    fireEvent.change(await screen.findByLabelText('Prix'), { target: { value: '6 000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enregistrer les textes' }));
    expect(await screen.findByText('Ce visuel est dans une pub publiée')).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Créer un visuel similaire' }).getAttribute('href'),
    ).toBe('/visuels/nouveau?similaire=v1');
    // Pas de message « non enregistré » en double.
    expect(screen.queryByText(/Les textes n’ont pas été enregistrés/)).toBeNull();
  });

  it('espace en lecture seule : aucune action de modification', async () => {
    stub(() => visual('v1'));
    wrap(<VisualDetail workspaceId={WS} visualId="v1" canWrite={false} />);
    await screen.findByText(/lecture seule/);
    expect(screen.queryByRole('button', { name: 'Enregistrer les textes' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Proposer des visuels similaires' })).toBeNull();
  });
});

describe("Atelier : filtre dans l'adresse", () => {
  it("choisir un filtre écrit l'adresse ; l'adresse relue règle le filtre et la requête", async () => {
    nav.replace.mockClear();
    nav.search = '';
    const calls = stub(() => ({ data: [visual('v1')] }));
    wrap(<VisualsWorkshop workspaceId={WS} canWrite />);
    await screen.findByRole('link', { name: /Ouvrir le visuel du/ });
    fireEvent.click(screen.getByRole('radio', { name: 'Utilisés en campagne' }));
    expect(nav.replace).toHaveBeenCalledWith('/visuels?filtre=used', { scroll: false });
    cleanup();
    nav.search = 'filtre=used&supprimes=1';
    wrap(<VisualsWorkshop workspaceId={WS} canWrite />);
    await waitFor(() => {
      expect(
        screen.getByRole<HTMLInputElement>('radio', { name: 'Utilisés en campagne' }).checked,
      ).toBe(true);
    });
    expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(true);
    await waitFor(() => {
      expect(
        calls.some((c) => c.url.includes('filter=used') && c.url.includes('include_expired=true')),
      ).toBe(true);
    });
    nav.search = '';
  });
});
