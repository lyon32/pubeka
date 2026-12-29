// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messagesFor, type Locale } from '@pubeka/i18n';
import { AppShell } from './app-shell';
import { resolveTheme } from './document-sync';
import { ACCOUNT_ITEMS, MENU_ITEMS, TAB_ITEMS, isActive } from './nav-config';
import { SessionProvider, displayName, initialsOf, type SessionValue } from './session-context';

const navigation = vi.hoisted(() => ({ pathname: '/' }));
vi.mock('next/navigation', () => ({
  usePathname: () => navigation.pathname,
  useRouter: () => ({ refresh: vi.fn() }),
}));

function session(over: Partial<SessionValue> = {}): SessionValue {
  return {
    userId: 'u1',
    email: 'awa@exemple.test',
    firstName: 'Awa',
    lastName: 'Ndiaye',
    locale: 'fr',
    theme: 'light',
    workspace: { id: 'w1', name: 'Awa', role: 'owner', plan: 'starter', status: 'active' },
    ...over,
  };
}

function renderShell(locale: Locale, value: SessionValue = session({ locale })) {
  return render(
    <NextIntlClientProvider locale={locale} messages={messagesFor(locale)}>
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider value={value}>
          <AppShell idle={null} banner={<p>bandeau</p>}>
            <h1>contenu</h1>
          </AppShell>
        </SessionProvider>
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
}

// La coque lit les campagnes en pause pour cause de facturation : sans réponse fournie ici, chaque rendu faisait un vrai appel réseau.
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>(() => undefined)),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  navigation.pathname = '/';
});

describe('navigation (APPFLOW §2)', () => {
  it('les adresses actives : accueil exact, sections et sous-pages, réglages groupés', () => {
    expect(isActive('/', '/')).toBe(true);
    expect(isActive('/campagnes/nouvelle', '/')).toBe(false);
    expect(isActive('/campagnes/nouvelle', '/campagnes')).toBe(true);
    expect(isActive('/campagnesx', '/campagnes')).toBe(false);
    expect(isActive('/reglages/equipe', '/reglages/profil')).toBe(true);
  });

  it('le téléphone a trois onglets de menu, plus Compte', () => {
    expect(TAB_ITEMS.map((i) => i.href)).toEqual(['/', '/campagnes', '/visuels']);
    expect(MENU_ITEMS).toHaveLength(4);
    expect(ACCOUNT_ITEMS.map((i) => i.href)).toContain('/reglages/profil');
  });

  it('la page courante est marquée aria-current dans la barre latérale', () => {
    navigation.pathname = '/campagnes';
    renderShell('fr');
    const side = screen.getByRole('navigation', { name: 'Navigation principale' });
    const current = within(side).getByRole('link', { current: 'page' });
    expect(current.textContent).toBe('Campagnes');
  });

  it('carte « Passer à Pro » : Starter seulement', () => {
    renderShell('fr');
    expect(screen.getByText('Passer à Pro')).toBeTruthy();
    cleanup();
    const pro = session({
      workspace: { id: 'w', name: 'x', role: 'owner', plan: 'pro', status: 'active' },
    });
    renderShell('fr', pro);
    expect(screen.queryByText('Passer à Pro')).toBeNull();
  });
});

describe('TR-PAY-07 : espace verrouillé dans la coque', () => {
  const locked = (cause: 'trial_ended' | 'subscription_ended') =>
    session({
      workspace: {
        id: 'w',
        name: 'x',
        role: 'owner',
        plan: 'pro',
        status: 'locked',
        statusCause: cause,
      },
    });

  it('TR-PAY-07 : un seul écran remplace le contenu et le bandeau ; la navigation et le compte restent', () => {
    navigation.pathname = '/campagnes';
    renderShell('fr', locked('subscription_ended'));
    expect(
      screen.getByRole('heading', { level: 1, name: 'Ton abonnement est terminé' }),
    ).toBeTruthy();
    expect(screen.queryByText('contenu')).toBeNull();
    expect(screen.queryByText('bandeau')).toBeNull();
    expect(screen.getAllByRole('navigation').length).toBeGreaterThan(0);
  });

  it('TR-PAY-07 : essai terminé : « Choisis une formule »', () => {
    renderShell('fr', locked('trial_ended'));
    expect(screen.getByRole('heading', { level: 1, name: 'Ton essai est terminé' })).toBeTruthy();
  });

  it('TR-PAY-07 : /abonnement, /support et le profil restent joignables, sans le bandeau du haut', () => {
    for (const path of ['/abonnement', '/support', '/reglages/profil']) {
      cleanup();
      navigation.pathname = path;
      renderShell('fr', locked('trial_ended'));
      expect(screen.getByText('contenu'), path).toBeTruthy();
      // Jamais le bandeau du haut (il lit les statistiques, refusées en verrouillé) ; un court texte explique la restriction.
      expect(screen.queryByText('bandeau'), path).toBeNull();
      expect(screen.getByText(/Ton accès est restreint/), path).toBeTruthy();
    }
  });
});

function answerPages(data: unknown[]): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ data, quotas: { pages_active: 0, pages_limit: 1 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    ),
  );
}

describe('TR-PLT-03 : bascule de langue sans texte en dur', () => {
  const visible = (): string => document.body.textContent;

  it('en français : libellés français', async () => {
    answerPages([]);
    renderShell('fr');
    expect(visible()).toContain('Campagnes');
    await waitFor(() => {
      expect(visible()).toContain('Connecter une Page');
    });
    expect(visible()).not.toContain('Campaigns');
  });

  it('pendant le chargement des Pages : ni « Connecter une Page » ni « Aucune Page connectée »', () => {
    // `fetch` ne répond jamais (beforeEach) : l'état est « chargement ».
    renderShell('fr');
    expect(visible()).not.toContain('Connecter une Page');
    expect(visible()).not.toContain('Aucune Page');
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
  });

  it('une seule Page : son nom, qui ouvre ses réglages', async () => {
    answerPages([
      {
        id: 'p1',
        meta_page_id: '1001',
        name: 'Boutique Awa',
        active: true,
        lost: false,
        out_of_plan: false,
      },
    ]);
    renderShell('fr');
    const link = await screen.findByRole('link', { name: /Boutique Awa/ });
    expect(link.getAttribute('href')).toBe('/reglages/pages');
    expect(visible()).not.toContain('Connecter une Page');
  });

  it('en anglais : aucun libellé français ne reste', async () => {
    answerPages([]);
    renderShell('en');
    expect(visible()).toContain('Campaigns');
    await waitFor(() => {
      expect(visible()).toContain('Connect a Page');
    });
    const french = ['Campagnes', 'Accueil', 'Réglages', 'Aucune Page', 'Passer à Pro', 'Aller au'];
    for (const word of french) expect(visible()).not.toContain(word);
  });
});

describe('session', () => {
  it('nom affiché et initiales, avec ou sans nom', () => {
    expect(displayName(session())).toBe('Awa Ndiaye');
    expect(initialsOf(session())).toBe('AN');
    const anon = session({ firstName: null, lastName: null });
    expect(displayName(anon)).toBe('awa');
    expect(initialsOf(anon)).toBe('AW');
  });

  it('« système » suit l’appareil, les autres thèmes sont fixes', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });
});

describe('formule affichée sous le nom (menu)', () => {
  const withPlan = (plan: 'trial' | 'starter', periodEnd: string | null) =>
    session({
      workspace: { id: 'w', name: 'x', role: 'owner', plan, status: 'active', periodEnd },
    });

  it('TR-PAY-01 : sans abonnement (plan trial, aucune fin de période) le menu écrit « Aucune formule », pas « Essai gratuit »', () => {
    renderShell('fr', withPlan('trial', null));
    expect(screen.getByText('Aucune formule')).toBeTruthy();
    expect(screen.queryByText('Essai gratuit')).toBeNull();
  });

  it('TR-PAY-01 : sans espace, « Aucune formule » aussi', () => {
    renderShell('fr', session({ workspace: null }));
    expect(screen.getByText('Aucune formule')).toBeTruthy();
  });

  it('TR-PAY-01 : essai démarré (plan trial et fin de période) : « Essai gratuit »', () => {
    renderShell('fr', withPlan('trial', '2027-01-10T00:00:00.000Z'));
    expect(screen.getByText('Essai gratuit')).toBeTruthy();
  });

  it('TR-PAY-01 : « No plan » en anglais, « Free trial » une fois l’essai démarré', () => {
    renderShell('en', withPlan('trial', null));
    expect(screen.getByText('No plan')).toBeTruthy();
    cleanup();
    renderShell('en', withPlan('trial', '2027-01-10T00:00:00.000Z'));
    expect(screen.getByText('Free trial')).toBeTruthy();
  });

  it('TR-PAY-01 : essai terminé (status_cause trial_ended) : « Essai terminé » / « Trial ended », sans comparer de date', () => {
    const ended = (locale: Locale) =>
      session({
        locale,
        workspace: {
          id: 'w',
          name: 'x',
          role: 'owner',
          plan: 'trial',
          status: 'locked',
          periodEnd: '2020-01-10T00:00:00.000Z',
          statusCause: 'trial_ended',
        },
      });
    renderShell('fr', ended('fr'));
    expect(screen.getByText('Essai terminé')).toBeTruthy();
    expect(screen.queryByText('Essai gratuit')).toBeNull();
    cleanup();
    renderShell('en', ended('en'));
    expect(screen.getByText('Trial ended')).toBeTruthy();
  });

  it('TR-PAY-01 : une formule payée garde son nom', () => {
    renderShell('fr', withPlan('starter', '2027-01-10T00:00:00.000Z'));
    expect(screen.getByText('Formule Starter')).toBeTruthy();
  });
});

describe('bandeau d’état de l’espace : pas de titre en double sur /abonnement', () => {
  const withStatus = (status: 'read_only' | 'suspended' | 'grace') =>
    session({
      workspace: { id: 'w', name: 'x', role: 'owner', plan: 'pro', status, graceUntil: null },
    });
  const TITLES = {
    read_only: 'Ton espace est en lecture seule',
    suspended: 'Ton espace est suspendu',
  } as const;

  for (const status of ['read_only', 'suspended'] as const) {
    it(`${status} : le titre n’est écrit qu’une fois par la page /abonnement, partout ailleurs le bandeau reste`, () => {
      navigation.pathname = '/abonnement';
      renderShell('fr', withStatus(status));
      expect(screen.queryByRole('heading', { level: 2, name: TITLES[status] })).toBeNull();
      for (const path of ['/', '/campagnes', '/abonnement/verification']) {
        cleanup();
        navigation.pathname = path;
        renderShell('fr', withStatus(status));
        expect(
          screen.getAllByRole('heading', { level: 2, name: TITLES[status] }),
          path,
        ).toHaveLength(1);
      }
    });
  }

  it('grâce : le bandeau reste sur /abonnement (son titre n’est pas celui de la page)', () => {
    navigation.pathname = '/abonnement';
    renderShell('fr', withStatus('grace'));
    expect(screen.getByRole('region', { name: 'État de l’abonnement' })).toBeTruthy();
  });
});
