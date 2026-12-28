// @vitest-environment happy-dom
// Écran `/abonnement` (S24, APPFLOW §15) : chaque état, l'essai, les boutons grisés, les mouvements page par page. `fetch` est simulé.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { messagesFor, type Locale } from '@pubeka/i18n';
import type { Billing } from './api';
import { BillingPage, type BillingPageProps } from './billing-page';

const WS = '44444444-4444-4444-8444-444444444444';
const XAF = (xaf: number) => ({ xaf, local: null });

function plans(withUpgrade = false): Billing['plans'] {
  const base = {
    features: {},
    max_members: 1,
    upgrade: null,
  };
  return [
    {
      ...base,
      code: 'starter',
      price: XAF(5000),
      monthly_credits: 10,
      campaigns_per_period: 2,
      max_pages: 1,
    },
    {
      ...base,
      code: 'pro',
      price: XAF(12000),
      monthly_credits: 15,
      campaigns_per_period: 5,
      max_pages: 3,
      max_members: 2,
      features: { optimizer: true, pdf_export: true, comparative_stats: false },
      upgrade: withUpgrade
        ? {
            amount: XAF(7000),
            savings: XAF(5000),
            extra_credits: 5,
            credits_now: 6,
            credits_after: 11,
            next_month_credits: 15,
            period_end: '2027-02-12T00:00:00.000Z',
          }
        : null,
    },
    {
      ...base,
      code: 'business',
      price: XAF(25000),
      monthly_credits: 30,
      campaigns_per_period: 15,
      max_pages: 10,
      max_members: 5,
      upgrade: withUpgrade
        ? {
            amount: XAF(20000),
            savings: XAF(5000),
            extra_credits: 20,
            credits_now: 6,
            credits_after: 26,
            next_month_credits: 30,
            period_end: '2027-02-12T00:00:00.000Z',
          }
        : null,
    },
  ];
}

function billing(over: Partial<Billing> = {}): Billing {
  return {
    plan: null,
    status: null,
    period_start: null,
    period_end: null,
    grace_until: null,
    can_subscribe: true,
    trial: { available: true, campaigns: 1, visuals: 3, days: 7 },
    credits: { monthly: 0, bonus: 0, purchased: 0, total: 0 },
    credits_expire_at: null,
    credit_price: XAF(1000),
    quotas: {
      campaigns_used: 0,
      campaigns_limit: 0,
      pages_active: 0,
      pages_limit: 1,
      members: 1,
      members_limit: 1,
    },
    plans: plans(),
    fx_attribution: false,
    ...over,
  };
}

const ACTIVE = billing({
  plan: 'starter',
  status: 'active',
  period_start: '2027-01-12T00:00:00.000Z',
  period_end: '2027-02-12T00:00:00.000Z',
  credits: { monthly: 10, bonus: 2, purchased: 4, total: 16 },
  credits_expire_at: '2027-02-12T00:00:00.000Z',
  can_subscribe: false,
  quotas: {
    campaigns_used: 1,
    campaigns_limit: 2,
    pages_active: 1,
    pages_limit: 1,
    members: 1,
    members_limit: 1,
  },
  plans: plans(true),
});

interface Reply {
  billing?: Billing | 'error' | 'never';
  trial?: Billing | 'never';
  trialError?: { status: number; code: string };
  ledger?: { data: unknown[]; next_cursor?: string | null }[] | 'error';
}

function setup(reply: Reply) {
  const calls: { url: string; method: string }[] = [];
  let ledgerPage = 0;
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (url.endsWith('/billing/trial') && method === 'POST') {
      if (reply.trial === 'never') return new Promise<Response>(() => undefined);
      if (reply.trialError !== undefined)
        return Promise.resolve(
          Response.json(
            {
              type: 'x',
              title: 't',
              status: reply.trialError.status,
              code: reply.trialError.code,
              request_id: 'r',
            },
            { status: reply.trialError.status },
          ),
        );
      return Promise.resolve(Response.json(reply.trial));
    }
    if (url.endsWith('/billing')) {
      if (reply.billing === 'never') return new Promise<Response>(() => undefined);
      if (reply.billing === 'error') return Promise.resolve(Response.json({}, { status: 500 }));
      return Promise.resolve(Response.json(reply.billing ?? billing()));
    }
    if (url.includes('/payments')) return Promise.resolve(Response.json({ data: [] }));
    if (url.includes('/credits/ledger')) {
      if (reply.ledger === 'error') return Promise.resolve(Response.json({}, { status: 500 }));
      const pages = reply.ledger ?? [{ data: [] }];
      const page = pages[Math.min(ledgerPage, pages.length - 1)];
      ledgerPage += 1;
      return Promise.resolve(Response.json(page));
    }
    return Promise.resolve(Response.json({}, { status: 404 }));
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

function renderPage(over: Partial<BillingPageProps> = {}, locale: Locale = 'fr') {
  return render(
    <NextIntlClientProvider locale={locale} messages={messagesFor(locale)}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <BillingPage
          workspaceId={WS}
          role="owner"
          workspaceStatus="active"
          serverNow="2027-01-20T10:00:00.000Z"
          {...over}
        />
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('états de chargement et d’erreur', () => {
  it('chargement : message annoncé, aucun contenu inventé', async () => {
    setup({ billing: 'never', ledger: [{ data: [] }] });
    renderPage();
    expect(await screen.findByText('Chargement de ton abonnement…')).toBeTruthy();
    expect(screen.queryByText('Les formules')).toBeNull();
  });

  it('erreur : dit quoi faire, [Réessayer] relance la lecture', async () => {
    const { calls } = setup({ billing: 'error' });
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(
      within(alert).getByText('Vérifie ton téléphone, puis appuie sur Réessayer.'),
    ).toBeTruthy();
    fireEvent.click(within(alert).getByRole('button', { name: 'Réessayer' }));
    await waitFor(() => {
      expect(calls.filter((c) => c.url.endsWith('/billing')).length).toBeGreaterThan(1);
    });
  });

  it.each(['editor', 'viewer'] as const)(
    '%s : « seul le propriétaire gère l’abonnement », AUCUN appel aux routes réservées',
    (role) => {
      const { fetchMock } = setup({});
      renderPage({ role });
      expect(screen.getByText('Seul le propriétaire gère l’abonnement')).toBeTruthy();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

describe('aucun abonnement et essai', () => {
  it('aucun abonnement : chiffres de l’essai lus dans l’API et [Commencer mon essai]', async () => {
    setup({ billing: billing({ trial: { available: true, campaigns: 2, visuals: 6, days: 14 } }) });
    renderPage();
    expect(await screen.findByText('Aucune formule pour le moment')).toBeTruthy();
    expect(
      screen.getByText('2 campagnes, 6 visuels, 14 jours. Aucune carte demandée.'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Commencer mon essai' })).toBeTruthy();
    // Essai encore disponible : la phrase qui l'invite reste.
    expect(
      screen.getByText('Commence ton essai gratuit pour créer et publier ta première campagne.'),
    ).toBeTruthy();
  });

  it('[Commencer mon essai] : un seul POST même en double clic', async () => {
    const started = billing({
      plan: 'trial',
      status: 'trialing',
      period_start: '2027-01-20T00:00:00.000Z',
      period_end: '2027-01-27T00:00:00.000Z',
      trial: { available: false, campaigns: 1, visuals: 3, days: 7 },
      credits: { monthly: 3, bonus: 0, purchased: 0, total: 3 },
    });
    const { calls } = setup({ trial: 'never' });
    renderPage();
    const button = await screen.findByRole('button', { name: 'Commencer mon essai' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Démarrage…' })).toBeTruthy();
    });
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(calls.find((c) => c.method === 'POST')?.url).toBe(
      `/api/v1/workspaces/${WS}/billing/trial`,
    );
    expect(started.plan).toBe('trial');
  });

  it('essai démarré : état « Essai gratuit en cours », période JJ/MM, plus de bouton d’essai', async () => {
    setup({
      billing: billing({
        plan: 'trial',
        status: 'trialing',
        period_start: '2027-01-20T00:00:00.000Z',
        period_end: '2027-01-27T00:00:00.000Z',
        trial: { available: false, campaigns: 1, visuals: 3, days: 7 },
        credits: { monthly: 3, bonus: 0, purchased: 0, total: 3 },
        credits_expire_at: '2027-01-27T00:00:00.000Z',
      }),
    });
    renderPage();
    expect(await screen.findByText('Essai gratuit en cours')).toBeTruthy();
    expect(screen.getByText('Il se termine le 26 janvier.')).toBeTruthy();
    expect(screen.getByText('Période : du 20/01 au 26/01')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Commencer mon essai' })).toBeNull();
    expect(screen.getByText('Expirent le 26 janvier')).toBeTruthy();
  });

  it('essai déjà utilisé (le serveur refuse) : message et lien vers les formules', async () => {
    setup({ trialError: { status: 403, code: 'trial_already_used' } });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Commencer mon essai' }));
    expect(await screen.findByText('Ton essai a déjà été utilisé')).toBeTruthy();
    expect(
      screen.queryByText('Commence ton essai gratuit pour créer et publier ta première campagne.'),
    ).toBeNull();
    expect(screen.getByRole('link', { name: 'Choisir une formule' }).getAttribute('href')).toBe(
      '#formules',
    );
    expect(screen.queryByRole('button', { name: 'Commencer mon essai' })).toBeNull();
  });

  it('essai déjà utilisé (lu dans l’API) : pas de bouton d’essai', async () => {
    setup({ billing: billing({ trial: { available: false, campaigns: 1, visuals: 3, days: 7 } }) });
    renderPage();
    expect(await screen.findByText('Ton essai a déjà été utilisé')).toBeTruthy();
    // « Ton essai a déjà été utilisé » est juste dessous : la phrase qui invite à commencer l'essai disparaît.
    expect(
      screen.queryByText('Commence ton essai gratuit pour créer et publier ta première campagne.'),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: 'Commencer mon essai' })).toBeNull();
  });

  it('espace non actif : pas de bouton d’essai', async () => {
    setup({});
    renderPage({ workspaceStatus: 'read_only' });
    await screen.findByText('Aucune formule pour le moment');
    expect(screen.queryByRole('button', { name: 'Commencer mon essai' })).toBeNull();
  });

  it('essai terminé : message clair et Payer sur chaque formule', async () => {
    setup({
      billing: billing({
        plan: 'trial',
        status: 'trialing',
        period_start: '2027-01-01T00:00:00.000Z',
        period_end: '2027-01-08T00:00:00.000Z',
        trial: { available: false, campaigns: 1, visuals: 3, days: 7 },
      }),
    });
    renderPage();
    expect(await screen.findByText('Ton essai est terminé')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Payer / })).toHaveLength(3);
  });
});

describe('formule active', () => {
  it('formule, période, crédits (total, du mois avec date, offerts, achetés), prix d’un crédit, limites', async () => {
    setup({ billing: ACTIVE });
    renderPage();
    expect(await screen.findByText('Formule active')).toBeTruthy();
    expect(screen.getByText('Période : du 12/01 au 11/02')).toBeTruthy();
    const credits = screen.getByRole('region', { name: 'Crédits' });
    expect(within(credits).getByText('16')).toBeTruthy();
    expect(within(credits).getByText('Expirent le 11 février')).toBeTruthy();
    expect(within(credits).getByText('N’expirent jamais')).toBeTruthy();
    expect(within(credits).getByText(/Prix d’un crédit : 1\s000 FCFA/)).toBeTruthy();
    const limits = screen.getByRole('region', { name: 'Tes limites' });
    expect(
      within(limits).getByRole('meter', { name: 'Campagnes' }).getAttribute('aria-valuetext'),
    ).toBe('1 sur 2');
  });

  it('formules : prix, contenu, formule actuelle marquée, montée d’après `upgrade`', async () => {
    setup({ billing: ACTIVE });
    renderPage();
    await screen.findByText('Les formules');
    expect(screen.getByText('Ta formule', { selector: 'span' })).toBeTruthy();
    // Valeurs du serveur (`upgrade`), jamais calculées par l'écran.
    expect(
      screen.getByText(
        /Passe à Pro pour 7\s000 FCFA au lieu de 12\s000 FCFA\. Tu économises 5\s000 FCFA\./,
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        /Passe à Business pour 20\s000 FCFA au lieu de 25\s000 FCFA\. Tu économises 5\s000 FCFA\./,
      ),
    ).toBeTruthy();
    expect(screen.getByText('Conseils de l’Optimiseur')).toBeTruthy();
    expect(screen.queryByText('Statistiques comparées')).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Passer à / })).toHaveLength(2);
  });

  it('boutons de paiement : de vrais boutons (plus de « Bientôt disponible »), focalisables au clavier', async () => {
    setup({ billing: ACTIVE });
    renderPage();
    await screen.findByText('Les formules');
    const [button] = screen.getAllByRole('button', { name: /^Passer à / });
    expect(button?.hasAttribute('aria-disabled')).toBe(false);
    expect(button?.hasAttribute('disabled')).toBe(false);
    button?.focus();
    expect(document.activeElement).toBe(button);
    expect(screen.queryByText('Bientôt disponible')).toBeNull();
    expect(screen.getByRole('button', { name: 'Acheter des crédits' })).toBeTruthy();
  });

  it('attribution du taux seulement si un montant est converti', async () => {
    setup({ billing: ACTIVE });
    renderPage();
    await screen.findByText('Les formules');
    expect(screen.queryByRole('link', { name: /Exchange Rate API/i })).toBeNull();
    cleanup();
    const converted = {
      xaf: 12000,
      local: { amount_minor: 3100, currency: 'GHS', converted: true },
    };
    setup({
      billing: {
        ...ACTIVE,
        fx_attribution: true,
        plans: ACTIVE.plans.map((p) => (p.code === 'pro' ? { ...p, price: converted } : p)),
      },
    });
    renderPage();
    await screen.findByText('Les formules');
    expect(screen.getByRole('link', { name: /Exchange Rate API/i })).toBeTruthy();
    expect(screen.getByText(/Facturé : 12\s000 FCFA/)).toBeTruthy();
  });
});

describe('grâce, lecture seule, suspension', () => {
  it('grâce : fin de grâce affichée et Payer sur la formule en cours', async () => {
    setup({
      billing: {
        ...ACTIVE,
        status: 'grace',
        grace_until: '2027-02-15T00:00:00.000Z',
        can_subscribe: true,
        plans: plans(),
      },
    });
    renderPage({ workspaceStatus: 'grace' });
    expect(await screen.findByText('Ton abonnement est arrivé à échéance')).toBeTruthy();
    expect(screen.getByText('Date limite : 15 février')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Payer / }).length).toBe(3);
  });

  it('lecture seule', async () => {
    setup({ billing: { ...ACTIVE, status: 'read_only' } });
    renderPage({ workspaceStatus: 'read_only' });
    expect(await screen.findByText('Ton espace est en lecture seule')).toBeTruthy();
  });

  it('suspendu : se lit seulement, aucun bouton de paiement ni d’essai', async () => {
    setup({ billing: ACTIVE });
    renderPage({ workspaceStatus: 'suspended' });
    expect(await screen.findByText('Ton espace est suspendu')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Payer / })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Passer à / })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Acheter des crédits' })).toBeNull();
  });
});

describe('mouvements de crédits', () => {
  const entry = (id: number, kind: string, bucket: string, amount: number) => ({
    id,
    kind,
    bucket,
    amount,
    reason: 'Texte du serveur en français',
    created_at: '2027-01-20T10:00:00.000Z',
  });

  it('aucun mouvement : message vide, pas de « Voir plus »', async () => {
    setup({ billing: ACTIVE, ledger: [{ data: [] }] });
    renderPage();
    expect(await screen.findByText('Aucun mouvement pour le moment')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Voir plus' })).toBeNull();
  });

  it('libellé traduit d’après kind et bucket ; `reason` du serveur jamais affiché', async () => {
    setup({
      billing: ACTIVE,
      ledger: [{ data: [entry(2, 'consume', 'monthly', -3), entry(1, 'trial', 'monthly', 3)] }],
    });
    renderPage();
    expect(await screen.findByText('Crédits utilisés')).toBeTruthy();
    expect(screen.getByText('Crédits de l’essai')).toBeTruthy();
    expect(screen.getByText('\u22123')).toBeTruthy();
    expect(screen.getByText('+3')).toBeTruthy();
    expect(screen.queryByText(/Texte du serveur/)).toBeNull();
  });

  it('page par page avec le curseur : « Voir plus » demande la suite', async () => {
    const { calls } = setup({
      billing: ACTIVE,
      ledger: [
        { data: [entry(2, 'purchase', 'purchased', 5)], next_cursor: 'abc' },
        { data: [entry(1, 'expire', 'monthly', -2)], next_cursor: null },
      ],
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Voir plus' }));
    expect(await screen.findByText('Crédits expirés')).toBeTruthy();
    expect(screen.getByText('Crédits achetés')).toBeTruthy();
    expect(calls.some((c) => c.url.includes('cursor=abc'))).toBe(true);
    expect(screen.queryByRole('button', { name: 'Voir plus' })).toBeNull();
  });

  it('erreur : dit quoi faire et propose Réessayer', async () => {
    setup({ billing: ACTIVE, ledger: 'error' });
    renderPage();
    expect(
      await screen.findByText(
        'Les mouvements ne s’affichent pas. Vérifie ton téléphone, puis appuie sur Réessayer.',
      ),
    ).toBeTruthy();
  });
});

describe('anglais', () => {
  it('mêmes écrans en anglais, dates MM/JJ', async () => {
    setup({ billing: ACTIVE });
    renderPage({}, 'en');
    expect(await screen.findByText('Plan active')).toBeTruthy();
    expect(screen.getByText('Period: 01/12 to 02/11')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Upgrade to / }).length).toBe(2);
    expect(screen.queryByText('Coming soon')).toBeNull();
  });
});

describe('limite à 0 (S24)', () => {
  it('aucune formule : « 0 sur 0 », ni « Limite atteinte » ni barre pleine', async () => {
    setup({ billing: billing() });
    renderPage();
    await screen.findByText('Aucune formule pour le moment');
    const limits = screen.getByRole('region', { name: 'Tes limites' });
    const row = within(limits).getByText('0 sur 0').closest('li');
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).queryByText('Limite atteinte')).toBeNull();
    expect(
      within(limits)
        .getByRole('meter', { name: 'Campagnes' })
        .firstElementChild?.getAttribute('style'),
    ).toContain('width: 0%');
  });
  it('membres 1 sur 1 : limite atteinte, exact', async () => {
    setup({ billing: billing() });
    renderPage();
    await screen.findByText('Aucune formule pour le moment');
    expect(
      within(screen.getByRole('region', { name: 'Tes limites' })).getByText('Limite atteinte'),
    ).toBeTruthy();
  });
});

describe('une seule date de fin partout', () => {
  it('échéance à minuit UTC : carte, période, crédits et montée disent le même jour', async () => {
    setup({ billing: ACTIVE });
    renderPage();
    await screen.findByText('Formule active');
    expect(screen.getByText('Elle court jusqu’au 11 février.')).toBeTruthy();
    expect(screen.getByText('Expirent le 11 février')).toBeTruthy();
    expect(screen.getByText('Période : du 12/01 au 11/02')).toBeTruthy();
    expect(screen.queryByText(/Tu pourras choisir|ton abonnement est payé/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Passer à Pro' }));
    expect(await screen.findByText('Ton abonnement Pro finira le 11 février.')).toBeTruthy();
  });
});
