// Parcours S24 (APPFLOW §5, §15, §19) : essai démarré pour de bon, essai déjà utilisé, membres, et chaque état de `/abonnement`.
// Pile locale, fausses implémentations : aucun paiement, aucun appel à un service réel. Aucune attente par durée.
import { expect, test, type Page } from '@playwright/test';
import {
  addLedgerRows,
  addMember,
  checkScreen,
  clearSubscription,
  markTrialUsed,
  newOwner,
  setFreshRates,
  setSubscription,
  setWorkspaceStatus,
  watchConsole,
  watchRequests,
  type Lang,
  type Theme,
} from './billing-kit';
import {
  createConfirmedUser,
  patchMe,
  serviceRest,
  openSession,
  workspaceIdOf,
  type TestUser,
} from './support';

const FCFA = String.raw`[\s\u202f\u00a0]FCFA`;

function plan(page: Page, name: string) {
  return page
    .getByRole('region', { name: /^(Les formules|Plans)$/ })
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { level: 3, name, exact: true }) });
}

test('S24 : nouveau propriétaire → [Commencer] → essai démarré une seule fois → /abonnement', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  const posts = watchRequests(page, /\/billing\/trial$/);
  const owner = await newOwner(page);
  await page.goto('/bienvenue/essai');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Ton essai gratuit commence' }),
  ).toBeVisible();
  const start = page.getByRole('button', { name: 'Commencer', exact: true });
  await expect(start).toBeEnabled();
  await checkScreen(page, 'bienvenue-essai', info, 'light');

  await start.dblclick();
  await expect(page).toHaveURL(/\/bienvenue\/meta$/);
  expect(posts.filter((r) => r.method === 'POST')).toHaveLength(1);

  const subs = (await (
    await serviceRest(`subscriptions?workspace_id=eq.${owner.workspaceId}&select=status,plan_code`)
  ).json()) as { status: string }[];
  expect(subs.map((s) => s.status)).toEqual(['trialing']);
  const credits = (await (
    await serviceRest(
      `credit_ledger?workspace_id=eq.${owner.workspaceId}&kind=eq.trial&select=amount`,
    )
  ).json()) as { amount: number }[];
  expect(credits.map((c) => c.amount)).toEqual([3]);

  for (const theme of ['light', 'dark'] as const) {
    await patchMe(page, { theme });
    await page.goto('/abonnement');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(
      page.getByRole('heading', { level: 2, name: 'Essai gratuit en cours' }),
    ).toBeVisible();
    await expect(page.getByText(/Il se termine le \d{1,2} \p{L}+\./u)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Crédits' }).locator('p').first()).toContainText(
      '3',
    );
    const ledger = page.getByRole('region', { name: 'Mouvements de crédits' });
    await expect(ledger.getByText(/Crédits de l.essai/)).toBeVisible();
    await expect(ledger.getByText('Plus 3 crédits')).toBeAttached();
    await expect(page.getByRole('button', { name: 'Commencer mon essai' })).toHaveCount(0);
    await checkScreen(page, 'abonnement-essai-fr', info, theme);
  }
  expect(errors).toEqual([]);
});

test('S24 : essai déjà utilisé → message et [Choisir une formule] mène à /abonnement', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  const posts = watchRequests(page, /\/billing\/trial$/);
  const owner = await newOwner(page);
  await markTrialUsed(owner.user);
  await page.goto('/bienvenue/essai');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Ton essai a déjà été utilisé' }),
  ).toBeVisible();
  await checkScreen(page, 'bienvenue-essai-utilise', info, 'light');
  await page.getByRole('link', { name: 'Choisir une formule' }).click();
  await expect(page).toHaveURL(/\/abonnement$/);
  await expect(
    page.getByRole('heading', { level: 2, name: 'Aucune formule pour le moment' }),
  ).toBeVisible();
  await expect(page.getByText('Ton essai a déjà été utilisé')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Commencer mon essai' })).toHaveCount(0);
  await checkScreen(page, 'abonnement-essai-utilise-fr', info, 'light');
  expect(posts).toEqual([]);
  expect(errors).toEqual([]);
});

for (const role of ['editor', 'viewer'] as const) {
  test(`S24 : ${role} passe /bienvenue/essai, /abonnement est réservé au propriétaire, aucun appel réservé`, async ({
    page,
  }, info) => {
    const errors = watchConsole(page);
    const reserved = watchRequests(page, /\/(billing|credits\/ledger)(\/|$)/);
    const ownerUser = await createConfirmedUser('Mariam');
    const workspaceId = await workspaceIdOf(ownerUser);
    const member = await createConfirmedUser('Awa');
    await addMember(workspaceId, member, role);
    await openSession(page, member);
    await patchMe(page, { theme: 'light', ui_language: 'fr' });
    await page
      .context()
      .addCookies([
        { name: 'pubeka-workspace', value: workspaceId, url: 'http://app.localhost:5173' },
      ]);

    await page.goto('/bienvenue/essai');
    await expect(
      page.getByRole('heading', { level: 1, name: 'Ton espace est prêt' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Continuer' }).click();
    await expect(page).toHaveURL(/\/bienvenue\/meta$/);

    await page.goto('/abonnement');
    await expect(
      page.getByRole('heading', { level: 2, name: 'Seul le propriétaire gère l’abonnement' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: /Payer|Commencer mon essai|Changer/ }),
    ).toHaveCount(0);
    await checkScreen(page, `abonnement-${role}-fr`, info, 'light');
    expect(reserved).toEqual([]);
    expect(errors).toEqual([]);
  });
}

interface Case {
  name: string;
  /** Prépare la base ; le titre de l'état suit dans `title`. */
  setup: (ctx: { workspaceId: string; page: Page; user: TestUser }) => Promise<void>;
  title: Record<Lang, string>;
  check?: (page: Page, lang: Lang) => Promise<void>;
}

const noPayButtons = async (page: Page) => {
  await expect(
    page.getByRole('button', {
      name: /^(Payer |Pay |Passer à |Upgrade to |Commencer mon essai$|Start my trial$)/,
    }),
  ).toHaveCount(0);
};

const CASES: Case[] = [
  {
    name: 'aucun',
    setup: async ({ workspaceId }) => clearSubscription(workspaceId),
    title: { fr: 'Aucune formule pour le moment', en: 'No plan yet' },
    check: async (page, lang) => {
      await expect(
        page.getByRole('button', {
          name: lang === 'fr' ? 'Commencer mon essai' : 'Start my trial',
        }),
      ).toBeVisible();
      await expect(
        page.getByText(lang === 'fr' ? 'Aucune carte demandée.' : 'No card needed.'),
      ).toBeVisible();
      await expect(
        page.getByText(lang === 'fr' ? 'Aucun mouvement pour le moment' : 'No movements yet'),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: lang === 'fr' ? /^Payer / : /^Pay / }),
      ).toHaveCount(3);
    },
  },
  {
    name: 'essai-utilise',
    setup: async ({ workspaceId, user }) => {
      await clearSubscription(workspaceId);
      await markTrialUsed(user);
    },
    title: { fr: 'Aucune formule pour le moment', en: 'No plan yet' },
    // S25, décision du 28/12/2026 : « Ton essai a déjà été utilisé » est affiché ; la phrase qui invite à commencer l'essai ne l'est plus.
    check: async (page, lang) => {
      await expect(
        page.getByText(
          lang === 'fr' ? 'Ton essai a déjà été utilisé' : 'Your trial has already been used',
        ),
      ).toBeVisible();
      await expect(
        page.getByText(
          lang === 'fr'
            ? 'Commence ton essai gratuit pour créer et publier ta première campagne.'
            : 'Start your free trial to create and publish your first campaign.',
        ),
      ).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: lang === 'fr' ? /^Payer / : /^Pay / }),
      ).toHaveCount(3);
    },
  },
  {
    name: 'essai-termine',
    setup: ({ workspaceId }) =>
      setSubscription(workspaceId, {
        plan: 'starter',
        status: 'trialing',
        startedDaysAgo: 8,
        endsInDays: -1,
      }),
    title: { fr: 'Ton essai est terminé', en: 'Your trial has ended' },
    check: async (page) => {
      await expect(page.getByRole('button', { name: /^Payer / })).toHaveCount(3);
      await expect(page.getByRole('button', { name: 'Commencer mon essai' })).toHaveCount(0);
    },
  },
  {
    name: 'starter',
    setup: ({ workspaceId }) =>
      setSubscription(workspaceId, {
        plan: 'starter',
        status: 'active',
        startedDaysAgo: 3,
        endsInDays: 27,
        calendarMonth: true,
      }),
    title: { fr: 'Formule active', en: 'Plan active' },
    check: async (page, lang) => {
      const fr = lang === 'fr';
      await expect(plan(page, 'Starter').getByText(fr ? 'Ta formule' : 'Your plan')).toBeVisible();
      // Valeurs calculées par le serveur ; pas de bouton [Payer] pendant la période payée, seulement [Passer à …].
      await expect(
        plan(page, 'Pro').getByText(
          fr
            ? new RegExp(
                `Passe à Pro pour 7[\\s\\u202f\\u00a0]000${FCFA} au lieu de 12[\\s\\u202f\\u00a0]000${FCFA}\\. Tu économises 5[\\s\\u202f\\u00a0]000${FCFA}\\.`,
              )
            : /^Upgrade to Pro for .*7.?000.* instead of .*12.?000.*\. You save .*5.?000/,
        ),
      ).toBeVisible();
      await expect(
        plan(page, 'Business').getByText(fr ? /Passe à Business pour/ : /Upgrade to Business for/),
      ).toBeVisible();
      await expect(
        plan(page, 'Pro').getByRole('button', { name: fr ? 'Passer à Pro' : 'Upgrade to Pro' }),
      ).toBeVisible();
      await expect(page.getByRole('button', { name: fr ? /^Payer / : /^Pay / })).toHaveCount(0);
      await expect(plan(page, 'Starter').getByRole('button')).toHaveCount(0);
      // Décision du 28/12/2026 : aucune explication sur le paiement d'avance.
      await expect(
        page.getByText(
          /Ton abonnement est payé|Tu pourras choisir|Your subscription is paid|You can choose your next plan/,
        ),
      ).toHaveCount(0);
    },
  },
  {
    name: 'pro',
    setup: ({ workspaceId }) =>
      setSubscription(workspaceId, {
        plan: 'pro',
        status: 'active',
        startedDaysAgo: 3,
        endsInDays: 27,
        calendarMonth: true,
      }),
    title: { fr: 'Formule active', en: 'Plan active' },
    check: async (page, lang) => {
      await expect(
        plan(page, 'Pro').getByText(lang === 'fr' ? 'Ta formule' : 'Your plan'),
      ).toBeVisible();
      const business = plan(page, 'Business');
      if (lang === 'fr') {
        await expect(
          business.getByText(
            new RegExp(`Passe à Business pour 13[\\s\\u202f\\u00a0]000${FCFA} au lieu de`),
          ),
        ).toBeVisible();
      } else {
        await expect(
          business.getByText(/Upgrade to Business for 13,000[\s\u202f\u00a0]FCFA instead of/),
        ).toBeVisible();
      }
      await expect(plan(page, 'Starter').getByText(/Passe à|Upgrade to/)).toHaveCount(0);
    },
  },
  {
    name: 'business',
    setup: ({ workspaceId }) =>
      setSubscription(workspaceId, {
        plan: 'business',
        status: 'active',
        startedDaysAgo: 3,
        endsInDays: 27,
        calendarMonth: true,
      }),
    title: { fr: 'Formule active', en: 'Plan active' },
    check: async (page) => {
      await expect(page.getByText(/Passe à /)).toHaveCount(0);
      await expect(plan(page, 'Business').getByText('Ta formule')).toBeVisible();
    },
  },
  {
    name: 'grace',
    setup: ({ workspaceId }) =>
      setSubscription(workspaceId, {
        plan: 'pro',
        status: 'grace',
        startedDaysAgo: 31,
        endsInDays: -1,
        graceInDays: 2,
      }),
    title: { fr: 'Ton abonnement est arrivé à échéance', en: 'Your subscription has expired' },
    check: async (page, lang) => {
      await expect(
        page.getByText(lang === 'fr' ? /Date limite : \d/ : /Deadline: \p{L}+ \d/u),
      ).toBeVisible();
      await expect(
        plan(page, 'Pro').getByRole('button', { name: lang === 'fr' ? 'Payer Pro' : 'Pay Pro' }),
      ).toBeVisible();
    },
  },
  {
    name: 'lecture-seule',
    setup: ({ workspaceId }) =>
      setSubscription(workspaceId, {
        plan: 'pro',
        status: 'active',
        startedDaysAgo: 3,
        endsInDays: 27,
        calendarMonth: true,
      }).then(() => setWorkspaceStatus(workspaceId, 'read_only')),
    title: { fr: 'Ton espace est en lecture seule', en: 'Your workspace is read-only' },
  },
  {
    name: 'verrouille',
    setup: ({ workspaceId }) =>
      setSubscription(workspaceId, {
        plan: 'pro',
        status: 'active',
        startedDaysAgo: 45,
        endsInDays: -15,
      }),
    title: { fr: 'Ton abonnement est terminé', en: 'Your subscription has ended' },
    check: async (page) => {
      await expect(
        page.getByText('Choisis une formule pour retrouver tes campagnes.'),
      ).toBeVisible();
    },
  },
  {
    name: 'suspendu',
    setup: async ({ workspaceId }) => {
      await setSubscription(workspaceId, {
        plan: 'pro',
        status: 'active',
        startedDaysAgo: 3,
        endsInDays: 27,
        calendarMonth: true,
      });
      await setWorkspaceStatus(workspaceId, 'suspended');
    },
    title: { fr: 'Ton espace est suspendu', en: 'Your workspace is suspended' },
    check: noPayButtons,
  },
];

async function runCases(
  page: Page,
  info: { project: { name: string } },
  lang: Lang,
  theme: Theme,
  names: string[],
): Promise<string[]> {
  const errors = watchConsole(page);
  for (const c of CASES.filter((x) => names.includes(x.name))) {
    await test.step(`${c.name} (${lang}, ${theme})`, async () => {
      // Un compte neuf par état : le registre de crédits ne garde que ce que cet état a produit.
      await page.context().clearCookies();
      const owner = await newOwner(page, { lang, theme });
      // La page d'arrivée du compte neuf lit encore (tableau de bord) : si l'état change pendant ce temps, le serveur refuse sa lecture
      // (403, verrouillé ou suspendu) et la console le dit. On la quitte avant de changer l'état ; le cas s'ouvre ensuite sur /abonnement.
      await page.goto('about:blank');
      await c.setup({ workspaceId: owner.workspaceId, page, user: owner.user });
      await page.goto('/abonnement');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(
        page.getByRole('heading', { level: 2, name: c.title[lang], exact: true }),
      ).toBeVisible({ timeout: 20_000 });
      await c.check?.(page, lang);
      await checkScreen(page, `abonnement-${c.name}-${lang}`, info, theme);
    });
  }
  return errors;
}

test('S24 : états de /abonnement en français (clair)', async ({ page }, info) => {
  const errors = await runCases(
    page,
    info,
    'fr',
    'light',
    CASES.map((c) => c.name),
  );
  expect(errors).toEqual([]);
});

test('S24 : états de /abonnement en français (sombre)', async ({ page }, info) => {
  const errors = await runCases(page, info, 'fr', 'dark', [
    'aucun',
    'essai-utilise',
    'starter',
    'pro',
    'grace',
    'verrouille',
    'suspendu',
  ]);
  expect(errors).toEqual([]);
});

test('S24 : états de /abonnement en anglais (clair)', async ({ page }, info) => {
  const errors = await runCases(page, info, 'en', 'light', [
    'aucun',
    'essai-utilise',
    'starter',
    'pro',
    'grace',
  ]);
  expect(errors).toEqual([]);
});

test('S24 : états de /abonnement en anglais (sombre)', async ({ page }, info) => {
  const errors = await runCases(page, info, 'en', 'dark', [
    'aucun',
    'essai-utilise',
    'starter',
    'pro',
    'grace',
  ]);
  expect(errors).toEqual([]);
});

test('S25 : boutons de paiement réels, au clavier : [Passer à Pro] ouvre le récapitulatif sans rien payer', async ({
  page,
}) => {
  const errors = watchConsole(page);
  const owner = await newOwner(page);
  await setSubscription(owner.workspaceId, {
    plan: 'starter',
    status: 'active',
    startedDaysAgo: 3,
    endsInDays: 27,
    calendarMonth: true,
  });
  await page.goto('/abonnement');
  const upgrade = plan(page, 'Pro').getByRole('button', { name: 'Passer à Pro' });
  await expect(upgrade).toBeEnabled();
  await expect(upgrade).not.toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByText('Bientôt disponible')).toHaveCount(0);

  // Atteint au clavier (Tab), ouvre la fenêtre avec Entrée ; Échap la ferme et le focus revient sur le bouton.
  let reached = false;
  for (let n = 0; n < 60 && !reached; n += 1) {
    await page.keyboard.press('Tab');
    reached = await upgrade.evaluate((el) => el === document.activeElement);
  }
  expect(reached).toBe(true);
  const posts = watchRequests(page, /\/checkout$/);
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Avant de payer' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(upgrade).toBeFocused();
  expect(posts).toEqual([]);
  expect(errors).toEqual([]);
});

test('S24 : erreur de chargement puis [Réessayer] ; mouvements au-delà de 25 avec [Voir plus]', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  const owner = await newOwner(page);
  await setSubscription(owner.workspaceId, {
    plan: 'pro',
    status: 'active',
    startedDaysAgo: 3,
    endsInDays: 27,
    calendarMonth: true,
  });
  await addLedgerRows(owner.workspaceId, 30);

  await page.route('**/api/v1/workspaces/*/billing', (route) =>
    route.fulfill({ status: 500, contentType: 'application/problem+json', body: '{}' }),
  );
  await page.goto('/abonnement');
  const alert = page.getByRole('alert').filter({ hasText: 'Ton abonnement ne s’affiche pas' });
  await expect(alert).toBeVisible({ timeout: 20_000 });
  await expect(alert).toContainText('Vérifie ton téléphone, puis appuie sur Réessayer.');
  await checkScreen(page, 'abonnement-erreur-fr', info, 'light');
  errors.length = 0; // le rejet de la route est voulu
  await page.unroute('**/api/v1/workspaces/*/billing');
  await alert.getByRole('button', { name: 'Réessayer' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Formule active' })).toBeVisible();

  const ledger = page.getByRole('region', { name: 'Mouvements de crédits' });
  await expect(ledger.getByRole('listitem')).toHaveCount(25);
  await expect(ledger).not.toContainText('RAISON-DU-SERVEUR-JAMAIS-AFFICHEE');
  await expect(ledger.getByText('Crédits de parrainage').first()).toBeVisible();
  await ledger.getByRole('button', { name: 'Voir plus' }).click();
  await expect.poll(() => ledger.getByRole('listitem').count()).toBeGreaterThan(25);
  await expect(ledger.getByRole('button', { name: 'Voir plus' })).toHaveCount(0);
  await expect(ledger).not.toContainText('RAISON-DU-SERVEUR-JAMAIS-AFFICHEE');
  await checkScreen(page, 'abonnement-mouvements-fr', info, 'light');
  expect(errors).toEqual([]);
});

test('S24 : monnaie convertie avec attribution du taux ; franc CFA ouest sans conversion', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  const owner = await newOwner(page);
  await setSubscription(owner.workspaceId, {
    plan: 'pro',
    status: 'active',
    startedDaysAgo: 3,
    endsInDays: 27,
    calendarMonth: true,
  });
  await setFreshRates('GHS', 12);
  await patchMe(page, { currency_display: 'GHS' });
  await page.goto('/abonnement');
  const pro = plan(page, 'Pro');
  await expect(pro.getByText(/^≈/)).toBeVisible();
  await expect(
    pro.getByText(new RegExp(`Facturé : 12[\\s\\u202f\\u00a0]000${FCFA}`)),
  ).toBeVisible();
  await expect(pro.getByText(/^≈.*240/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Taux fournis par Exchange Rate API' })).toHaveCount(
    1,
  );
  await checkScreen(page, 'abonnement-monnaie-convertie-fr', info, 'light');

  await patchMe(page, { currency_display: 'XOF' });
  await page.goto('/abonnement');
  await expect(
    plan(page, 'Pro').getByText(new RegExp(`^12[\\s\\u202f\\u00a0]000${FCFA}`)),
  ).toBeVisible();
  await expect(page.getByText(/≈|Facturé/)).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Taux fournis par Exchange Rate API' })).toHaveCount(
    0,
  );
  await checkScreen(page, 'abonnement-xof-fr', info, 'light');
  expect(errors).toEqual([]);
});
