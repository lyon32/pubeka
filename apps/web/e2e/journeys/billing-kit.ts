// Aides des parcours de l'abonnement (S24) : données préparées dans la base LOCALE par l'API REST du service (jamais un vrai service),
// console surveillée, capture et contrôles communs. Les dates sont relatives à maintenant.
import { addCalendarMonth } from './calendar-month';
import { watchRouterFetchNoise } from './router-fetch-noise';
import { expect, type Page } from '@playwright/test';
import {
  axeAnalyze,
  createConfirmedUser,
  overflowsHorizontally,
  patchMe,
  serviceRest,
  openSession,
  waitForAnimations,
  workspaceIdOf,
  type TestUser,
} from './support';

export const DAY = 86_400_000;

export type Lang = 'fr' | 'en';
export type Theme = 'light' | 'dark';

export interface Owner {
  user: TestUser;
  workspaceId: string;
}

/** Propriétaire connecté, onboardé (pays, ville), sans aucun abonnement : l'espace neuf de S24. */
export async function newOwner(
  page: Page,
  options: { theme?: Theme; lang?: Lang; onboarded?: boolean } = {},
): Promise<Owner> {
  const user = await createConfirmedUser('Awa', { onboarded: options.onboarded ?? true });
  await openSession(page, user);
  await patchMe(page, { theme: options.theme ?? 'light', ui_language: options.lang ?? 'fr' });
  return { user, workspaceId: await workspaceIdOf(user) };
}

function mustWrite(response: Response, what: string): void {
  if (!response.ok) throw new Error(`${what} non écrit (${String(response.status)}).`);
}

export async function clearSubscription(workspaceId: string): Promise<void> {
  mustWrite(
    await serviceRest(`subscriptions?workspace_id=eq.${workspaceId}`, { method: 'DELETE' }),
    'Abonnement supprimé',
  );
}

export interface SubscriptionSpec {
  plan: 'starter' | 'pro' | 'business';
  status: 'trialing' | 'active' | 'grace' | 'read_only' | 'canceled';
  /** Jours depuis le début (positif = dans le passé). */
  startedDaysAgo: number;
  /** Jours avant la fin (négatif = déjà échue). */
  endsInDays: number;
  /** Période d'un vrai mois civil (début + 1 mois, UTC) : comme en production, la fin de l'abonnement et celle du mois de crédits coïncident. */
  calendarMonth?: boolean;
  /** Jours avant la fin de grâce (grâce posée explicitement). */
  graceInDays?: number;
}

/** Remplace l'abonnement de l'espace. */
export async function setSubscription(workspaceId: string, spec: SubscriptionSpec): Promise<void> {
  await clearSubscription(workspaceId);
  const start = new Date(Date.now() - spec.startedDaysAgo * DAY);
  const end =
    spec.calendarMonth === true
      ? addCalendarMonth(start)
      : new Date(Date.now() + spec.endsInDays * DAY);
  mustWrite(
    await serviceRest('subscriptions', {
      method: 'POST',
      body: JSON.stringify({
        workspace_id: workspaceId,
        plan_code: spec.plan,
        status: spec.status,
        period_start: start.toISOString(),
        period_end: end.toISOString(),
        grace_until:
          spec.graceInDays === undefined
            ? null
            : new Date(Date.now() + spec.graceInDays * DAY).toISOString(),
      }),
    }),
    'Abonnement',
  );
}

export async function setWorkspaceStatus(
  workspaceId: string,
  status: 'active' | 'read_only' | 'suspended',
): Promise<void> {
  mustWrite(
    await serviceRest(`workspaces?id=eq.${workspaceId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),
    'Statut de l’espace',
  );
}

export async function markTrialUsed(user: TestUser): Promise<void> {
  mustWrite(
    await serviceRest(`profiles?id=eq.${user.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ trial_used: true }),
    }),
    'Essai marqué utilisé',
  );
}

/** Mouvements de crédits : 30 lignes variées dont un `reason` qui ne doit JAMAIS s'afficher. */
export async function addLedgerRows(workspaceId: string, count: number): Promise<void> {
  const rows = Array.from({ length: count }, (_, n) => ({
    workspace_id: workspaceId,
    bucket: n % 3 === 0 ? 'bonus' : 'purchased',
    kind: n % 3 === 0 ? 'referral' : 'purchase',
    amount: n + 1,
    reason: 'RAISON-DU-SERVEUR-JAMAIS-AFFICHEE',
    created_at: new Date(Date.now() - (n + 1) * 3_600_000).toISOString(),
  }));
  mustWrite(
    await serviceRest('credit_ledger', { method: 'POST', body: JSON.stringify(rows) }),
    'Mouvements de crédits',
  );
}

/** Taux de TEST récents (dollar vers XAF et vers la monnaie), plus récents que tout autre : les prix convertis sont alors prévisibles. */
export async function setFreshRates(quote: string, rate: number): Promise<void> {
  const fetchedAt = new Date().toISOString();
  mustWrite(
    await serviceRest('exchange_rates', {
      method: 'POST',
      body: JSON.stringify([
        { base: 'USD', quote: 'XAF', rate: 600, source: 'exchangerate-api', fetched_at: fetchedAt },
        { base: 'USD', quote, rate, source: 'exchangerate-api', fetched_at: fetchedAt },
      ]),
    }),
    'Taux de test',
  );
}

export async function addMember(
  workspaceId: string,
  user: TestUser,
  role: 'editor' | 'viewer',
): Promise<void> {
  mustWrite(
    await serviceRest('workspace_members', {
      method: 'POST',
      body: JSON.stringify({ workspace_id: workspaceId, profile_id: user.id, role }),
    }),
    'Membre',
  );
}

/** Une erreur de console voulue par le test : son texte ET l'adresse de la requête (le plus étroit possible). */
export interface ExpectedConsoleError {
  text: RegExp;
  url: RegExp;
}

/**
 * Erreurs de console et exceptions de page : à vérifier vides à la fin du parcours. Le tableau rendu reste VIVANT (jamais copié).
 * `expected` : seules les erreurs que le test provoque lui-même (404 d'un paiement inconnu, coupure réseau simulée) ; tout le reste compte.
 */
export function watchConsole(page: Page, expected: ExpectedConsoleError[] = []): string[] {
  const errors: string[] = [];
  const noise = watchRouterFetchNoise(page);
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const url = message.location().url;
    if (expected.some((e) => e.text.test(message.text()) && e.url.test(url))) return;
    if (noise.consoleError(message)) return;
    errors.push(message.text());
  });
  page.on('pageerror', (error) => {
    if (noise.pageError(error)) return;
    errors.push(error.message);
  });
  return errors;
}

/** Appels de l'application vers les routes de facturation (pour prouver qu'un membre n'en fait aucun, ou qu'un clic n'en fait qu'un). */
export function watchRequests(page: Page, pattern: RegExp): { method: string; url: string }[] {
  const seen: { method: string; url: string }[] = [];
  page.on('request', (request) => {
    if (pattern.test(new URL(request.url()).pathname))
      seen.push({ method: request.method(), url: request.url() });
  });
  return seen;
}

/**
 * Contrôles d'un écran stable : sans défilement horizontal (mesuré), axe sans violation, capture pleine page.
 * `name` : `abonnement-pro-fr` ; le projet (largeur) et le thème s'ajoutent au nom du fichier.
 */
export async function checkScreen(
  page: Page,
  name: string,
  info: { project: { name: string } },
  theme: Theme,
): Promise<void> {
  // Les mouvements de crédits : attendre la liste ou « aucun mouvement » (jamais « Chargement… »), sans délai fixe.
  if (
    (await page
      .getByRole('heading', { name: /^(Mouvements de crédits|Credit movements)$/ })
      .count()) > 0
  ) {
    await expect(page.getByText(/^(Chargement…|Loading…)$/)).toHaveCount(0);
  }
  await waitForAnimations(page);
  expect(await overflowsHorizontally(page), `défilement horizontal : ${name}`).toBe(false);
  await page.screenshot({
    path: `../../test-results/captures/${name}-${info.project.name}-${theme}.png`,
    fullPage: true,
  });
  const results = await axeAnalyze(page);
  expect(
    results.violations.map((v) => `${v.id} : ${v.nodes[0]?.target.join(' ') ?? ''}`),
    `axe : ${name}`,
  ).toEqual([]);
}
