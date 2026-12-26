// @vitest-environment happy-dom
// Panneau « Créer un visuel » : coût, solde insuffisant, un clic = une génération, catalogue vide. `fetch` est simulé.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderIntl } from '../../test-support-intl';
import { CreateVisualPanel } from './create-panel';

const WS = '44444444-4444-4444-8444-444444444444';
const model = (id: string, standard: number, high: number, extra = {}) => ({
  id,
  display_name: `Modèle ${id}`,
  provider: 'fal',
  capabilities: ['c1_text_to_image'],
  levels: [
    { level: 'standard', credits: standard, est_seconds: 20 },
    { level: 'high', credits: high, est_seconds: 40 },
  ],
  ...extra,
});

function stub(models: unknown[], credits: number, post?: (key: string | null) => void) {
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const json = (b: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(b), { status }));
    if (url.includes('/media-models')) return json({ data: models });
    if (url.includes('/credits/balance')) return json({ credits });
    if (url.includes('/generations') && init?.method === 'POST') {
      post?.(new Headers(init.headers).get('idempotency-key'));
      return json(
        { id: 'g1', status: 'queued', model_id: 'a', credits_reserved: 12, count: 3, slots: [] },
        202,
      );
    }
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function show(onDone = vi.fn(), canWrite = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderIntl(
    <QueryClientProvider client={client}>
      <CreateVisualPanel workspaceId={WS} canWrite={canWrite} onDone={onDone} />
    </QueryClientProvider>,
  );
  return onDone;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Créer un visuel', () => {
  it('TR-MEDIA-COST : le coût suit la qualité et les crédits restants sont montrés', async () => {
    stub([model('a', 4, 9, { recommended: true })], 30);
    show();
    expect(await screen.findByText('Il t’en restera 18')).toBeTruthy(); // 30 − 12
    fireEvent.click(screen.getByRole('radio', { name: /Haute qualité/ }));
    expect(await screen.findByText('Il t’en restera 3')).toBeTruthy(); // 30 − 27
  });

  it('solde insuffisant : « Il te manque X crédits », bouton désactivé, modèle moins cher proposé', async () => {
    stub([model('a', 4, 9, { recommended: true }), model('b', 1, 2)], 6);
    show();
    expect(await screen.findByText('Il te manque 6 crédits.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choisir un modèle moins cher' })).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Générer 3 visuels' }).disabled,
    ).toBe(true);
  });

  it('solde insuffisant sans modèle moins cher : pas de bouton qui ne mène nulle part', async () => {
    stub([model('a', 4, 9, { recommended: true })], 6);
    show();
    await screen.findByText('Il te manque 6 crédits.');
    expect(screen.queryByRole('button', { name: 'Choisir un modèle moins cher' })).toBeNull();
  });

  it('EC-IDEMP : deux clics rapides = une seule génération', async () => {
    const keys: (string | null)[] = [];
    stub([model('a', 4, 9)], 30, (k) => keys.push(k));
    const done = show();
    // « sans photo » : aucune photo exigée
    fireEvent.click(await screen.findByRole('radio', { name: /Un visuel sans photo/ }));
    const button = await screen.findByRole('button', { name: 'Générer 3 visuels' });
    await waitFor(() => {
      expect((button as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => {
      expect(done).toHaveBeenCalledWith('g1');
    });
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('catalogue vide : message honnête, rien à générer', async () => {
    stub([], 30);
    show();
    expect(await screen.findByText(/Aucun modèle n’est disponible/)).toBeTruthy();
  });

  it('lecteur ou espace en lecture seule : aucune action qui échoue', () => {
    stub([model('a', 4, 9)], 30);
    show(vi.fn(), false);
    expect(screen.queryByRole('button', { name: 'Générer 3 visuels' })).toBeNull();
  });

  it('vidéo : « Bientôt », non cliquable', async () => {
    stub([model('a', 4, 9)], 30);
    show();
    const video = (await screen.findByText('Une vidéo')).closest('[aria-disabled]');
    expect(video?.getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByRole('radio', { name: /Une vidéo/ })).toBeNull();
  });

  it('EC-CRED : pendant l’envoi le solde reste figé (pas de coût retiré deux fois)', async () => {
    let credits = 40;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const json = (b: unknown, status = 200) =>
        Promise.resolve(new Response(JSON.stringify(b), { status }));
      if (url.includes('/media-models'))
        return json({ data: [model('a', 2, 4, { recommended: true })] });
      if (url.includes('/credits/balance')) return json({ credits });
      if (init?.method === 'POST') {
        credits = 34; // la réservation a déjà eu lieu côté serveur
        return new Promise<Response>(() => undefined); // l'envoi reste en cours
      }
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    show();
    fireEvent.click(await screen.findByRole('radio', { name: /Un visuel sans photo/ }));
    expect(await screen.findByText('Il t’en restera 34')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Générer 3 visuels' }));
    await screen.findByRole('button', { name: /Envoi en cours/ });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('Il t’en restera 28')).toBeNull();
    expect(screen.getByText('Il t’en restera 34')).toBeTruthy();
  });

  it('les réponses partent en anglais fixe, quelle que soit la langue de l’écran', async () => {
    const bodies: unknown[] = [];
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const json = (b: unknown, status = 200) =>
        Promise.resolve(new Response(JSON.stringify(b), { status }));
      if (url.includes('/media-models')) return json({ data: [model('a', 2, 4)] });
      if (url.includes('/credits/balance')) return json({ credits: 40 });
      if (init?.method === 'POST') {
        bodies.push(JSON.parse(typeof init.body === 'string' ? init.body : '{}'));
        return json(
          { id: 'g1', status: 'queued', model_id: 'a', credits_reserved: 6, count: 3, slots: [] },
          202,
        );
      }
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    show();
    fireEvent.click(await screen.findByRole('radio', { name: /Un visuel sans photo/ }));
    fireEvent.click(screen.getByText('Pour que le visuel te ressemble'));
    fireEvent.click(screen.getByRole('radio', { name: 'Épuré' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Peu importe' }));
    const button = await screen.findByRole('button', { name: 'Générer 3 visuels' });
    await waitFor(() => {
      expect((button as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(button);
    await waitFor(() => {
      expect(bodies).toHaveLength(1);
    });
    expect((bodies[0] as { answers: unknown }).answers).toEqual([
      { question_id: 'style', answer: 'clean, minimal style' },
    ]);
  });

  describe('envoi d’image et erreurs (B5)', () => {
    const problem = (code: string, status: number, meta: Record<string, unknown> = {}) =>
      new Response(
        JSON.stringify({
          type: 'x',
          title: code,
          status,
          code,
          request_id: 'req_T',
          meta,
          errors: [],
        }),
        { status, headers: { 'content-type': 'application/json' } },
      );
    function stubUpload(
      handler: (url: string, init?: RequestInit) => Response | undefined,
      models: unknown[] = [model('a', 4, 9)],
    ) {
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string, init?: RequestInit) => {
          const custom = handler(url, init);
          if (custom !== undefined) return Promise.resolve(custom);
          const ok = (b: unknown) => Promise.resolve(new Response(JSON.stringify(b)));
          if (url.includes('/media-models')) return ok({ data: models });
          if (url.includes('/credits/balance')) return ok({ credits: 30 });
          return Promise.resolve(new Response(null, { status: 404 }));
        }),
      );
    }
    const pick = (name: string, type: string, size = 10) => {
      const file = new File([new Uint8Array(size)], name, { type });
      const input = document.querySelector('input[type="file"]');
      if (!(input instanceof HTMLInputElement)) throw new TypeError('champ fichier attendu');
      fireEvent.change(input, { target: { files: [file] } });
    };

    it('mauvais format : message clair, rien n’est envoyé', async () => {
      const calls: string[] = [];
      stubUpload((url) => {
        calls.push(url);
        return undefined;
      });
      show();
      await screen.findByText('Ajoute la photo de ton produit pour continuer.');
      pick('notes.txt', 'text/plain');
      expect(await screen.findAllByText(/Ce format n’est pas accepté/)).toBeTruthy();
      expect(calls.some((u) => u.includes('/uploads'))).toBe(false);
    });

    it('fichier trop lourd : le serveur refuse, la limite est dite en Mo', async () => {
      stubUpload((url) =>
        url.includes('/uploads')
          ? problem('file_too_large', 413, { max_bytes: 10_485_760 })
          : undefined,
      );
      show();
      await screen.findByText('Ajoute la photo de ton produit pour continuer.');
      pick('gros.jpg', 'image/jpeg');
      expect(await screen.findAllByText(/pèse plus de 10 Mo/)).toBeTruthy();
    });

    it('échec d’envoi : « Réessayer » est proposé et la génération reste bloquée', async () => {
      stubUpload((url, init) => {
        if (url.includes('/uploads') && init?.method === 'POST')
          return new Response(
            JSON.stringify({
              upload_url: 'https://storage.test/put',
              file_path: 'p/x.jpg',
              expires_at: '2026-12-26T10:00:00Z',
            }),
          );
        if (url === 'https://storage.test/put') return new Response(null, { status: 500 });
        return undefined;
      });
      show();
      await screen.findByText('Ajoute la photo de ton produit pour continuer.');
      pick('ok.jpg', 'image/jpeg');
      expect(
        await screen.findByText('Une image n’est pas partie. Réessaie ou retire-la.'),
      ).toBeTruthy();
      expect(screen.getAllByRole('button', { name: /Réessayer/ }).length).toBeGreaterThan(0);
      expect(
        screen.getByRole('button', { name: 'Générer 3 visuels' }).hasAttribute('disabled'),
      ).toBe(true);
    });

    it('product_photo_gone : la photo d’origine a disparu, on demande de la renvoyer', async () => {
      stubUpload((url, init) =>
        url.includes('/generations') && init?.method === 'POST'
          ? problem('gone', 410, { reason: 'product_photo_gone' })
          : undefined,
      );
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderIntl(
        <QueryClientProvider client={client}>
          <CreateVisualPanel workspaceId={WS} canWrite similarToVisualId="v-old" onDone={vi.fn()} />
        </QueryClientProvider>,
      );
      const button = await screen.findByRole('button', { name: 'Générer 3 visuels' });
      await waitFor(() => {
        expect(button.hasAttribute('disabled')).toBe(false);
      });
      fireEvent.click(button);
      expect(
        await screen.findByText('La photo d’origine n’est plus disponible. Ajoute-la de nouveau.'),
      ).toBeTruthy();
      expect(await screen.findByText('Ajouter la photo de ton produit')).toBeTruthy();
    });

    describe('photo de la campagne (étape Sources)', () => {
      const PHOTO_URL = 'https://storage.test/signed/photo.jpg';
      function showWithPhoto(locale?: 'en') {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        renderIntl(
          <QueryClientProvider client={client}>
            <CreateVisualPanel
              workspaceId={WS}
              canWrite
              embedded
              campaignId="c1"
              campaignPhotoUrl={PHOTO_URL}
              onDone={vi.fn()}
            />
          </QueryClientProvider>,
          locale,
        );
      }

      it('TR-VIS-PHOTO : la photo de la campagne est montrée comme choisie, Générer est actif, rien n’est redemandé', async () => {
        const bodies: Record<string, unknown>[] = [];
        stubUpload((url, init) => {
          if (url.includes('/generations') && init?.method === 'POST') {
            bodies.push(
              JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<
                string,
                unknown
              >,
            );
            return new Response(
              JSON.stringify({ id: 'g1', status: 'queued', credits_reserved: 12, count: 3 }),
              { status: 202 },
            );
          }
          return undefined;
        });
        showWithPhoto();
        expect(await screen.findByText('La photo de ta campagne')).toBeTruthy();
        expect(screen.getByRole('img', { name: 'Photo de ta campagne' }).getAttribute('src')).toBe(
          PHOTO_URL,
        );
        expect(screen.queryByText('Ajoute la photo de ton produit pour continuer.')).toBeNull();
        expect(screen.queryByText('Ajouter la photo de ton produit')).toBeNull();
        const button = await screen.findByRole('button', { name: 'Générer 3 visuels' });
        await waitFor(() => {
          expect(button.hasAttribute('disabled')).toBe(false);
        });
        fireEvent.click(button);
        await waitFor(() => {
          expect(bodies).toHaveLength(1);
        });
        // Le navigateur n'envoie aucun chemin : le serveur reprend la photo de la campagne.
        expect(bodies[0]).not.toHaveProperty('product_image_path');
        expect(bodies[0]).toMatchObject({ campaign_id: 'c1', capability: 'c2_reference_to_image' });
      });

      it('« Remplacer » met la photo choisie à la place de celle de la campagne', async () => {
        stubUpload(() => undefined);
        showWithPhoto();
        await screen.findByText('La photo de ta campagne');
        const input = document.querySelector('input[type="file"]');
        if (!(input instanceof HTMLInputElement)) throw new TypeError('champ fichier attendu');
        fireEvent.change(input, {
          target: { files: [new File([new Uint8Array(10)], 'autre.jpg', { type: 'image/jpeg' })] },
        });
        expect(await screen.findByText('autre.jpg')).toBeTruthy();
        expect(screen.queryByText('La photo de ta campagne')).toBeNull();
      });

      it('en anglais', async () => {
        stubUpload(() => undefined);
        showWithPhoto('en');
        expect(await screen.findByText('Your campaign photo')).toBeTruthy();
        expect(screen.getByText('Taken from the Sources step')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Generate 3 visuals' })).toBeTruthy();
      });
    });

    it('dans l’assistant : ni fil d’Ariane, ni lien vers « Modifier un visuel »', async () => {
      stubUpload(() => undefined);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderIntl(
        <QueryClientProvider client={client}>
          <CreateVisualPanel workspaceId={WS} canWrite embedded onDone={vi.fn()} />
        </QueryClientProvider>,
      );
      await screen.findByRole('heading', { level: 1 });
      expect(screen.queryByText(/Modifier un visuel/)).toBeNull();
      expect(screen.queryByRole('link')).toBeNull();
    });

    it('en anglais : l’erreur de format et le bouton', async () => {
      stubUpload(() => undefined);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderIntl(
        <QueryClientProvider client={client}>
          <CreateVisualPanel workspaceId={WS} canWrite onDone={vi.fn()} />
        </QueryClientProvider>,
        'en',
      );
      await screen.findByText('Add a photo of your product to continue.');
      pick('notes.txt', 'text/plain');
      expect(await screen.findAllByText(/This format is not accepted/)).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Generate 3 visuals' })).toBeTruthy();
      // Panneau toujours sombre : l'erreur y prend la teinte du thème sombre (contraste AA, axe).
      const onDark = screen
        .getAllByRole('alert')
        .filter((el) => el.closest('.bg-graphite') !== null);
      expect(onDark.length).toBeGreaterThan(0);
      for (const el of onDark) expect(el.closest('[data-theme="dark"]')).not.toBeNull();
    });
  });
});
