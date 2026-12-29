// @vitest-environment happy-dom
// Choix avant de payer une formule plus petite (EC-CAMP-03, EC-TEAM-07, TR-PLA-08) : Pubeka ne choisit jamais à la place du propriétaire,
// [Payer] n'est actif qu'une fois le choix fait, on ne peut pas en choisir trop, et un refus du serveur (données périmées) redonne la main.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messagesFor, type Locale } from '@pubeka/i18n';
import * as api from './api';
import type { Billing } from './api';
import { BillingPage } from './billing-page';
import { keepNeeds, keepPayload, keepReady, toggleId, type KeepSelection } from './keep-model';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));

const WS = '44444444-4444-4444-8444-444444444444';
const P1 = '10000000-0000-4000-8000-000000000001';
const P2 = '10000000-0000-4000-8000-000000000002';
const P3 = '10000000-0000-4000-8000-000000000003';
const OWNER = '20000000-0000-4000-8000-000000000001';
const M2 = '20000000-0000-4000-8000-000000000002';
const M3 = '20000000-0000-4000-8000-000000000003';
const CHECKOUT_URL = 'https://pay.saspay.test/checkout/abc123';
const XAF = (xaf: number) => ({ xaf, local: null });

function plan(code: 'starter' | 'pro' | 'business', xaf: number, pages: number, members: number) {
  return {
    code,
    price: XAF(xaf),
    monthly_credits: 10,
    campaigns_per_period: 2,
    max_pages: pages,
    max_members: members,
    features: {},
    upgrade: null,
  };
}

function billing(quotas: Billing['quotas'] = { pages_active: 3, members: 3 }): Billing {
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
    quotas,
    plans: [plan('starter', 5000, 1, 1), plan('pro', 12000, 2, 3), plan('business', 25000, 10, 5)],
    fx_attribution: false,
  };
}

const PAGES = {
  data: [P1, P2, P3].map((id, i) => ({
    id,
    meta_page_id: `20000000000${String(i)}`,
    name: `Page ${String(i + 1)}`,
    active: true,
  })),
  quotas: { pages_active: 3, pages_limit: 3 },
};
const MEMBERS = {
  data: [
    { profile_id: OWNER, name: 'Awa', email: 'awa@exemple.com', role: 'owner' },
    { profile_id: M2, name: 'Koffi', email: 'koffi@exemple.com', role: 'editor' },
    { profile_id: M3, name: 'Mariam', email: 'mariam@exemple.com', role: 'viewer' },
  ],
};

interface Call {
  url: string;
  method: string;
  body: unknown;
  key: string | null;
}

function setup(
  opts: {
    billing?: Billing;
    checkout?: () => Response;
    lost?: string;
    /** Cette Page est perdue chez Meta à partir du premier paiement tenté. */
    lostAfterCheckout?: string;
  } = {},
) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      const headers = new Headers(init?.headers);
      calls.push({ url, method, body, key: headers.get('idempotency-key') });
      if (url.endsWith('/checkout') && method === 'POST') {
        return Promise.resolve(
          opts.checkout?.() ??
            Response.json({
              payment_id: '3f9a1c2b-0000-4000-8000-000000000001',
              checkout_url: CHECKOUT_URL,
              amount_xaf: 5000,
              expires_at: null,
            }),
        );
      }
      if (url.endsWith('/billing'))
        return Promise.resolve(Response.json(opts.billing ?? billing()));
      // Lecture dédiée, permise aussi à un espace verrouillé : jamais GET /pages ni GET /members.
      if (url.endsWith('/plan-choice')) {
        return Promise.resolve(
          Response.json({
            pages: PAGES.data
              .filter((p) => p.active)
              .map((p) => ({
                id: p.id,
                name: p.name,
                lost:
                  p.id === opts.lost ||
                  (p.id === opts.lostAfterCheckout &&
                    calls.some((c) => c.url.endsWith('/checkout'))),
              })),
            members: MEMBERS.data,
          }),
        );
      }
      if (url.includes('/payments')) return Promise.resolve(Response.json({ data: [] }));
      if (url.includes('/credits/ledger')) return Promise.resolve(Response.json({ data: [] }));
      return Promise.resolve(Response.json({}, { status: 404 }));
    }),
  );
  return { calls, posts: () => calls.filter((c) => c.url.endsWith('/checkout')) };
}

function renderPage(locale: Locale = 'fr') {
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

const payButton = (dialog: HTMLElement) => within(dialog).getByRole('button', { name: 'Payer' });

describe('choix avant de payer : règles pures', () => {
  const needs = keepNeeds(plan('starter', 5000, 1, 1), { pages_active: 3, members: 3 });
  const empty: KeepSelection = { pageIds: [], memberIds: [], membersConfirmed: false };

  it('EC-CAMP-03 : le besoin vient des chiffres chargés ; aucun besoin si la formule suffit', () => {
    expect(needs.pages).toBe(true);
    expect(needs.members).toBe(true);
    expect(needs.othersAllowed).toBe(0);
    const roomy = keepNeeds(plan('business', 25000, 10, 5), { pages_active: 3, members: 3 });
    expect(roomy.pages || roomy.members).toBe(false);
  });

  it('EC-TEAM-07 : le propriétaire compte dans la limite et n’est jamais envoyé', () => {
    const pro = keepNeeds(plan('pro', 12000, 2, 3), { pages_active: 1, members: 5 });
    expect(pro.othersAllowed).toBe(2);
    const choice: KeepSelection = { pageIds: [], memberIds: [M2], membersConfirmed: true };
    expect(keepPayload(pro, choice)).toEqual({ keepMemberIds: [M2] });
  });

  it('rien n’est choisi à la place du client : [Payer] attend le choix et la confirmation', () => {
    expect(keepReady(needs, empty)).toBe(false);
    expect(keepReady(needs, { ...empty, pageIds: [P1] })).toBe(false);
    expect(keepReady(needs, { ...empty, pageIds: [P1], membersConfirmed: true })).toBe(true);
    // Trop de Pages pour la formule : refusé même si l'écran était contourné.
    expect(keepReady(needs, { ...empty, pageIds: [P1, P2], membersConfirmed: true })).toBe(false);
  });

  it('on ne choisit jamais plus que le maximum', () => {
    expect(toggleId([P1], P2, 1)).toEqual([P1]);
    expect(toggleId([P1], P1, 1)).toEqual([]);
    expect(toggleId([P1], P2, 2)).toEqual([P1, P2]);
  });
});

describe('fenêtre « Avant de payer » : choix des Pages et de l’équipe', () => {
  it('EC-CAMP-03 : Starter, 3 Pages actives : rien de présélectionné, 1 sur 1 choisie, conséquence écrite, [Payer] attend', async () => {
    const { posts } = setup();
    renderPage();
    const dialog = await openDialog('Payer Starter');
    expect(await within(dialog).findByText('Choisis ce que tu gardes')).toBeTruthy();
    const radios = within(dialog).getAllByRole('radio');
    expect(radios).toHaveLength(3);
    expect(radios.every((r) => !(r as HTMLInputElement).checked)).toBe(true);
    expect(within(dialog).getByText('0 sur 1 choisie')).toBeTruthy();
    expect(
      within(dialog).getByText(
        /Quand ta nouvelle formule commence, les Pages que tu ne gardes pas/,
      ),
    ).toBeTruthy();
    expect(payButton(dialog).hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Page 2' }));
    expect(within(dialog).getByText('1 sur 1 choisie')).toBeTruthy();
    // Un autre choix remplace le premier : jamais 2 sur 1.
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Page 3' }));
    expect(within(dialog).getByText('1 sur 1 choisie')).toBeTruthy();
    // L'équipe : il reste à confirmer le retrait des autres.
    expect(payButton(dialog).hasAttribute('disabled')).toBe(true);
    expect(posts()).toHaveLength(0);
    fireEvent.click(
      within(dialog).getByRole('checkbox', { name: /ces personnes perdent l’accès/ }),
    );
    expect(payButton(dialog).hasAttribute('disabled')).toBe(false);
    fireEvent.click(payButton(dialog));
    await waitFor(() => {
      expect(redirectTo).toHaveBeenCalledWith(CHECKOUT_URL);
    });
    expect(posts()[0]?.body).toEqual({
      purpose: 'subscription',
      plan_code: 'starter',
      keep_page_ids: [P3],
      keep_member_ids: [],
    });
  });

  it('APPFLOW §2.1 : une Page perdue chez Meta est grisée, non cochable, avec sa raison, et ne se choisit jamais', async () => {
    setup({ lost: P3 });
    renderPage();
    const dialog = await openDialog('Payer Starter');
    await within(dialog).findByText('Choisis ce que tu gardes');
    const lost = within(dialog).getByRole('radio', { name: /Page 3/ });
    expect((lost as HTMLInputElement).disabled).toBe(true);
    expect(within(dialog).getByText('Page perdue chez Meta')).toBeTruthy();
    fireEvent.click(lost);
    expect((lost as HTMLInputElement).checked).toBe(false);
    expect(within(dialog).getByText('0 sur 1 choisie')).toBeTruthy();
    expect(payButton(dialog).hasAttribute('disabled')).toBe(true);
  });

  it('409 page_lost : la liste est relue dans la fenêtre, la Page perdue grisée et décochée, [Payer] reste, un nouveau clic est une NOUVELLE demande', async () => {
    let first = true;
    const { posts } = setup({
      lostAfterCheckout: P3,
      checkout: () => {
        if (!first) return undefined as never;
        first = false;
        return Response.json(
          {
            status: 409,
            code: 'conflict',
            title: 't',
            request_id: 'r',
            meta: { reason: 'page_lost' },
          },
          { status: 409 },
        );
      },
    });
    renderPage();
    const dialog = await openDialog('Payer Starter');
    await within(dialog).findByText('Choisis ce que tu gardes');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Page 3' }));
    fireEvent.click(
      within(dialog).getByRole('checkbox', { name: /ces personnes perdent l’accès/ }),
    );
    fireEvent.click(payButton(dialog));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('n’est plus accessible chez Meta');
    // La fenêtre reste ouverte, [Payer] est là mais inactif tant que le choix est incomplet.
    await waitFor(() => {
      expect(
        (within(dialog).getByRole('radio', { name: /Page 3/ }) as HTMLInputElement).disabled,
      ).toBe(true);
    });
    expect(
      (within(dialog).getByRole('radio', { name: /Page 3/ }) as HTMLInputElement).checked,
    ).toBe(false);
    expect(within(dialog).getByText('Page perdue chez Meta')).toBeTruthy();
    expect(within(dialog).getByText('0 sur 1 choisie')).toBeTruthy();
    expect(payButton(dialog).hasAttribute('disabled')).toBe(true);
    // Le message est annoncé et le focus reste dans la fenêtre.
    expect(dialog.contains(document.activeElement)).toBe(true);
    // Choisir de nouveau puis payer : une seconde demande, avec une autre clé, jamais relancée toute seule.
    expect(posts()).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Page 2' }));
    expect(payButton(dialog).hasAttribute('disabled')).toBe(false);
    expect(posts()).toHaveLength(1);
    fireEvent.click(payButton(dialog));
    await waitFor(() => {
      expect(posts()).toHaveLength(2);
    });
    expect(posts()[1]?.body).toMatchObject({ keep_page_ids: [P2] });
    expect(posts()[1]?.key).not.toBe(posts()[0]?.key);
  });

  it('EC-TEAM-07 : le propriétaire est montré non retirable, les autres se cochent, jamais plus que la formule', async () => {
    const small = billing({ pages_active: 1, members: 3 });
    small.plans = [
      plan('starter', 5000, 1, 1),
      plan('pro', 12000, 2, 2),
      plan('business', 25000, 10, 5),
    ];
    const { posts } = setup({ billing: small });
    renderPage();
    const dialog = await openDialog('Payer Pro');
    expect(await within(dialog).findByText('Toi, propriétaire')).toBeTruthy();
    expect(within(dialog).getByText('Tu restes toujours dans l’équipe.')).toBeTruthy();
    // Pas de case pour le propriétaire.
    expect(within(dialog).queryByRole('checkbox', { name: /Awa/ })).toBeNull();
    const koffi = within(dialog).getByRole('checkbox', { name: /Koffi/ });
    const mariam = within(dialog).getByRole('checkbox', { name: /Mariam/ });
    expect(within(dialog).getByText('0 sur 1 choisie, en plus de toi')).toBeTruthy();
    fireEvent.click(koffi);
    expect(mariam.hasAttribute('disabled')).toBe(true);
    expect(within(dialog).getByText('1 sur 1 choisie, en plus de toi')).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole('checkbox', { name: /les personnes non cochées perdent/ }),
    );
    fireEvent.click(payButton(dialog));
    await waitFor(() => {
      expect(redirectTo).toHaveBeenCalled();
    });
    expect(posts()[0]?.body).toEqual({
      purpose: 'subscription',
      plan_code: 'pro',
      keep_member_ids: [M2],
    });
  });

  it('aucun choix demandé quand la formule suffit : la demande part sans Pages ni membres', async () => {
    const { posts } = setup({ billing: billing({ pages_active: 1, members: 1 }) });
    renderPage();
    const dialog = await openDialog('Payer Starter');
    expect(within(dialog).queryByText('Choisis ce que tu gardes')).toBeNull();
    fireEvent.click(payButton(dialog));
    await waitFor(() => {
      expect(redirectTo).toHaveBeenCalled();
    });
    expect(posts()[0]?.body).toEqual({ purpose: 'subscription', plan_code: 'starter' });
  });

  it('données périmées : le serveur demande un choix (402), le message dit quoi faire et les chiffres sont relus', async () => {
    const stale = billing({ pages_active: 1, members: 1 });
    const { posts } = setup({
      billing: stale,
      checkout: () =>
        Response.json(
          {
            status: 402,
            code: 'page_limit_reached',
            title: 't',
            request_id: 'r',
            meta: { reason: 'choice_required', pages_active: 3, pages_limit: 1 },
          },
          { status: 402 },
        ),
    });
    renderPage();
    const dialog = await openDialog('Payer Starter');
    fireEvent.click(payButton(dialog));
    expect(
      await within(dialog).findByText(/Ton espace a changé : choisis ce que tu gardes/),
    ).toBeTruthy();
    expect(posts()).toHaveLength(1);
    expect(redirectTo).not.toHaveBeenCalled();
    // Pas une impasse : on peut encore appuyer sur Payer après avoir fait son choix.
    expect(within(dialog).queryByRole('button', { name: 'Fermer' })).not.toBeNull();
  });

  it('choix devenu invalide (400) : on le redemande et la sélection est vidée', async () => {
    const { posts } = setup({
      checkout: () =>
        Response.json(
          {
            status: 400,
            code: 'validation_failed',
            title: 't',
            request_id: 'r',
            errors: [{ field: 'keep_page_ids', code: 'invalid_pages', message: 'x' }],
          },
          { status: 400 },
        ),
    });
    renderPage();
    const dialog = await openDialog('Payer Starter');
    fireEvent.click(await within(dialog).findByRole('radio', { name: 'Page 1' }));
    fireEvent.click(
      within(dialog).getByRole('checkbox', { name: /ces personnes perdent l’accès/ }),
    );
    fireEvent.click(payButton(dialog));
    expect(await within(dialog).findByText(/Ton choix n’est plus valable/)).toBeTruthy();
    expect(posts()).toHaveLength(1);
    expect(within(dialog).getByText('0 sur 1 choisie')).toBeTruthy();
    expect(payButton(dialog).hasAttribute('disabled')).toBe(true);
  });

  it('erreur de chargement des Pages : dit quoi faire, [Payer] reste bloqué', async () => {
    setup();
    const original = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/plan-choice'))
          return Promise.resolve(Response.json({}, { status: 500 }));
        return original(input, init);
      }),
    );
    renderPage();
    const dialog = await openDialog('Payer Starter');
    expect(await within(dialog).findByText(/Tes Pages n’ont pas pu être chargées/)).toBeTruthy();
    expect(payButton(dialog).hasAttribute('disabled')).toBe(true);
  });

  it('en anglais', async () => {
    setup();
    renderPage('en');
    const dialog = await openDialog('Pay Starter');
    expect(await within(dialog).findByText('Choose what you keep')).toBeTruthy();
    expect(within(dialog).getByText('0 of 1 chosen')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Pay' }).hasAttribute('disabled')).toBe(true);
  });
});
