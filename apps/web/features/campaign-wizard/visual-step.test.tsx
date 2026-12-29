// @vitest-environment happy-dom
// Étape « Visuel » (APPFLOW §8.4) : trois choix, enregistrement par PATCH `{ version, visual_id }` seul, chaque refus du serveur
// (404, 409 `campaign_not_editable` / `stale_version`, 410 `visual_deleted|reserved|expired`) avec sa phrase et son issue, reprise
// d'un brouillon (le choix est relu du serveur), création en cours retrouvée par l'adresse, rôle lecteur, FR et EN. `fetch` simulé.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { NuqsTestingAdapter, type UrlUpdateEvent } from 'nuqs/adapters/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { messagesFor, type Locale } from '@pubeka/i18n';
import { VisualStep } from './visual-step';

const WS = '44444444-4444-4444-8444-444444444444';
const CAMPAIGN = '55555555-5555-4555-8555-555555555555';
const V1 = '77777777-7777-4777-8777-777777777771';
const V2 = '77777777-7777-4777-8777-777777777772';

const campaign = (over: object = {}) => ({
  id: CAMPAIGN,
  status: 'draft',
  version: 4,
  name: 'Ma campagne',
  editable: true,
  visual_id: null,
  copy: { headline: 'Baskets à prix doux' },
  cost: { status: 'incomplete' },
  ...over,
});
const visual = (id: string, over: object = {}) => ({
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
  ...over,
});
const readiness = (status: 'ready' | 'missing' = 'ready') => ({
  liability_required: false,
  visual: {
    status,
    url: status === 'ready' ? 'https://files.test/photo.png' : null,
    expires_at: null,
  },
  campaign_photo_url: status === 'ready' ? 'https://files.test/photo.png' : null,
  meta: { connection: 'ok', ad_account: null, choose_ad_account: false, payment_method: 'present' },
  page: null,
  cities: [],
});

const json =
  (b: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const problem = (code: string, status: number, meta: Record<string, unknown> = {}) =>
  json({ type: 'x', title: code, status, code, request_id: 'req_T', meta, errors: [] }, status);

type Handler = () => Response;
interface Call {
  method: string;
  path: string;
  body: unknown;
}
function stubApi(routes: Record<string, Handler | Handler[]>): Call[] {
  const calls: Call[] = [];
  const counters = new Map<string, number>();
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const path = url
        .replace('/api/v1', '')
        .replace(`/workspaces/${WS}/campaigns/${CAMPAIGN}`, '/c')
        .replace(`/workspaces/${WS}`, '');
      calls.push({
        method,
        path,
        body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : init?.body,
      });
      const key = `${method} ${path}`;
      const entry = routes[key];
      const n = counters.get(key) ?? 0;
      counters.set(key, n + 1);
      const respond = Array.isArray(entry) ? entry[Math.min(n, entry.length - 1)] : entry;
      return Promise.resolve(
        respond === undefined ? new Response(null, { status: 404 }) : respond(),
      );
    }),
  );
  return calls;
}

interface Props {
  canWrite?: boolean;
  search?: string;
  locale?: Locale;
}
function mount(props: Props = {}) {
  const onBack = vi.fn();
  const onNext = vi.fn();
  const urls: UrlUpdateEvent[] = [];
  render(
    <NextIntlClientProvider
      locale={props.locale ?? 'fr'}
      messages={messagesFor(props.locale ?? 'fr')}
    >
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <NuqsTestingAdapter
          searchParams={props.search ?? ''}
          hasMemory
          onUrlUpdate={(e) => {
            urls.push(e);
          }}
        >
          <VisualStep
            workspaceId={WS}
            campaignId={CAMPAIGN}
            canWrite={props.canWrite ?? true}
            analysis={{
              questions: [{ id: 'q1', input: 'phone' }],
              answers: [{ question_id: 'q1', answer: '+237 690 12 34 56' }],
            }}
            onBack={onBack}
            onNext={onNext}
          />
        </NuqsTestingAdapter>
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
  return { onBack, onNext, urls };
}

const HUB = (extra: Record<string, Handler | Handler[]> = {}) => ({
  'GET /c': json(campaign()),
  'GET /c/readiness': json(readiness()),
  ...extra,
});
const LIST = (...ids: string[]) => json({ data: ids.map((id) => visual(id)), next_cursor: null });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Étape Visuel : les trois choix', () => {
  it('sans visuel choisi : créer avec l’IA est l’action principale, la photo de l’étape Sources est montrée', async () => {
    stubApi(HUB());
    mount();
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Choisis l’image de ta pub' }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Créer avec l’IA' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choisir dans mes visuels' })).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByAltText('Ta photo')).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: 'Garder ma photo' }).hasAttribute('disabled')).toBe(
      false,
    );
  });

  it('« Garder ma photo » sans visuel choisi : on continue, rien n’est écrit', async () => {
    const calls = stubApi(HUB());
    const { onNext } = mount();
    await screen.findByAltText('Ta photo');
    fireEvent.click(screen.getByRole('button', { name: 'Garder ma photo' }));
    expect(onNext).toHaveBeenCalledOnce();
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
  });

  it('pas de photo envoyée : « Garder ma photo » est désactivé et dit pourquoi', async () => {
    stubApi(HUB({ 'GET /c/readiness': json(readiness('missing')) }));
    mount();
    expect(await screen.findByText('Aucune photo n’a été envoyée à l’étape Sources.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Garder ma photo' }).hasAttribute('disabled')).toBe(
      true,
    );
  });

  it('« Créer avec l’IA » ouvre le formulaire dans l’adresse (retour arrière, rechargement)', async () => {
    stubApi(HUB());
    const { urls } = mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Créer avec l’IA' }));
    await waitFor(() => {
      expect(urls.at(-1)?.searchParams.get('visuel')).toBe('creer');
    });
    expect(urls.at(-1)?.options.history).toBe('push');
  });

  it('« Créer avec l’IA » avec un visuel déjà choisi : la photo envoyée est reprise, pas redemandée', async () => {
    stubApi(
      HUB({
        'GET /c': json(campaign({ visual_id: V1 })),
        [`GET /visuals/${V1}`]: json(visual(V1)),
      }),
    );
    mount();
    await screen.findByText(/Créé le/);
    fireEvent.click(screen.getByRole('button', { name: 'Créer avec l’IA' }));
    expect(await screen.findByText('La photo de ta campagne')).toBeTruthy();
    expect(screen.queryByText('Ajouter la photo de ton produit')).toBeNull();
  });

  it('retour de la création : « Retour aux choix » efface l’adresse', async () => {
    stubApi(HUB({ 'GET /media-models?use_case=product': json({ data: [] }) }));
    const { urls } = mount({ search: 'visuel=creer' });
    fireEvent.click(await screen.findByRole('button', { name: 'Retour aux choix' }));
    await waitFor(() => {
      expect(urls.at(-1)?.searchParams.get('visuel')).toBeNull();
    });
  });
});

describe('Étape Visuel : choisir dans mes visuels', () => {
  const ATELIER = (extra: Record<string, Handler | Handler[]> = {}) =>
    HUB({ 'GET /visuals?limit=24': LIST(V1, V2), ...extra });

  it('n’écrit que { version, visual_id }, puis passe à l’aperçu', async () => {
    const calls = stubApi(ATELIER({ 'PATCH /c': json(campaign({ version: 5, visual_id: V2 })) }));
    const { onNext } = mount({ search: 'visuel=atelier' });
    fireEvent.click(
      await screen.findByRole('button', { name: /Utiliser le visuel 1, créé le/, pressed: false }),
    );
    await waitFor(() => {
      expect(onNext).toHaveBeenCalledOnce();
    });
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.body).toEqual({ version: 4, visual_id: V1 });
  });

  it('un visuel au texte qui déborde n’est pas choisissable : lien pour corriger', async () => {
    stubApi(
      HUB({
        'GET /visuals?limit=24': json({
          data: [
            visual(V1, { overflow: [{ role: 'headline', reason: 'too_long', min_font_px: 20 }] }),
          ],
          next_cursor: null,
        }),
      }),
    );
    mount({ search: 'visuel=atelier' });
    expect(await screen.findByText('Son texte déborde de sa zone.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Utiliser le visuel 1, créé le/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Corriger le texte' }).getAttribute('href')).toBe(
      `/visuels/${V1}`,
    );
  });

  it('atelier vide : une phrase et une seule action', async () => {
    stubApi(HUB({ 'GET /visuals?limit=24': json({ data: [], next_cursor: null }) }));
    mount({ search: 'visuel=atelier' });
    expect(await screen.findByText('Aucun visuel prêt')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Créer avec l’IA' })).toBeTruthy();
  });

  it('erreur de lecture : on peut actualiser', async () => {
    stubApi(HUB({ 'GET /visuals?limit=24': problem('internal_error', 500) }));
    mount({ search: 'visuel=atelier' });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Actualiser' })).toBeTruthy();
  });
});

describe('Étape Visuel : chaque refus du serveur a sa phrase et son issue', () => {
  const pickFirst = async () => {
    fireEvent.click(
      await screen.findByRole('button', { name: /Utiliser le visuel 1, créé le/, pressed: false }),
    );
  };
  const refusing = (h: Handler) =>
    stubApi(HUB({ 'GET /visuals?limit=24': LIST(V1), 'PATCH /c': h }));

  it('404 : introuvable, on propose d’actualiser la page', async () => {
    refusing(problem('not_found', 404));
    const { onNext } = mount({ search: 'visuel=atelier' });
    await pickFirst();
    expect(await screen.findByText('Ce visuel est introuvable')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Actualiser la page' })).toBeTruthy();
    expect(onNext).not.toHaveBeenCalled();
  });

  it('409 campaign_not_editable : la campagne n’est plus un brouillon, lien vers les campagnes', async () => {
    refusing(problem('conflict', 409, { reason: 'campaign_not_editable', current_version: 4 }));
    const { onNext } = mount({ search: 'visuel=atelier' });
    await pickFirst();
    expect(await screen.findByText('Cette campagne n’est plus un brouillon')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Voir mes campagnes' }).getAttribute('href')).toBe(
      '/campagnes',
    );
    expect(onNext).not.toHaveBeenCalled();
  });

  it('409 stale_version : on relit la campagne et « Réessayer » repart avec la nouvelle version', async () => {
    const calls = stubApi(
      HUB({
        'GET /c': [json(campaign()), json(campaign({ version: 5 }))],
        'GET /visuals?limit=24': LIST(V1),
        'PATCH /c': [
          problem('conflict', 409, { reason: 'stale_version', current_version: 5 }),
          json(campaign({ version: 6, visual_id: V1 })),
        ],
      }),
    );
    const { onNext } = mount({ search: 'visuel=atelier' });
    await pickFirst();
    expect(await screen.findByText('La campagne a changé pendant ton choix')).toBeTruthy();
    await waitFor(() => {
      expect(calls.filter((c) => c.method === 'GET' && c.path === '/c').length).toBe(2);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Réessayer' }));
    await waitFor(() => {
      expect(onNext).toHaveBeenCalledOnce();
    });
    const patches = calls.filter((c) => c.method === 'PATCH').map((c) => c.body);
    expect(patches).toEqual([
      { version: 4, visual_id: V1 },
      { version: 5, visual_id: V1 },
    ]);
  });

  it.each([
    ['visual_deleted', 'Ce visuel a été supprimé'],
    ['visual_reserved', 'Ce visuel est en cours de suppression'],
    ['visual_expired', 'Ce visuel a expiré'],
  ])('410 %s : « %s », choisir un autre ou en créer un', async (reason, title) => {
    refusing(problem('gone', 410, { reason }));
    const { onNext } = mount({ search: 'visuel=atelier' });
    await pickFirst();
    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choisir un autre visuel' })).toBeTruthy();
    expect(onNext).not.toHaveBeenCalled();
  });

  it('coupure réseau : le visuel actuel n’a pas changé, on peut réessayer', async () => {
    refusing(problem('internal_error', 500));
    mount({ search: 'visuel=atelier' });
    await pickFirst();
    expect(await screen.findByText('Ton choix n’a pas été enregistré')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Réessayer' })).toBeTruthy();
  });
});

describe('Étape Visuel : reprise d’un brouillon', () => {
  it('le visuel choisi est relu du serveur, avec « Continuer » comme action principale', async () => {
    stubApi(
      HUB({
        'GET /c': json(campaign({ visual_id: V1 })),
        [`GET /visuals/${V1}`]: json(visual(V1)),
      }),
    );
    const { onNext } = mount();
    expect(await screen.findByText(/Créé le/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continuer vers l’aperçu' }));
    expect(onNext).toHaveBeenCalledOnce();
    expect(screen.getByText('Changer de visuel')).toBeTruthy();
  });

  it('le visuel choisi a disparu (410) : message clair, pas de « Continuer »', async () => {
    stubApi(
      HUB({
        'GET /c': json(campaign({ visual_id: V1 })),
        [`GET /visuals/${V1}`]: problem('gone', 410, { reason: 'visual_expired' }),
      }),
    );
    mount();
    expect(await screen.findByText('Ton visuel n’est plus disponible')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Continuer vers l’aperçu' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Garder ma photo' })).toBeTruthy();
  });

  it('texte qui déborde : on dit quoi faire, sans « Continuer »', async () => {
    stubApi(
      HUB({
        'GET /c': json(campaign({ visual_id: V1 })),
        [`GET /visuals/${V1}`]: json(
          visual(V1, { overflow: [{ role: 'price', reason: 'too_long', min_font_px: 18 }] }),
        ),
      }),
    );
    mount();
    expect(await screen.findByText('Le texte de ton visuel déborde')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Continuer vers l’aperçu' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Corriger le texte' })).toBeTruthy();
  });

  it('revenir à la photo : PATCH visual_id null, puis aperçu', async () => {
    const calls = stubApi(
      HUB({
        'GET /c': json(campaign({ visual_id: V1 })),
        [`GET /visuals/${V1}`]: json(visual(V1)),
        'PATCH /c': json(campaign({ version: 5, visual_id: null })),
      }),
    );
    const { onNext } = mount();
    await screen.findByText(/Créé le/);
    fireEvent.click(screen.getByRole('button', { name: 'Garder ma photo' }));
    await waitFor(() => {
      expect(onNext).toHaveBeenCalledOnce();
    });
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ version: 4, visual_id: null });
  });

  it('la création en cours est retrouvée par l’adresse (?generation=…)', async () => {
    stubApi(
      HUB({
        'GET /generations/g1': json({
          id: 'g1',
          status: 'running',
          model_id: 'm',
          credits_reserved: 12,
          count: 3,
          slots: [
            { slot: 0, state: 'ready', visual_id: V1 },
            { slot: 1, state: 'running', visual_id: null },
            { slot: 2, state: 'waiting', visual_id: null },
          ],
          visuals: [visual(V1)],
        }),
      }),
    );
    mount({ search: 'generation=g1' });
    expect(await screen.findByRole('button', { name: 'Utiliser le visuel 1' })).toBeTruthy();
    expect(within(screen.getByRole('list')).getByText('En cours de création')).toBeTruthy();
  });
});

describe('Étape Visuel : rôle lecteur et anglais', () => {
  it('lecteur : tout est visible, rien n’est activable', async () => {
    stubApi(HUB());
    mount({ canWrite: false });
    expect(await screen.findByText('Tu peux voir ce choix, pas le changer.')).toBeTruthy();
    for (const name of ['Créer avec l’IA', 'Choisir dans mes visuels', 'Garder ma photo']) {
      expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(true);
    }
  });

  it('en anglais : titre, choix et refus', async () => {
    stubApi(
      HUB({
        'GET /visuals?limit=24': LIST(V1),
        'PATCH /c': problem('gone', 410, { reason: 'visual_deleted' }),
      }),
    );
    mount({ locale: 'en' });
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Choose your ad’s image' }),
    ).toBeTruthy();
    for (const name of ['Create with AI', 'Choose from my visuals', 'Keep my photo']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    cleanup();
    stubApi(
      HUB({
        'GET /visuals?limit=24': LIST(V1),
        'PATCH /c': problem('gone', 410, { reason: 'visual_deleted' }),
      }),
    );
    mount({ locale: 'en', search: 'visuel=atelier' });
    fireEvent.click(
      await screen.findByRole('button', { name: /Use visual 1, created on/, pressed: false }),
    );
    expect(await screen.findByText('This visual was deleted')).toBeTruthy();
  });
});
