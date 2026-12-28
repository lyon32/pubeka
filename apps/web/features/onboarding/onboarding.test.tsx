// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { messagesFor, type Locale } from '@pubeka/i18n';
import type { CountryOption } from '../shell/countries';
import { OnboardingFlow } from './onboarding-flow';
import { STEPS, isSkippable, nextPath, parseStep, stepNumber } from './steps';

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));

const COUNTRIES: CountryOption[] = [
  { code: 'CM', name: 'Cameroun', currency: 'XAF' },
  { code: 'SN', name: 'Sénégal', currency: 'XOF' },
  { code: 'NG', name: 'Nigeria', currency: 'NGN' },
  { code: 'TN', name: 'Tunisie', currency: 'TND' },
];

function renderStep(
  step: (typeof STEPS)[number],
  locale: Locale = 'fr',
  role: 'owner' | 'editor' | 'viewer' = 'owner',
) {
  return render(
    <NextIntlClientProvider locale={locale} messages={messagesFor(locale)}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <OnboardingFlow
          step={step}
          countries={COUNTRIES}
          profile={{ countryCode: null, city: null, currency: 'XAF', locale }}
          workspace={{ id: '44444444-4444-4444-8444-444444444444', role }}
          notice={null}
        />
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  router.push.mockClear();
  router.refresh.mockClear();
});

describe('étapes (APPFLOW §5)', () => {
  it('cinq étapes dans l’ordre, les deux dernières se passent', () => {
    expect(STEPS).toEqual(['pays', 'langue', 'essai', 'meta', 'marque']);
    expect(STEPS.filter(isSkippable)).toEqual(['meta', 'marque']);
    expect(stepNumber('essai')).toBe(3);
    expect(parseStep('langue')).toBe('langue');
    expect(parseStep('inconnue')).toBeNull();
  });

  it('chaque étape mène à la suivante, la dernière au tableau de bord', () => {
    expect(nextPath('pays')).toBe('/bienvenue/langue');
    expect(nextPath('meta')).toBe('/bienvenue/marque');
    expect(nextPath('marque')).toBe('/');
  });
});

describe('écran de la première configuration', () => {
  // L'étape Essai lit la facturation : sans cette réponse, le test faisait un vrai appel réseau.
  const neverAnswers = () =>
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => undefined)),
    );

  it('affiche « Étape X sur 5 » et une barre de progression accessible', () => {
    neverAnswers();
    renderStep('essai');
    expect(screen.getByText('Étape 3 sur 5')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('3');
  });

  it('[Plus tard] seulement aux étapes 4 et 5', async () => {
    neverAnswers();
    renderStep('essai');
    expect(screen.queryByRole('button', { name: 'Plus tard' })).toBeNull();
    cleanup();
    // Sans connexion Meta, la liste des connexions est vide.
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({ data: [] }))),
    );
    renderStep('meta');
    fireEvent.click(await screen.findByRole('button', { name: 'Plus tard' }));
    expect(router.push).toHaveBeenCalledWith('/bienvenue/marque');
  });

  // Défaut vu sur Firefox (P1) : le panneau chargé en retard poussait [Plus tard] vers le bas pendant le clic, qui était perdu.
  it.each(['meta', 'marque'] as const)(
    'étape %s : [Plus tard] n’apparaît qu’avec le panneau placé au-dessus, jamais avant',
    async (step) => {
      let answer: (response: Response) => void = () => undefined;
      const fetchMock = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
          }),
      );
      vi.stubGlobal('fetch', fetchMock);
      renderStep(step);
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalled();
      });
      expect(screen.queryByRole('button', { name: 'Plus tard' })).toBeNull();
      answer(Response.json({ data: [], quotas: { pages_active: 0, pages_limit: 1 } }));
      expect(await screen.findByRole('button', { name: 'Plus tard' })).toBeTruthy();
    },
  );

  it.each(['meta', 'marque'] as const)(
    'étape %s : une panne du serveur n’empêche pas de passer l’étape',
    async (step) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.reject(new TypeError('réseau coupé'))),
      );
      renderStep(step);
      expect(await screen.findByRole('button', { name: 'Plus tard' })).toBeTruthy();
    },
  );

  it('étape pays : refuse de continuer sans pays, puis enregistre pays, ville et monnaie', async () => {
    let sent: { method?: string | undefined; body: string } | null = null;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      sent = { method: init?.method, body: typeof init?.body === 'string' ? init.body : '' };
      return Promise.resolve(Response.json({ ui_language: 'fr', theme: 'light' }));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderStep('pays');
    fireEvent.click(screen.getByRole('button', { name: 'Continuer' }));
    expect(screen.getByText('Choisis ton pays pour continuer.')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Pays'), { target: { value: 'SN' } });
    fireEvent.change(screen.getByLabelText('Ville'), { target: { value: ' Dakar ' } });
    // La monnaie du pays est proposée d'office.
    expect(screen.getByLabelText<HTMLSelectElement>('Monnaie d’affichage').value).toBe('XOF');
    fireEvent.click(screen.getByRole('button', { name: 'Continuer' }));
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith('/bienvenue/langue');
    });
    expect(sent).toMatchObject({ method: 'PATCH' });
    expect(JSON.parse((sent as { body: string } | null)?.body ?? '{}')).toEqual({
      country_code: 'SN',
      city: 'Dakar',
      currency_display: 'XOF',
    });
  });

  it('S15b : un pays hors zone franc CFA (Nigeria) propose SA monnaie, et c’est elle qui est enregistrée', async () => {
    let sent: unknown = null;
    vi.stubGlobal('fetch', (_url: string, init: unknown) => {
      sent = init;
      return Promise.resolve(
        new Response(JSON.stringify({ id: 'u', ui_language: 'fr', theme: 'light' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    renderStep('pays');
    fireEvent.change(screen.getByLabelText('Pays'), { target: { value: 'NG' } });
    const select = screen.getByLabelText<HTMLSelectElement>('Monnaie d’affichage');
    expect(select.value).toBe('NGN');
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['NGN']);
    expect(select.options[0]?.textContent).toBe('naira nigérian (NGN)');
    fireEvent.click(screen.getByRole('button', { name: 'Continuer' }));
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith('/bienvenue/langue');
    });
    expect(JSON.parse((sent as { body: string } | null)?.body ?? '{}')).toMatchObject({
      country_code: 'NG',
      currency_display: 'NGN',
    });
  });

  it('S15b : un pays à trois décimales (Tunisie) propose le dinar tunisien', () => {
    renderStep('pays');
    fireEvent.change(screen.getByLabelText('Pays'), { target: { value: 'TN' } });
    expect(screen.getByLabelText<HTMLSelectElement>('Monnaie d’affichage').value).toBe('TND');
  });

  it('S15b : un pays de la zone CFA garde le choix entre les deux FCFA', () => {
    renderStep('pays');
    fireEvent.change(screen.getByLabelText('Pays'), { target: { value: 'CM' } });
    const select = screen.getByLabelText<HTMLSelectElement>('Monnaie d’affichage');
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['XAF', 'XOF']);
  });

  it('une erreur d’enregistrement est annoncée et on reste sur l’étape', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('x', { status: 503 })));
    renderStep('langue');
    fireEvent.click(screen.getByRole('button', { name: 'Continuer' }));
    await screen.findByRole('alert');
    expect(router.push).not.toHaveBeenCalled();
  });

  it('TR-PLT-03 : en anglais, aucun texte français', () => {
    renderStep('pays', 'en');
    expect(screen.getByText('Step 1 of 5')).toBeTruthy();
    expect(document.body.textContent).not.toContain('Étape');
    expect(document.body.textContent).not.toContain('Continuer');
  });
});

describe('étape Essai (S24, APPFLOW §5)', () => {
  const trial = { available: true, campaigns: 1, visuals: 3, days: 7 };
  const base = {
    plan: null,
    status: null,
    period_start: null,
    period_end: null,
    grace_until: null,
    can_subscribe: true,
    trial,
    credits: { monthly: 0, bonus: 0, purchased: 0, total: 0 },
    credits_expire_at: null,
    credit_price: { xaf: 1000, local: null },
    quotas: {},
    plans: [],
    fx_attribution: false,
  };
  const problem = (code: string, status: number) =>
    Response.json({ type: 'x', title: code, status, code, request_id: 'r' }, { status });

  function stub(post: () => Promise<Response>, get: () => Response = () => Response.json(base)) {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        calls.push(
          `${init?.method ?? 'GET'} ${typeof input === 'string' ? input : input instanceof URL ? input.href : input.url}`,
        );
        return init?.method === 'POST' ? post() : Promise.resolve(get());
      }),
    );
    return calls;
  }

  it('les chiffres de l’essai viennent de l’API, pas du texte', async () => {
    stub(
      () => Promise.reject(new Error('non')),
      () =>
        Response.json({ ...base, trial: { available: true, campaigns: 2, visuals: 9, days: 14 } }),
    );
    renderStep('essai');
    expect(
      await screen.findByText('2 campagnes, 9 visuels, 14 jours. Aucune carte demandée.'),
    ).toBeTruthy();
  });

  it('[Commencer] démarre l’essai (POST), attend la réponse, rafraîchit la session puis passe à la suite', async () => {
    const calls = stub(() =>
      Promise.resolve(Response.json({ ...base, plan: 'trial', status: 'trialing' })),
    );
    renderStep('essai');
    await screen.findByText(/Aucune carte demandée/);
    fireEvent.click(screen.getByRole('button', { name: 'Commencer' }));
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith('/bienvenue/meta');
    });
    expect(router.refresh).toHaveBeenCalled();
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([
      'POST /api/v1/workspaces/44444444-4444-4444-8444-444444444444/billing/trial',
    ]);
  });

  it('double clic : un seul démarrage, et rien ne passe à la suite avant la réponse', async () => {
    let answer: (response: Response) => void = () => undefined;
    const calls = stub(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    renderStep('essai');
    await screen.findByText(/Aucune carte demandée/);
    const button = screen.getByRole('button', { name: 'Commencer' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(router.push).not.toHaveBeenCalled();
    // La demande part au tour suivant : on ne répond qu'une fois partie.
    await waitFor(() => {
      expect(calls.filter((c) => c.startsWith('POST'))).toHaveLength(1);
    });
    answer(Response.json({ ...base, plan: 'trial', status: 'trialing' }));
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledTimes(1);
    });
    expect(calls.filter((c) => c.startsWith('POST'))).toHaveLength(1);
  });

  it('essai déjà utilisé (refus du serveur) : message et [Choisir une formule] vers /abonnement, sans passer à la suite', async () => {
    stub(() => Promise.resolve(problem('trial_already_used', 403)));
    renderStep('essai');
    await screen.findByText(/Aucune carte demandée/);
    fireEvent.click(screen.getByRole('button', { name: 'Commencer' }));
    expect(await screen.findByText('Ton essai a déjà été utilisé')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Choisir une formule' }).getAttribute('href')).toBe(
      '/abonnement',
    );
    expect(router.push).not.toHaveBeenCalled();
  });

  it('essai déjà utilisé (lu dans la facturation) : même message, sans bouton [Commencer]', async () => {
    stub(
      () => Promise.reject(new Error('non')),
      () => Response.json({ ...base, trial: { ...trial, available: false } }),
    );
    renderStep('essai');
    expect(await screen.findByText('Ton essai a déjà été utilisé')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Commencer' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Plus tard' }));
    expect(router.push).toHaveBeenCalledWith('/bienvenue/meta');
  });

  it('essai déjà en cours : on continue la configuration', async () => {
    stub(
      () => Promise.reject(new Error('non')),
      () =>
        Response.json({
          ...base,
          plan: 'trial',
          status: 'trialing',
          trial: { ...trial, available: false },
        }),
    );
    renderStep('essai');
    expect(await screen.findByText('Ton essai est en cours')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continuer' }));
    expect(router.push).toHaveBeenCalledWith('/bienvenue/meta');
  });

  it('erreur de lecture : dit quoi faire, [Réessayer] et [Plus tard] (jamais bloqué)', async () => {
    stub(
      () => Promise.reject(new Error('non')),
      () => Response.json({}, { status: 500 }),
    );
    renderStep('essai');
    expect(await screen.findByRole('alert', {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Réessayer' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Plus tard' }));
    expect(router.push).toHaveBeenCalledWith('/bienvenue/meta');
  });

  it.each(['editor', 'viewer'] as const)(
    'invité (%s) : pas propriétaire, aucun appel à la facturation, jamais bloqué',
    (role) => {
      const calls = stub(() => Promise.reject(new Error('non')));
      renderStep('essai', 'fr', role);
      expect(screen.getByText('Ton espace est prêt')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Continuer' }));
      expect(router.push).toHaveBeenCalledWith('/bienvenue/meta');
      expect(calls).toEqual([]);
    },
  );

  it('anglais', async () => {
    stub(() => Promise.reject(new Error('non')));
    renderStep('essai', 'en');
    expect(await screen.findByText('1 campaign, 3 visuals, 7 days. No card needed.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start' })).toBeTruthy();
  });
});
