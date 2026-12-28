// @vitest-environment happy-dom
// `/abonnement/verification` (S25, APPFLOW §15.2) : chaque état du paiement, la lecture toutes les 15 s, l'adresse de retour qui ne prouve rien.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messagesFor, type Locale } from '@pubeka/i18n';
import { PaymentCheck, SLOW_AFTER_POLLS } from './payment-check';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }));

const WS = '44444444-4444-4444-8444-444444444444';
const ID = '3f9a1c2b-0000-4000-8000-000000000001';

function payment(over: Record<string, unknown> = {}) {
  return {
    id: ID,
    purpose: 'subscription',
    plan_code: 'pro',
    credits_qty: null,
    amount_xaf: 12000,
    fees_xaf: null,
    debited_xaf: null,
    status: 'pending',
    paid_at: null,
    created_at: '2027-01-20T09:00:00.000Z',
    ...over,
  };
}

const BILLING = {
  plan: 'pro',
  status: 'active',
  period_start: '2027-01-20T00:00:00.000Z',
  period_end: '2027-02-20T00:00:00.000Z',
  grace_until: null,
  can_subscribe: false,
  trial: { available: false, campaigns: 1, visuals: 3, days: 7 },
  credits: { monthly: 15, bonus: 0, purchased: 0, total: 15 },
  credits_expire_at: '2027-02-20T00:00:00.000Z',
  credit_price: { xaf: 1000, local: null },
  quotas: {},
  plans: [],
  fx_attribution: false,
};

type Step = Record<string, unknown> | 'offline' | { status: number };

/** `steps` : ce que répond `GET payments/{id}`, un élément par lecture (le dernier se répète). */
function setup(steps: Step[]) {
  const urls: string[] = [];
  let reads = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      urls.push(url);
      if (url.endsWith('/billing')) return Promise.resolve(Response.json(BILLING));
      if (url.includes('/payments/')) {
        const step = steps[Math.min(reads, steps.length - 1)];
        reads += 1;
        if (step === 'offline') return Promise.reject(new TypeError('Failed to fetch'));
        if (
          step !== undefined &&
          'status' in step &&
          typeof step.status === 'number' &&
          !('purpose' in step)
        ) {
          return Promise.resolve(
            Response.json(
              { type: 'x', title: 't', status: step.status, code: 'not_found', request_id: 'r' },
              { status: step.status },
            ),
          );
        }
        return Promise.resolve(Response.json(step));
      }
      return Promise.resolve(Response.json({ data: [] }));
    }),
  );
  return {
    reads: () => urls.filter((u) => u.includes(`/payments/${ID}`)).length,
    urls: () => urls,
  };
}

function renderCheck(
  props: { role?: 'owner' | 'editor' | 'viewer'; paymentId?: string | null } = {},
  locale: Locale = 'fr',
) {
  return render(
    <NextIntlClientProvider locale={locale} messages={messagesFor(locale)}>
      <QueryClientProvider client={new QueryClient()}>
        <PaymentCheck
          workspaceId={WS}
          role={props.role ?? 'owner'}
          paymentId={props.paymentId === undefined ? ID : props.paymentId}
        />
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
}

async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  // Les réponses simulées et les relectures qu'elles déclenchent se résolvent en quelques tours.
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      // Une vraie tâche : la lecture du corps d'une réponse simulée n'est pas gouvernée par les faux minuteurs.
      await new Promise<void>((done) => setImmediate(done));
      // 10 ms : les notifications de TanStack Query passent par un minuteur à 0 ms qui doit pouvoir s'exécuter.
      await vi.advanceTimersByTimeAsync(10);
    });
  }
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
  refresh.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('en attente', () => {
  it('« Paiement en cours de vérification » : on peut fermer la page sans risque', async () => {
    setup([payment()]);
    renderCheck();
    await settle();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'Paiement en cours de vérification',
    );
    expect(screen.getByText(/Tu peux fermer cette page sans risque/)).toBeTruthy();
    expect(screen.queryByText('Paiement confirmé')).toBeNull();
    expect(screen.getByRole('link', { name: 'Voir mon abonnement' }).getAttribute('href')).toBe(
      '/abonnement',
    );
    // La preuve de paiement est en S26 : aucun bouton qui n'agit pas.
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('lecture toutes les 15 secondes au plus, jamais plus vite, jusqu’à un état final', async () => {
    const { reads } = setup([payment(), payment(), payment({ status: 'failed' })]);
    renderCheck();
    await settle();
    expect(reads()).toBe(1);
    await settle(14_000);
    expect(reads()).toBe(1);
    await settle(1_000);
    expect(reads()).toBe(2);
    await settle(15_000);
    expect(reads()).toBe(3);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'Le paiement n’a pas abouti',
    );
    // État final : on s'arrête.
    await settle(120_000);
    expect(reads()).toBe(3);
  });

  it('l’adresse de retour ne prouve rien : « réussi » seulement si l’API dit `succeeded`', async () => {
    setup([payment({ status: 'pending' })]);
    // Même avec « ?status=success » dans l'adresse (inconnue de l'écran) : seule la réponse de l'API compte.
    renderCheck();
    await settle();
    expect(screen.queryByText('Paiement confirmé')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain(
      'en cours de vérification',
    );
  });

  it('délai long : après plusieurs lectures sans résultat, on le dit et on continue', async () => {
    const { reads } = setup([payment()]);
    renderCheck();
    await settle();
    expect(screen.queryByText(/plus de temps que prévu/)).toBeNull();
    await settle(15_000 * SLOW_AFTER_POLLS);
    expect(screen.getByText(/Ça prend plus de temps que prévu/)).toBeTruthy();
    expect(reads()).toBeGreaterThan(SLOW_AFTER_POLLS);
  });
});

describe('états finaux', () => {
  it('abonnement activé : dit ce qui est activé, la date de fin lue dans l’abonnement, les frais exacts', async () => {
    setup([
      payment({
        status: 'succeeded',
        fees_xaf: 360,
        debited_xaf: 12360,
        paid_at: '2027-01-20T09:05:00.000Z',
      }),
    ]);
    renderCheck();
    await settle();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Paiement confirmé');
    expect(screen.getByText('Ton abonnement Pro est actif jusqu’au 19 février.')).toBeTruthy();
    expect(
      screen.getByText(/Total débité : 12\s360 FCFA, dont 360 FCFA de frais de paiement SasPay\./),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Voir mon abonnement' })).toBeTruthy();
  });

  it('après succès : les données d’abonnement, de crédits et de paiements sont relues, la page du serveur aussi', async () => {
    const { reads, urls } = setup([
      payment({ status: 'succeeded', fees_xaf: 0, debited_xaf: 12000 }),
    ]);
    renderCheck();
    await settle();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(reads()).toBe(1);
    expect(urls().some((u) => u.endsWith('/billing'))).toBe(true);
  });

  it('EC-CAMP-03 : formule plus petite appliquée, dit simplement ce qui a changé sans annoncer une pause non confirmée', async () => {
    setup([
      payment({
        status: 'succeeded',
        fees_xaf: 0,
        debited_xaf: 5000,
        pages_status: 'applied',
        members_status: 'applied',
      }),
    ]);
    renderCheck();
    await settle();
    expect(
      screen.getByText(/Tes Pages gardées sont actives\. Les autres sont désactivées/),
    ).toBeTruthy();
    expect(screen.getByText(/n’ont plus accès à cet espace/)).toBeTruthy();
    expect(screen.queryByText(/sont en pause/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Choisir mes Pages' })).toBeNull();
  });

  it('EC-CAMP-09 : choix manquant, le paiement est confirmé et la page mène vers le choix des Pages', async () => {
    setup([
      payment({
        status: 'succeeded',
        fees_xaf: 0,
        debited_xaf: 5000,
        pages_status: 'choice_missing',
        members_status: 'not_needed',
      }),
    ]);
    renderCheck();
    await settle();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Paiement confirmé');
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toMatch(/ni publier, ni modifier, ni reprendre une publicité/);
    expect(screen.getByRole('link', { name: 'Choisir mes Pages' }).getAttribute('href')).toBe(
      '/reglages/pages',
    );
    expect(screen.queryByRole('link', { name: 'Choisir mon équipe' })).toBeNull();
  });

  it('EC-TEAM-07 : équipe à choisir, lien vers l’écran d’équipe', async () => {
    setup([
      payment({
        status: 'succeeded',
        fees_xaf: 0,
        debited_xaf: 5000,
        pages_status: 'not_needed',
        members_status: 'choice_missing',
      }),
    ]);
    renderCheck();
    await settle();
    expect(screen.getByRole('link', { name: 'Choisir mon équipe' }).getAttribute('href')).toBe(
      '/reglages/equipe',
    );
  });

  it('montée : « Tu es passé à Pro », la fin ne bouge pas', async () => {
    setup([payment({ status: 'succeeded', purpose: 'upgrade', fees_xaf: 0, debited_xaf: 7000 })]);
    renderCheck();
    await settle();
    expect(
      screen.getByText('Tu es passé à Pro. Ton abonnement finit toujours le 19 février.'),
    ).toBeTruthy();
  });

  it('crédits : le nombre ajouté, qui n’expirent jamais', async () => {
    setup([
      payment({
        status: 'succeeded',
        purpose: 'credits',
        plan_code: null,
        credits_qty: 10,
        fees_xaf: 0,
        debited_xaf: 10000,
      }),
    ]);
    renderCheck();
    await settle();
    expect(
      screen.getByText('10 crédits ont été ajoutés à ton solde. Ils n’expirent jamais.'),
    ).toBeTruthy();
  });

  it('échoué : rien d’activé, recommencer', async () => {
    setup([payment({ status: 'failed' })]);
    renderCheck();
    await settle();
    expect(screen.getByText('Le paiement n’a pas abouti')).toBeTruthy();
    expect(screen.getByText(/Rien n’a été activé/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Choisir à nouveau' }).getAttribute('href')).toBe(
      '/abonnement',
    );
  });

  it('expiré : ne pas payer deux fois', async () => {
    setup([payment({ status: 'expired' })]);
    renderCheck();
    await settle();
    expect(screen.getByText('Cette demande de paiement a expiré')).toBeTruthy();
    expect(screen.getByText(/ne paie pas une deuxième fois/)).toBeTruthy();
  });

  it('`manual` : l’argent est reçu, rien n’est activé, l’équipe regarde, rien d’autre', async () => {
    setup([payment({ status: 'manual' })]);
    renderCheck();
    await settle();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'Paiement reçu, vérification en cours',
    );
    expect(
      screen.getByText(
        'Nous avons bien reçu l’argent, mais rien n’est encore activé. L’équipe Pubeka regarde ton paiement.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/preuve/i)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('cas limites', () => {
  it('hors ligne dès le départ : message, [Actualiser] relit', async () => {
    const { reads } = setup(['offline']);
    renderCheck();
    await settle(10_000);
    expect(screen.getByText('Tu n’es pas connecté')).toBeTruthy();
    expect(screen.getByText('Vérifie ton téléphone, puis appuie sur Actualiser.')).toBeTruthy();
    const before = reads();
    fireEvent.click(screen.getByRole('button', { name: 'Actualiser' }));
    await settle();
    expect(reads()).toBeGreaterThan(before);
  });

  it('coupure PENDANT l’attente : l’état connu reste, un avertissement s’ajoute, puis tout revient', async () => {
    setup([payment(), 'offline', 'offline', 'offline', payment({ status: 'failed' })]);
    renderCheck();
    await settle();
    await settle(15_000);
    await settle(10_000);
    expect(screen.getByText(/La connexion est coupée/)).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'Paiement en cours de vérification',
    );
    await settle(30_000);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'Le paiement n’a pas abouti',
    );
    expect(screen.queryByText(/La connexion est coupée/)).toBeNull();
  });

  it('identifiant absent : aucun appel, un lien vers l’abonnement', async () => {
    const { reads } = setup([payment()]);
    renderCheck({ paymentId: null });
    await settle();
    expect(screen.getByText('Lien de paiement incomplet')).toBeTruthy();
    expect(reads()).toBe(0);
    expect(screen.getByRole('link', { name: 'Voir mon abonnement' })).toBeTruthy();
  });

  it('paiement d’un autre espace ou inconnu (404) : « introuvable », on ne le sonde pas en boucle', async () => {
    const { reads } = setup([{ status: 404 }]);
    renderCheck();
    await settle();
    expect(screen.getByText('Paiement introuvable')).toBeTruthy();
    await settle(60_000);
    expect(reads()).toBe(1);
  });

  it.each(['editor', 'viewer'] as const)('%s : explication, aucun appel', async (role) => {
    const { reads } = setup([payment()]);
    renderCheck({ role });
    await settle();
    expect(screen.getByText('Seul le propriétaire gère l’abonnement')).toBeTruthy();
    expect(reads()).toBe(0);
  });

  it('chargement : annoncé', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => undefined)),
    );
    renderCheck();
    await settle();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'Vérification de ton paiement…',
    );
    expect(screen.getByRole('status', { name: 'Vérification de ton paiement…' })).toBeTruthy();
  });

  it('les changements d’état sont annoncés (région `aria-live`)', async () => {
    setup([payment()]);
    const { container } = renderCheck();
    await settle();
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain(
      'en cours de vérification',
    );
  });
});

describe('anglais', () => {
  it('attente, succès, `manual`', async () => {
    setup([payment()]);
    renderCheck({}, 'en');
    await settle();
    expect(screen.getByText('Checking your payment')).toBeTruthy();
    expect(screen.getByText(/You can close this page safely/)).toBeTruthy();
    cleanup();
    setup([payment({ status: 'succeeded', fees_xaf: 0, debited_xaf: 12000 })]);
    renderCheck({}, 'en');
    await settle();
    expect(screen.getByText('Payment confirmed')).toBeTruthy();
    expect(screen.getByText('Your Pro subscription is active until February 19.')).toBeTruthy();
    cleanup();
    setup([payment({ status: 'manual' })]);
    renderCheck({}, 'en');
    await settle();
    expect(screen.getByText('Payment received, check in progress')).toBeTruthy();
  });
});
