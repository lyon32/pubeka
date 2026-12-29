// @vitest-environment happy-dom
// Écrans de paiement (S25, APPFLOW §15) : récapitulatif, montée, crédits, clic [Payer] (clé d'idempotence, double clic, coupure), paiement
// en attente à reprendre, historique, rôles. `fetch` et la redirection sont simulés : aucun vrai appel, aucune vraie navigation.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messagesFor, type Locale } from '@pubeka/i18n';
import * as api from './api';
import type { Billing } from './api';
import { BillingPage, type BillingPageProps } from './billing-page';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const WS = '44444444-4444-4444-8444-444444444444';
const PAY_ID = '3f9a1c2b-0000-4000-8000-000000000001';
const CHECKOUT_URL = 'https://pay.saspay.test/checkout/abc123';
const XAF = (xaf: number) => ({ xaf, local: null });

function plan(
  code: 'starter' | 'pro' | 'business',
  xaf: number,
  credits: number,
  upgrade: Billing['plans'][number]['upgrade'] = null,
): Billing['plans'][number] {
  return {
    code,
    price: XAF(xaf),
    monthly_credits: credits,
    campaigns_per_period: 2,
    max_pages: 1,
    max_members: 1,
    features: {},
    upgrade,
  };
}

const UPGRADE_PRO = {
  amount: XAF(7000),
  savings: XAF(5000),
  extra_credits: 5,
  credits_now: 6,
  credits_after: 11,
  next_month_credits: 15,
  period_end: '2027-02-07T00:00:00.000Z',
};

function billing(over: Partial<Billing> = {}, withUpgrade = false): Billing {
  return {
    plan: null,
    status: null,
    period_start: null,
    period_end: null,
    grace_until: null,
    can_subscribe: true,
    trial: { available: false, campaigns: 1, visuals: 3, days: 7 },
    credits: { monthly: 0, bonus: 0, purchased: 0, total: 0 },
    credits_expire_at: null,
    credit_price: XAF(1000),
    quotas: {},
    plans: [
      plan('starter', 5000, 10),
      plan('pro', 12000, 15, withUpgrade ? UPGRADE_PRO : null),
      plan('business', 25000, 30, null),
    ],
    fx_attribution: false,
    ...over,
  };
}

const PAID_STARTER = billing(
  {
    plan: 'starter',
    status: 'active',
    period_start: '2027-01-07T00:00:00.000Z',
    period_end: '2027-02-07T00:00:00.000Z',
    can_subscribe: false,
    credits: { monthly: 6, bonus: 0, purchased: 0, total: 6 },
  },
  true,
);

interface Call {
  url: string;
  method: string;
  key: string | null;
  body: unknown;
}
type Responder = (call: Call, n: number) => Response | Promise<Response> | null;

function problem(status: number, code: string, reason?: string): Response {
  return Response.json(
    {
      type: 'x',
      title: 't',
      status,
      code,
      request_id: 'r',
      ...(reason === undefined ? {} : { meta: { reason } }),
    },
    { status },
  );
}

function payment(over: Record<string, unknown> = {}) {
  return {
    id: PAY_ID,
    purpose: 'subscription',
    plan_code: 'starter',
    credits_qty: null,
    amount_xaf: 5000,
    fees_xaf: null,
    debited_xaf: null,
    status: 'pending',
    paid_at: null,
    created_at: '2027-01-20T09:00:00.000Z',
    ...over,
  };
}

interface Setup {
  billing?: Billing;
  payments?: { data: unknown[]; next_cursor?: string | null }[] | 'error';
  checkout?: Responder;
}

function setup(reply: Setup) {
  const calls: Call[] = [];
  let checkoutCount = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      const call: Call = {
        url,
        method: init?.method ?? 'GET',
        key: headers.get('idempotency-key'),
        body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null,
      };
      calls.push(call);
      if (url.endsWith('/checkout') && call.method === 'POST') {
        checkoutCount += 1;
        const out = reply.checkout?.(call, checkoutCount);
        return Promise.resolve(
          out ??
            Response.json({
              payment_id: PAY_ID,
              checkout_url: CHECKOUT_URL,
              amount_xaf: 5000,
              expires_at: null,
            }),
        );
      }
      if (url.endsWith('/billing'))
        return Promise.resolve(Response.json(reply.billing ?? billing()));
      if (url.includes('/payments')) {
        if (reply.payments === 'error') return Promise.resolve(Response.json({}, { status: 500 }));
        const pages = reply.payments ?? [{ data: [] }];
        // La page suivante est celle qu'on demande par son curseur (jamais par le nombre d'appels).
        const page = url.includes('cursor=') ? pages[1] : pages[0];
        return Promise.resolve(Response.json(page));
      }
      if (url.includes('/credits/ledger')) return Promise.resolve(Response.json({ data: [] }));
      return Promise.resolve(Response.json({}, { status: 404 }));
    }),
  );
  return { calls, posts: () => calls.filter((c) => c.url.endsWith('/checkout')) };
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

let redirectTo: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  redirectTo = vi.spyOn(api.redirect, 'to').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openDialog(name: string | RegExp) {
  fireEvent.click(await screen.findByRole('button', { name }));
  return screen.findByRole('dialog');
}

describe('récapitulatif avant paiement', () => {
  it('formule : prix « + frais de paiement SasPay » SANS montant de frais, aucun remboursement, aucun prélèvement', async () => {
    setup({ billing: billing() });
    renderPage();
    const dialog = await openDialog('Payer Starter');
    expect(within(dialog).getByText('Starter, un mois')).toBeTruthy();
    expect(within(dialog).getByText(/5\s000 FCFA/)).toBeTruthy();
    expect(within(dialog).getByText('+ frais de paiement SasPay')).toBeTruthy();
    expect(
      within(dialog).getByText(
        'Aucun remboursement. Pas de prélèvement automatique : tu renouvelles chaque mois.',
      ),
    ).toBeTruthy();
    // Un seul montant d'argent dans la fenêtre : jamais un taux ni un montant de frais.
    expect(dialog.textContent.split('FCFA')).toHaveLength(2);
    expect(dialog.textContent).not.toMatch(/TVA|VAT/);
  });

  it('même récapitulatif en anglais', async () => {
    setup({ billing: billing() });
    renderPage({}, 'en');
    const dialog = await openDialog('Pay Starter');
    expect(within(dialog).getByText('Starter, one month')).toBeTruthy();
    expect(within(dialog).getByText('+ SasPay payment fees')).toBeTruthy();
    expect(
      within(dialog).getByText('No refunds. No automatic charge: you renew every month.'),
    ).toBeTruthy();
  });

  it('la fenêtre est une vraie modale : titre, fermeture à Échap, le focus revient sur le bouton', async () => {
    setup({ billing: billing() });
    renderPage();
    const opener = await screen.findByRole('button', { name: 'Payer Pro' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Avant de payer' })).toBeTruthy();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(document.activeElement).toBe(opener);
  });
});

describe('clic sur [Payer]', () => {
  it('une demande sans montant, avec Idempotency-Key, puis redirection vers le lien de SasPay', async () => {
    const { posts } = setup({ billing: billing() });
    renderPage();
    const dialog = await openDialog('Payer Pro');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Payer' }));
    await waitFor(() => {
      expect(redirectTo).toHaveBeenCalledWith(CHECKOUT_URL);
    });
    expect(posts()).toHaveLength(1);
    expect(posts()[0]?.body).toEqual({ purpose: 'subscription', plan_code: 'pro' });
    expect(posts()[0]?.key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('double clic : un seul POST, le bouton (qui a le focus à l’ouverture) est bloqué en aria-disabled pendant l’envoi', async () => {
    const { posts } = setup({
      billing: billing(),
      checkout: () => new Promise<Response>(() => undefined),
    });
    renderPage();
    const dialog = await openDialog('Payer Pro');
    const pay = within(dialog).getByRole('button', { name: 'Payer' });
    fireEvent.click(pay);
    fireEvent.click(pay);
    expect(await within(dialog).findByRole('button', { name: /Ouverture/ })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: /Ouverture/ }));
    expect(posts()).toHaveLength(1);
    expect(
      within(dialog)
        .getByRole('button', { name: /Ouverture/ })
        .getAttribute('aria-disabled'),
    ).toBe('true');
  });

  it('TR-ACC-01 : [Payer] focalisé reste focalisable pendant l’envoi (aria-disabled) et clic, double clic, Entrée, Espace n’envoient qu’une demande', async () => {
    const { posts } = setup({
      billing: billing(),
      checkout: () => new Promise<Response>(() => undefined),
    });
    renderPage();
    const dialog = await openDialog('Payer Pro');
    const pay = within(dialog).getByRole('button', { name: 'Payer' });
    pay.focus();
    fireEvent.click(pay);
    const waiting = await within(dialog).findByRole('button', { name: /Ouverture/ });
    expect(waiting).toBe(pay);
    expect(waiting.getAttribute('aria-disabled')).toBe('true');
    expect(waiting.hasAttribute('disabled')).toBe(false);
    expect(document.activeElement).toBe(waiting);
    fireEvent.click(waiting);
    fireEvent.click(waiting);
    fireEvent.keyDown(waiting, { key: 'Enter' });
    fireEvent.click(waiting);
    fireEvent.keyDown(waiting, { key: ' ' });
    fireEvent.click(waiting);
    expect(posts()).toHaveLength(1);
  });

  it('coupure réseau : message clair, [Réessayer] reprend la MÊME demande (même clé)', async () => {
    let first = true;
    const { posts } = setup({
      billing: billing(),
      checkout: () => {
        if (first) {
          first = false;
          throw new TypeError('Failed to fetch');
        }
        return null;
      },
    });
    renderPage();
    const dialog = await openDialog('Payer Pro');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Payer' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe(
      'La connexion a été coupée. Vérifie ton téléphone, puis appuie sur Réessayer.',
    );
    expect(redirectTo).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Réessayer' }));
    await waitFor(() => {
      expect(redirectTo).toHaveBeenCalledWith(CHECKOUT_URL);
    });
    expect(posts()).toHaveLength(2);
    expect(posts()[1]?.key).toBe(posts()[0]?.key);
  });

  it('un autre choix = une nouvelle clé ; après un refus du serveur aussi', async () => {
    const { posts } = setup({
      billing: billing(),
      checkout: () => problem(502, 'payment_provider_error'),
    });
    renderPage();
    let dialog = await openDialog('Payer Pro');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Payer' }));
    await within(dialog).findByRole('alert');
    // 502 : même demande, même clé.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Réessayer' }));
    await waitFor(() => {
      expect(posts()).toHaveLength(2);
    });
    expect(posts()[1]?.key).toBe(posts()[0]?.key);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Annuler' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    dialog = await openDialog('Payer Business');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Payer' }));
    await waitFor(() => {
      expect(posts()).toHaveLength(3);
    });
    expect(posts()[2]?.key).not.toBe(posts()[0]?.key);
    expect(posts()[2]?.body).toEqual({ purpose: 'subscription', plan_code: 'business' });
  });

  it('session expirée (409) : le serveur a refusé, la prochaine demande part avec une NOUVELLE clé', async () => {
    const { posts } = setup({
      billing: billing(),
      checkout: (_call, n) => (n === 1 ? problem(409, 'conflict', 'checkout_expired') : null),
    });
    renderPage();
    const dialog = await openDialog('Payer Pro');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Payer' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Cette demande de paiement a expiré. Appuie sur Payer pour en ouvrir une nouvelle.',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Payer' }));
    await waitFor(() => {
      expect(redirectTo).toHaveBeenCalled();
    });
    expect(posts()[1]?.key).not.toBe(posts()[0]?.key);
  });

  it('lien de paiement qui n’est pas https vers SasPay : jamais ouvert', async () => {
    setup({
      billing: billing(),
      checkout: () =>
        Response.json({
          payment_id: PAY_ID,
          checkout_url: 'https://pirate.example/saspay.me',
          amount_xaf: 5000,
          expires_at: null,
        }),
    });
    renderPage();
    const dialog = await openDialog('Payer Pro');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Payer' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'Le lien de paiement n’a pas pu être vérifié',
    );
    expect(redirectTo).not.toHaveBeenCalled();
  });

  it.each([
    [
      'period_in_progress',
      'Ton abonnement est déjà payé. Tu pourras payer le mois suivant quand celui-ci sera fini.',
    ],
    [
      'upgrade_period_too_long',
      'Cette montée n’est pas possible pour le moment. Tu pourras choisir une formule à la fin de ton abonnement.',
    ],
    ['no_subscription', 'Tu n’as pas d’abonnement à faire monter. Choisis une formule à payer.'],
    ['not_higher_plan', 'Tu peux seulement passer à une formule plus chère. Choisis-en une autre.'],
    [
      'payment_not_pending',
      'Ce paiement est déjà terminé. Ferme cette fenêtre pour voir où tu en es.',
    ],
    [
      'payment_in_progress',
      'Un paiement attend ta validation sur ton téléphone. Termine-le, ou attends quelques minutes avant de réessayer.',
    ],
  ])('409 « %s » : un message simple qui dit quoi faire', async (reason, message) => {
    setup({ billing: billing(), checkout: () => problem(409, 'conflict', reason) });
    renderPage();
    const dialog = await openDialog('Payer Pro');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Payer' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(message);
  });

  it('refus sans issue : plus de bouton [Payer], seulement [Fermer]', async () => {
    setup({ billing: billing(), checkout: () => problem(409, 'conflict', 'period_in_progress') });
    renderPage();
    const dialog = await openDialog('Payer Pro');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Payer' }));
    await within(dialog).findByRole('alert');
    expect(within(dialog).queryByRole('button', { name: 'Payer' })).toBeNull();
    expect(within(dialog).getAllByRole('button', { name: 'Fermer' }).length).toBeGreaterThan(0);
  });

  it('502 SasPay : « tu n’as encore rien payé », en anglais aussi', async () => {
    setup({ billing: billing(), checkout: () => problem(502, 'payment_provider_error') });
    renderPage({}, 'en');
    const dialog = await openDialog('Pay Pro');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pay' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'The payment page did not open. You have not paid anything yet: tap Try again.',
    );
  });
});

describe('montée de formule (valeurs du serveur)', () => {
  it('sur chaque formule plus élevée : « Passe à Pro pour … au lieu de … Tu économises … »', async () => {
    setup({ billing: PAID_STARTER });
    renderPage();
    expect(
      await screen.findByText(
        /Passe à Pro pour 7\s000 FCFA au lieu de 12\s000 FCFA\. Tu économises 5\s000 FCFA\./,
      ),
    ).toBeTruthy();
    // La même formule n'a aucun bouton, la formule plus chère sans montée du serveur non plus.
    expect(screen.queryByRole('button', { name: /^Payer / })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Passer à Starter' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Passer à Business' })).toBeNull();
  });

  it('avant de payer : fin d’abonnement et crédits, lus dans la réponse du serveur', async () => {
    const { posts } = setup({ billing: PAID_STARTER });
    renderPage();
    const dialog = await openDialog('Passer à Pro');
    expect(within(dialog).getByText('Ton abonnement Pro finira le 6 février.')).toBeTruthy();
    expect(
      within(dialog).getByText(
        'Il te reste 6 crédits. Avec Pro, tu en reçois 5 de plus : tu auras 11 crédits. Le mois prochain, si tu renouvelles Pro, tu recevras 15 crédits.',
      ),
    ).toBeTruthy();
    expect(within(dialog).getByText(/7\s000 FCFA/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Payer' }));
    await waitFor(() => {
      expect(redirectTo).toHaveBeenCalled();
    });
    expect(posts()[0]?.body).toEqual({ purpose: 'upgrade', plan_code: 'pro' });
  });

  it('les chiffres changent avec la réponse : aucun chiffre codé en dur', async () => {
    const other = {
      ...PAID_STARTER,
      plans: PAID_STARTER.plans.map((p) =>
        p.code === 'pro' && p.upgrade !== null
          ? {
              ...p,
              upgrade: {
                ...p.upgrade,
                amount: XAF(4200),
                savings: XAF(7800),
                credits_now: 1,
                extra_credits: 9,
                credits_after: 10,
                next_month_credits: 21,
                period_end: '2027-03-01T00:00:00.000Z',
              },
            }
          : p,
      ),
    };
    setup({ billing: other });
    renderPage();
    expect(
      await screen.findByText(
        /Passe à Pro pour 4\s200 FCFA au lieu de 12\s000 FCFA\. Tu économises 7\s800 FCFA\./,
      ),
    ).toBeTruthy();
    const dialog = await openDialog('Passer à Pro');
    expect(within(dialog).getByText('Ton abonnement Pro finira le 28 février.')).toBeTruthy();
    expect(
      within(dialog).getByText(
        'Il te reste 1 crédit. Avec Pro, tu en reçois 9 de plus : tu auras 10 crédits. Le mois prochain, si tu renouvelles Pro, tu recevras 21 crédits.',
      ),
    ).toBeTruthy();
  });

  it('en anglais', async () => {
    setup({ billing: PAID_STARTER });
    renderPage({}, 'en');
    expect(
      await screen.findByText(
        /Upgrade to Pro for 7,000 FCFA instead of 12,000 FCFA\. You save 5,000 FCFA\./,
      ),
    ).toBeTruthy();
    const dialog = await openDialog('Upgrade to Pro');
    expect(within(dialog).getByText('Your Pro subscription will end on February 6.')).toBeTruthy();
    expect(
      within(dialog).getByText(
        'You have 6 credits left. With Pro, you get 5 more: you will have 11 credits. Next month, if you renew Pro, you will get 15 credits.',
      ),
    ).toBeTruthy();
  });

  it.each([
    [
      'essai en cours',
      { plan: 'trial', status: 'trialing', period_end: '2027-01-27T00:00:00.000Z' },
      'active',
    ],
    [
      'abonnement terminé',
      { plan: 'starter', status: 'canceled', period_end: '2027-01-10T00:00:00.000Z' },
      'locked',
    ],
    [
      'en délai de paiement',
      {
        plan: 'starter',
        status: 'grace',
        period_end: '2027-01-18T00:00:00.000Z',
        grace_until: '2027-01-21T00:00:00.000Z',
      },
      'grace',
    ],
    ['aucune formule', { plan: null, status: null }, 'active'],
  ] as const)(
    'JAMAIS affiché : %s, même si l’API envoyait une montée',
    async (_name, over, workspaceStatus) => {
      setup({ billing: { ...PAID_STARTER, ...over, can_subscribe: true } });
      renderPage({ workspaceStatus });
      await screen.findByText('Les formules');
      expect(screen.queryByText(/Tu économises/)).toBeNull();
      expect(screen.queryByRole('button', { name: /^Passer à / })).toBeNull();
      expect(screen.getAllByRole('button', { name: /^Payer / })).toHaveLength(3);
    },
  );
});

describe('aucun paiement d’avance', () => {
  it('pendant une période payée : pas de bouton pour la même formule ni une moins chère, et aucune explication sur le paiement d’avance', async () => {
    setup({ billing: { ...PAID_STARTER, plan: 'pro', plans: PAID_STARTER.plans } });
    renderPage();
    await screen.findByText('Les formules');
    expect(screen.queryByText(/Ton abonnement est payé/)).toBeNull();
    expect(screen.queryByText(/Tu pourras choisir/)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Payer / })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Passer à Starter' })).toBeNull();
  });

  it('période finie (`can_subscribe`) : [Payer] sur chaque formule, y compris la même', async () => {
    setup({ billing: { ...PAID_STARTER, can_subscribe: true, status: 'grace' } });
    renderPage({ workspaceStatus: 'grace' });
    await screen.findByText('Les formules');
    expect(screen.getAllByRole('button', { name: /^Payer / })).toHaveLength(3);
    expect(screen.queryByText(/Tu pourras choisir/)).toBeNull();
  });
});

describe('rôles et accès', () => {
  it.each(['editor', 'viewer'] as const)(
    '%s : une explication, aucun bouton, aucun appel',
    (role) => {
      const { calls } = setup({ billing: billing() });
      renderPage({ role });
      expect(screen.getByText('Seul le propriétaire gère l’abonnement')).toBeTruthy();
      expect(screen.queryByRole('button')).toBeNull();
      expect(calls).toHaveLength(0);
    },
  );

  it('accès verrouillé : payer reste possible', async () => {
    setup({
      billing: billing({
        plan: 'starter',
        status: 'canceled',
        period_end: '2027-01-10T00:00:00.000Z',
      }),
    });
    renderPage({ workspaceStatus: 'locked' });
    await screen.findByText('Les formules');
    expect(screen.getAllByRole('button', { name: /^Payer / })).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Acheter des crédits' })).toBeTruthy();
  });

  it('suspendu : aucun bouton de paiement', async () => {
    setup({ billing: billing() });
    renderPage({ workspaceStatus: 'suspended' });
    await screen.findByText('Ton espace est suspendu');
    expect(screen.queryByRole('button', { name: /^Payer / })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Acheter des crédits' })).toBeNull();
  });

  it('[Commencer mon essai] reste le seul bouton principal tant qu’il est proposé', async () => {
    setup({ billing: billing({ trial: { available: true, campaigns: 1, visuals: 3, days: 7 } }) });
    renderPage();
    const pay = await screen.findByRole('button', { name: 'Payer Pro' });
    expect(pay.className).not.toContain('bg-accent');
    expect(screen.getByRole('button', { name: 'Commencer mon essai' }).className).toContain(
      'bg-accent',
    );
  });
});

describe('acheter des crédits', () => {
  it('quantité : choix rapides, saisie libre, total, jamais de montant envoyé', async () => {
    const { posts } = setup({ billing: billing() });
    renderPage();
    const dialog = await openDialog('Acheter des crédits');
    expect(within(dialog).getByText('5 crédits')).toBeTruthy();
    expect(within(dialog).getAllByText(/5\s000 FCFA/).length).toBeGreaterThan(0);
    fireEvent.click(within(dialog).getByRole('button', { name: '10' }));
    expect(within(dialog).getByText('10 crédits')).toBeTruthy();
    expect(within(dialog).getByText(/10\s000 FCFA/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '10' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    fireEvent.change(within(dialog).getByLabelText('Autre quantité'), { target: { value: '12' } });
    expect(within(dialog).getByText(/12\s000 FCFA/)).toBeTruthy();
    expect(
      within(dialog).getByText(
        'Aucun remboursement. Pas de prélèvement automatique. Ces crédits n’expirent jamais.',
      ),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Payer' }));
    await waitFor(() => {
      expect(redirectTo).toHaveBeenCalled();
    });
    expect(posts()[0]?.body).toEqual({ purpose: 'credits', credits_qty: 12 });
  });

  it.each(['0', '1001', '2,5', 'abc', ''])(
    'quantité « %s » : [Payer] désactivé, erreur dite (sauf champ vide)',
    async (value) => {
      const { posts } = setup({ billing: billing() });
      renderPage();
      const dialog = await openDialog('Acheter des crédits');
      fireEvent.change(within(dialog).getByLabelText('Autre quantité'), { target: { value } });
      expect(within(dialog).getByRole('button', { name: 'Payer' }).hasAttribute('disabled')).toBe(
        true,
      );
      if (value !== '')
        expect(within(dialog).getByText('Entre un nombre entier de 1 à 1 000.')).toBeTruthy();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Payer' }));
      expect(posts()).toHaveLength(0);
    },
  );
});

describe('paiement en attente à la reprise', () => {
  it('visible en haut de /abonnement : [Reprendre le paiement] relance la même demande, [Voir l’état] mène à la vérification', async () => {
    const { posts } = setup({ billing: billing(), payments: [{ data: [payment()] }] });
    renderPage();
    const banner = await screen.findByRole('region', { name: 'Tu as un paiement en attente' });
    expect(within(banner).getByText(/5\s000 FCFA pour Starter, un mois\./)).toBeTruthy();
    const state = within(banner).getByRole('link', { name: 'Voir l’état' });
    expect(state.getAttribute('href')).toBe(`/abonnement/verification?payment=${PAY_ID}`);
    fireEvent.click(within(banner).getByRole('button', { name: 'Reprendre le paiement' }));
    await waitFor(() => {
      expect(redirectTo).toHaveBeenCalledWith(CHECKOUT_URL);
    });
    expect(posts()[0]?.body).toEqual({ purpose: 'subscription', plan_code: 'starter' });
  });

  it('un paiement de crédits se reprend avec sa quantité', async () => {
    const { posts } = setup({
      billing: billing(),
      payments: [
        {
          data: [
            payment({ purpose: 'credits', plan_code: null, credits_qty: 7, amount_xaf: 7000 }),
          ],
        },
      ],
    });
    renderPage();
    const banner = await screen.findByRole('region', { name: 'Tu as un paiement en attente' });
    expect(within(banner).getByText(/7\s000 FCFA pour 7 crédits\./)).toBeTruthy();
    fireEvent.click(within(banner).getByRole('button', { name: 'Reprendre le paiement' }));
    await waitFor(() => {
      expect(posts()).toHaveLength(1);
    });
    expect(posts()[0]?.body).toEqual({ purpose: 'credits', credits_qty: 7 });
  });

  it('aucun paiement en attente : pas de bandeau ; un paiement réussi ou échoué non plus', async () => {
    setup({
      billing: billing(),
      payments: [
        { data: [payment({ status: 'succeeded' }), payment({ id: 'x', status: 'failed' })] },
      ],
    });
    renderPage();
    await screen.findByText('Tes paiements');
    expect(screen.queryByText('Tu as un paiement en attente')).toBeNull();
  });

  it('la reprise refusée (409 expirée) dit quoi faire', async () => {
    setup({
      billing: billing(),
      payments: [{ data: [payment()] }],
      checkout: () => problem(409, 'conflict', 'checkout_expired'),
    });
    renderPage();
    const banner = await screen.findByRole('region', { name: 'Tu as un paiement en attente' });
    fireEvent.click(within(banner).getByRole('button', { name: 'Reprendre le paiement' }));
    expect((await within(banner).findByRole('alert')).textContent).toContain('a expiré');
  });
});

describe('historique des paiements', () => {
  const rows = [
    payment({
      id: 'aaaaaaaa-0000-4000-8000-000000000001',
      status: 'succeeded',
      amount_xaf: 5000,
      fees_xaf: 150,
      debited_xaf: 5150,
      paid_at: '2027-01-07T08:00:00.000Z',
    }),
    payment({
      id: 'bbbbbbbb-0000-4000-8000-000000000002',
      purpose: 'upgrade',
      plan_code: 'pro',
      status: 'failed',
      amount_xaf: 7000,
    }),
    payment({
      id: 'cccccccc-0000-4000-8000-000000000003',
      purpose: 'credits',
      plan_code: null,
      credits_qty: 3,
      status: 'manual',
      amount_xaf: 3000,
    }),
  ];

  it('date, objet, prix, frais exacts, total débité, statut, référence ; inconnu dit inconnu', async () => {
    setup({ billing: billing(), payments: [{ data: rows }] });
    renderPage();
    const section = await screen.findByRole('region', { name: 'Tes paiements' });
    const items = await within(section).findAllByRole('listitem');
    expect(items).toHaveLength(3);
    const [one, two, three] = items.map((item) => within(item));
    const first = one;
    expect(first?.getByText('Starter, un mois')).toBeTruthy();
    expect(first?.getByText('Payé')).toBeTruthy();
    expect(first?.getByText(/5\s000 FCFA/)).toBeTruthy();
    expect(first?.getByText(/^150\sFCFA$/)).toBeTruthy();
    expect(first?.getByText(/5\s150 FCFA/)).toBeTruthy();
    expect(first?.getByText(/Réf\. AAAAAAAA/)).toBeTruthy();
    expect(first?.getByText(/7 janv\. 2027/)).toBeTruthy();
    const second = two;
    expect(second?.getByText('Passage à Pro')).toBeTruthy();
    expect(second?.getByText('Échoué')).toBeTruthy();
    expect(second?.getAllByText('Pas encore connu')).toHaveLength(2);
    expect(three?.getByText('En vérification')).toBeTruthy();
    expect(three?.getByText('3 crédits')).toBeTruthy();
  });

  it('vide : message qui dit quoi attendre', async () => {
    setup({ billing: billing(), payments: [{ data: [] }] });
    renderPage();
    expect(await screen.findByText('Aucun paiement pour le moment')).toBeTruthy();
  });

  it('erreur : dit quoi faire, [Réessayer] relit', async () => {
    const { calls } = setup({ billing: billing(), payments: 'error' });
    renderPage();
    expect(
      await screen.findByText(
        'Tes paiements ne s’affichent pas. Vérifie ton téléphone, puis appuie sur Réessayer.',
      ),
    ).toBeTruthy();
    const before = calls.filter((c) => c.url.includes('/payments')).length;
    // Le bouton [Réessayer] de l'historique : celui du bloc d'erreur qui parle des paiements.
    const alerts = screen.getAllByRole('alert');
    const retry = alerts
      .map((alert) => within(alert).queryByRole('button', { name: 'Réessayer' }))
      .find((button) => button !== null);
    expect(retry).toBeTruthy();
    if (retry) fireEvent.click(retry);
    await waitFor(() => {
      expect(calls.filter((c) => c.url.includes('/payments')).length).toBeGreaterThan(before);
    });
  });

  it('page par page avec le curseur : « Voir plus »', async () => {
    const { calls } = setup({
      billing: billing(),
      payments: [
        { data: [rows[0]], next_cursor: 'c2' },
        { data: [rows[1]], next_cursor: null },
      ],
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Voir plus' }));
    await waitFor(() => {
      expect(calls.some((c) => c.url.includes('cursor=c2'))).toBe(true);
    });
    expect(await screen.findByText('Passage à Pro')).toBeTruthy();
  });

  it('en anglais', async () => {
    setup({ billing: billing(), payments: [{ data: [rows[0]] }] });
    renderPage({}, 'en');
    expect(await screen.findByText('Your payments')).toBeTruthy();
    expect(await screen.findByText('Paid')).toBeTruthy();
    expect(screen.getByText(/Ref\. AAAAAAAA/)).toBeTruthy();
  });
});
