// @vitest-environment happy-dom
// Menu « Page » à l'écran (APPFLOW §2.1) : états, liste Pubeka, Pages grisées, mémoire de l'appareil, stockage refusé.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { installSelectPolyfills } from '@pubeka/ui/testing';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messagesFor, type Locale } from '@pubeka/i18n';
import { usePageStore } from '../../stores/page-store';
import { PageSelector } from './page-selector';
import { SessionProvider, type SessionValue } from './session-context';
import { usePageChoice } from './use-page-choice';

const WS = 'w1';
const session = (userId = 'u1'): SessionValue => ({
  userId,
  email: 'a@exemple.test',
  firstName: 'Awa',
  lastName: null,
  locale: 'fr',
  theme: 'light',
  workspace: { id: WS, name: 'Awa', role: 'owner', plan: 'pro', status: 'active' },
});

const page = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  meta_page_id: `900${id}000${id}`,
  name,
  active: true,
  lost: false,
  out_of_plan: false,
  ...over,
});

function answer(data: unknown[], status = 200): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            status === 200
              ? { data, quotas: { pages_active: 1, pages_limit: 2 } }
              : { code: 'internal', status },
          ),
          { status, headers: { 'content-type': 'application/json' } },
        ),
      ),
    ),
  );
}

function Probe(): React.ReactNode {
  const choice = usePageChoice(WS);
  return <output data-testid="probe">{`${choice.status}:${choice.current?.id ?? '-'}`}</output>;
}

function mount(locale: Locale = 'fr', userId = 'u1') {
  return render(
    <NextIntlClientProvider locale={locale} messages={messagesFor(locale)}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <SessionProvider value={session(userId)}>
          <PageSelector />
          <Probe />
        </SessionProvider>
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
}

const probe = (): string => screen.getByTestId('probe').textContent;

async function openMenu() {
  const trigger = await screen.findByRole('button', { name: /Page affichée/ });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  return trigger;
}

const realStorage = Object.getOwnPropertyDescriptor(window, 'localStorage');
beforeEach(() => {
  if (realStorage !== undefined) Object.defineProperty(window, 'localStorage', realStorage);
  installSelectPolyfills();
  window.localStorage.clear();
  usePageStore.setState({ choices: {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('menu « Page »', () => {
  it('aucune Page : « Connecter une Page »', async () => {
    answer([]);
    mount();
    expect(await screen.findByRole('link', { name: 'Connecter une Page' })).toBeTruthy();
  });

  it('erreur de lecture : message et Réessayer, jamais « Connecter une Page »', async () => {
    answer([], 500);
    mount();
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Connecter une Page')).toBeNull();
    expect(screen.getByRole('button', { name: 'Réessayer' })).toBeTruthy();
  });

  it('plusieurs Pages : une affichée d’office, liste Pubeka avec Pages grisées et « Gérer mes Pages »', async () => {
    answer([
      page('1', 'Boutique Awa'),
      page('2', 'Salon Bo'),
      page('3', 'Vieille Page', { active: false, lost: true }),
      page('4', 'Page en trop', { active: false, out_of_plan: true }),
      page('5', 'Page en attente', { active: false }),
    ]);
    mount();
    const trigger = await openMenu();
    expect(trigger.textContent).toContain('Boutique Awa');
    const lost = await screen.findByRole('menuitemradio', {
      name: 'Vieille Page, Page perdue chez Meta',
    });
    expect(lost.getAttribute('aria-disabled')).toBe('true');
    expect(
      screen.getByRole('menuitemradio', { name: 'Page en trop, Hors de ta formule' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('menuitemradio', { name: 'Page en attente, Pas activée' }),
    ).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Gérer mes Pages' }).getAttribute('href')).toBe(
      '/reglages/pages',
    );
  });

  it('choisir une Page la retient par personne et par espace ; une Page grisée ne se choisit pas', async () => {
    answer([
      page('1', 'Boutique Awa'),
      page('2', 'Salon Bo'),
      page('3', 'Perdue', { active: false, lost: true }),
    ]);
    mount();
    await openMenu();
    fireEvent.click(
      await screen.findByRole('menuitemradio', { name: 'Perdue, Page perdue chez Meta' }),
    );
    expect(usePageStore.getState().choices).toEqual({});
    await openMenu().catch(() => undefined);
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Salon Bo' }));
    expect(usePageStore.getState().choices).toEqual({ [`u1:${WS}`]: '2' });
    await waitFor(() => {
      expect(probe()).toBe('ready:2');
    });
  });

  it('la Page retenue qui n’est plus utilisable : une Page active la remplace, sans message d’erreur', async () => {
    usePageStore.setState({ choices: { [`u1:${WS}`]: '3' } });
    answer([page('1', 'Boutique Awa'), page('3', 'Perdue', { active: false, lost: true })]);
    mount();
    await waitFor(() => {
      expect(probe()).toBe('ready:1');
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('une autre personne sur le même appareil ne reprend pas ce choix', async () => {
    usePageStore.setState({ choices: { [`u1:${WS}`]: '2' } });
    answer([page('1', 'Boutique Awa'), page('2', 'Salon Bo')]);
    mount('fr', 'u2');
    await waitFor(() => {
      expect(probe()).toBe('ready:1');
    });
  });

  it('mémoire de l’appareil refusée : l’écran marche quand même, avec la première Page active', async () => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get: () => {
        throw new DOMException('denied', 'SecurityError');
      },
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    answer([page('1', 'Boutique Awa'), page('2', 'Salon Bo')]);
    mount();
    await waitFor(() => {
      expect(probe()).toBe('ready:1');
    });
    const trigger = await openMenu();
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Salon Bo' }));
    await waitFor(() => {
      expect(probe()).toBe('ready:2');
    });
    expect(trigger).toBeTruthy();
  });

  it('deux Pages au même nom se distinguent ; un nom très long reste lisible en entier au survol', async () => {
    const long = 'Boutique de vêtements et accessoires pour toute la famille à Douala Akwa';
    answer([page('1', 'Awa'), page('2', 'Awa'), page('3', long)]);
    mount();
    await openMenu();
    const items = await screen.findAllByRole('menuitemradio');
    expect(items.map((i) => i.getAttribute('aria-label'))).toEqual([
      'Awa, …0001',
      'Awa, …0002',
      long,
    ]);
    expect(screen.getAllByTitle(long).length).toBeGreaterThan(0);
  });

  it('dix Pages : toutes dans la liste', async () => {
    answer(Array.from({ length: 10 }, (_, i) => page(String(i + 1), `Page ${String(i + 1)}`)));
    mount();
    await openMenu();
    expect((await screen.findAllByRole('menuitemradio')).length).toBe(10);
  });

  it('en anglais : libellés anglais', async () => {
    answer([page('1', 'Awa'), page('2', 'Bo', { active: false, lost: true })]);
    mount('en');
    fireEvent.keyDown(await screen.findByRole('button', { name: /Displayed Page/ }), {
      key: 'Enter',
    });
    expect(
      await screen.findByRole('menuitemradio', { name: 'Bo, Page lost at Meta' }),
    ).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Manage my Pages' })).toBeTruthy();
  });
});
