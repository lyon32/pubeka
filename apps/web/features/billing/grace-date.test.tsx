// @vitest-environment happy-dom
// S24 : « Renouvelle avant le … » dit la MÊME date dans le bandeau de la coque et dans la page /abonnement (l'échéance elle-même,
// dans le fuseau de la session), même pour une échéance à minuit UTC.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { messagesFor } from '@pubeka/i18n';
import { AccessBanner } from '../shell/access-banner';
import { SessionProvider, type SessionValue } from '../shell/session-context';
import { BillingPage } from './billing-page';

const GRACE_UNTIL = '2027-01-27T00:00:00.000Z';

function session(timezone: string): SessionValue {
  return {
    userId: 'u',
    email: 'a@exemple.test',
    firstName: 'Awa',
    lastName: null,
    locale: 'fr',
    theme: 'light',
    timezone,
    serverNow: '2027-01-25T10:00:00.000Z',
    workspace: {
      id: 'w',
      name: 'Awa',
      role: 'owner',
      plan: 'pro',
      status: 'grace',
      graceUntil: GRACE_UNTIL,
    },
  };
}

const BILLING = {
  plan: 'pro',
  status: 'grace',
  period_start: '2026-12-27T00:00:00.000Z',
  period_end: '2027-01-24T00:00:00.000Z',
  grace_until: GRACE_UNTIL,
  trial: { available: false, campaigns: 1, visuals: 3, days: 7 },
  credits: { monthly: 0, bonus: 0, purchased: 0, total: 0 },
  credits_expire_at: null,
  credit_price: { xaf: 1000, local: null },
  quotas: {},
  plans: [],
  fx_attribution: false,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('date de la grâce : bandeau et page', () => {
  it.each(['UTC', 'Africa/Douala'])('fuseau %s : la même date partout', async (timezone) => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) =>
        Promise.resolve(
          (typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url
          ).includes('/credits/ledger')
            ? Response.json({ data: [] })
            : Response.json(BILLING),
        ),
      ),
    );
    render(
      <NextIntlClientProvider locale="fr" messages={messagesFor('fr')}>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <SessionProvider value={session(timezone)}>
            <AccessBanner />
            <BillingPage
              workspaceId="w"
              role="owner"
              workspaceStatus="grace"
              serverNow="2027-01-25T10:00:00.000Z"
            />
          </SessionProvider>
        </QueryClientProvider>
      </NextIntlClientProvider>,
    );
    expect(await screen.findByText('Renouvelle avant le 27 janvier')).toBeTruthy();
    expect(await screen.findByText(/Renouvelle avant le 27 janvier pour garder/)).toBeTruthy();
    expect(screen.getByText('Date limite : 27 janvier')).toBeTruthy();
  });
});
