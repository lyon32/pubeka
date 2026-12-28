// Écrans de paiement (S25, APPFLOW §15) : récapitulatif, une seule demande au double clic, redirection vers la page SasPay, paiement en
// attente repris au retour, montée, crédits, « Paiement en cours de vérification » dans chaque état, historique, rôles. Pile locale,
// FAUX SasPay (PUBEKA_FAKE_PROVIDERS) : aucun appel réel. La page SasPay n'existe pas (`pay.saspay.test`) : le navigateur est détourné vers
// une page vide pour PROUVER la redirection. L'état des paiements « réussi, échoué, expiré, manuel » est posé en base locale : le faux SasPay
// vit dans le processus du serveur, il ne se pilote que par les tests d'intégration (parcours P4 : à compléter par `testeur-parcours`).
import { expect, test, type Page } from '@playwright/test';
import {
  addMember,
  checkScreen,
  markTrialUsed,
  newOwner,
  setSubscription,
  watchConsole,
  watchRequests,
  type Lang,
  type Theme,
} from './billing-kit';
import {
  createConfirmedUser,
  grantCredits,
  openSession,
  patchMe,
  serviceRest,
  workspaceIdOf,
} from './support';

interface Seed {
  workspaceId: string;
  purpose?: 'subscription' | 'upgrade' | 'credits';
  plan?: 'starter' | 'pro' | 'business' | null;
  credits?: number | null;
  amount: number;
  status: 'pending' | 'succeeded' | 'failed' | 'expired' | 'manual';
  fees?: number | null;
  debited?: number | null;
  minutesAgo?: number;
}

/** Une ligne de `payments` posée en base locale (jamais un vrai paiement). */
async function seedPayment(seed: Seed): Promise<string> {
  const id = crypto.randomUUID();
  const purpose = seed.purpose ?? 'subscription';
  const at = new Date(Date.now() - (seed.minutesAgo ?? 5) * 60_000).toISOString();
  const response = await serviceRest('payments', {
    method: 'POST',
    body: JSON.stringify({
      id,
      workspace_id: seed.workspaceId,
      purpose,
      plan_code: purpose === 'credits' ? null : (seed.plan ?? 'starter'),
      credits_qty: purpose === 'credits' ? (seed.credits ?? 5) : null,
      amount_xaf: seed.amount,
      fees_xaf: seed.fees ?? 0,
      debited_xaf: seed.debited ?? null,
      idempotency_key: crypto.randomUUID(),
      status: seed.status,
      paid_at: seed.status === 'succeeded' ? at : null,
      created_at: at,
    }),
  });
  if (!response.ok) throw new Error(`Paiement de test non écrit (${String(response.status)}).`);
  return id;
}

async function paymentsOf(workspaceId: string) {
  return (await (
    await serviceRest(
      `payments?workspace_id=eq.${workspaceId}&select=purpose,plan_code,credits_qty,amount_xaf,status,checkout_url&order=created_at.asc`,
    )
  ).json()) as {
    purpose: string;
    plan_code: string | null;
    credits_qty: number | null;
    amount_xaf: number;
    status: string;
    checkout_url: string | null;
  }[];
}

/** La page SasPay n'existe pas : on prouve seulement que le navigateur y est envoyé (https, hôte SasPay). */
async function trapSaspayPage(page: Page): Promise<void> {
  await page.route(/^https:\/\/pay\.saspay\.test\//, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Page SasPay (faux)</h1>' }),
  );
}

async function owner(page: Page, lang: Lang = 'fr', theme: Theme = 'light') {
  return newOwner(page, { lang, theme });
}

const FCFA = String.raw`[\s\u202f\u00a0]FCFA`;

test('S25 : choisir et payer : récapitulatif, un seul paiement au double clic, redirection vers SasPay', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  const posts = watchRequests(page, /\/checkout$/);
  await trapSaspayPage(page);
  const o = await owner(page);
  await markTrialUsed(o.user);
  await page.goto('/abonnement');
  await page.getByRole('button', { name: 'Payer Starter' }).click();
  const dialog = page.getByRole('dialog', { name: 'Avant de payer' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('+ frais de paiement SasPay')).toBeVisible();
  await expect(dialog.getByText(new RegExp(`5[\\s\\u202f\\u00a0]000${FCFA}`))).toBeVisible();
  await expect(
    dialog.getByText(
      'Aucun remboursement. Pas de prélèvement automatique : tu renouvelles chaque mois.',
    ),
  ).toBeVisible();
  await checkScreen(page, 'paiement-recapitulatif-starter-fr', info, 'light');

  await dialog.getByRole('button', { name: 'Payer', exact: true }).dblclick();
  await expect(page).toHaveURL(/^https:\/\/pay\.saspay\.test\//);
  expect(posts.filter((r) => r.method === 'POST')).toHaveLength(1);
  const rows = await paymentsOf(o.workspaceId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    purpose: 'subscription',
    plan_code: 'starter',
    amount_xaf: 5000,
    status: 'pending',
  });
  expect(rows[0]?.checkout_url).toMatch(/^https:\/\/pay\.saspay\.test\//);
  expect(errors).toEqual([]);
});

test('S25 : retour avec un paiement en attente : le bandeau le montre, [Reprendre] rend la MÊME session', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  await trapSaspayPage(page);
  const o = await owner(page);
  await markTrialUsed(o.user);
  await page.goto('/abonnement');
  await page.getByRole('button', { name: 'Payer Pro' }).click();
  await page
    .getByRole('dialog', { name: 'Avant de payer' })
    .getByRole('button', { name: 'Payer', exact: true })
    .click();
  await expect(page).toHaveURL(/^https:\/\/pay\.saspay\.test\//);
  const first = (await paymentsOf(o.workspaceId))[0]?.checkout_url;

  // Bouton retour, onglet fermé, téléphone éteint : on revient sur /abonnement.
  await page.goto('/abonnement');
  const banner = page.getByRole('region', { name: 'Tu as un paiement en attente' });
  await expect(banner).toBeVisible({ timeout: 20_000 });
  await expect(banner.getByRole('link', { name: 'Voir l’état' })).toHaveAttribute(
    'href',
    /\/abonnement\/verification\?payment=[0-9a-f-]{36}$/,
  );
  await checkScreen(page, 'paiement-en-attente-fr', info, 'light');
  await banner.getByRole('button', { name: 'Reprendre le paiement' }).click();
  await expect(page).toHaveURL(/^https:\/\/pay\.saspay\.test\//);
  const rows = await paymentsOf(o.workspaceId);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.checkout_url).toBe(first);
  expect(errors).toEqual([]);
});

for (const theme of ['light', 'dark'] as const) {
  test(`S25 : montée Starter vers Pro : offre, récapitulatif, un seul paiement de la différence (${theme})`, async ({
    page,
  }, info) => {
    const errors = watchConsole(page);
    await trapSaspayPage(page);
    const o = await owner(page, 'fr', theme);
    await setSubscription(o.workspaceId, {
      plan: 'starter',
      status: 'active',
      startedDaysAgo: 3,
      endsInDays: 27,
      calendarMonth: true,
    });
    await grantCredits(o.workspaceId, 6);
    await page.goto('/abonnement');
    await expect(page.getByRole('button', { name: /^Payer / })).toHaveCount(0);
    await expect(
      page.getByText(
        new RegExp(
          `Passe à Pro pour 7[\\s\\u202f\\u00a0]000${FCFA} au lieu de 12[\\s\\u202f\\u00a0]000${FCFA}\\. Tu économises 5[\\s\\u202f\\u00a0]000${FCFA}\\.`,
        ),
      ),
    ).toBeVisible();
    await expect(page.getByText(/Tu pourras choisir ta prochaine formule dès le/)).toBeVisible();
    await checkScreen(page, 'paiement-montee-offre-fr', info, theme);

    await page.getByRole('button', { name: 'Passer à Pro' }).click();
    const dialog = page.getByRole('dialog', { name: 'Avant de payer' });
    await expect(dialog.getByText(/^Ton abonnement Pro finira le \d+ \p{L}+\.$/u)).toBeVisible();
    await expect(
      dialog.getByText(
        /Il te reste \d+ crédits?\. Avec Pro, tu en reçois 5 de plus : tu auras \d+ crédits\. Le mois prochain, si tu renouvelles Pro, tu recevras 15 crédits\./,
      ),
    ).toBeVisible();
    await checkScreen(page, 'paiement-montee-recapitulatif-fr', info, theme);
    await dialog.getByRole('button', { name: 'Payer', exact: true }).click();
    await expect(page).toHaveURL(/^https:\/\/pay\.saspay\.test\//);
    const rows = await paymentsOf(o.workspaceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ purpose: 'upgrade', plan_code: 'pro', amount_xaf: 7000 });
    expect(errors).toEqual([]);
  });
}

test('S25 : acheter des crédits : quantité, total, la demande ne porte aucun prix', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  await trapSaspayPage(page);
  const o = await owner(page);
  await setSubscription(o.workspaceId, {
    plan: 'pro',
    status: 'active',
    startedDaysAgo: 3,
    endsInDays: 27,
    calendarMonth: true,
  });
  await page.goto('/abonnement');
  await page.getByRole('button', { name: 'Acheter des crédits' }).click();
  const dialog = page.getByRole('dialog', { name: 'Avant de payer' });
  await dialog.getByRole('button', { name: '10', exact: true }).click();
  await expect(dialog.getByText(new RegExp(`10[\\s\\u202f\\u00a0]000${FCFA}`))).toBeVisible();
  await dialog.getByLabel('Autre quantité').fill('0');
  await expect(dialog.getByText('Entre un nombre entier de 1 à 1 000.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Payer', exact: true })).toBeDisabled();
  await checkScreen(page, 'paiement-credits-quantite-invalide-fr', info, 'light');
  await dialog.getByLabel('Autre quantité').fill('12');
  const request = page.waitForRequest(
    (r) => r.url().endsWith('/checkout') && r.method() === 'POST',
  );
  await dialog.getByRole('button', { name: 'Payer', exact: true }).click();
  const sent = await request;
  expect(sent.postDataJSON()).toEqual({ purpose: 'credits', credits_qty: 12 });
  expect(sent.headers()['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  await expect(page).toHaveURL(/^https:\/\/pay\.saspay\.test\//);
  expect((await paymentsOf(o.workspaceId))[0]).toMatchObject({
    purpose: 'credits',
    credits_qty: 12,
    amount_xaf: 12000,
  });
  expect(errors).toEqual([]);
});

test('S25 : coupure réseau au clic : message clair, [Réessayer] reprend la même demande (même clé, un seul paiement)', async ({
  page,
}, info) => {
  const errors = watchConsole(page, [
    { text: /net::ERR_CONNECTION_RESET/, url: /\/api\/v1\/workspaces\/[^/]+\/checkout$/ },
  ]);
  await trapSaspayPage(page);
  const o = await owner(page);
  await markTrialUsed(o.user);
  await page.goto('/abonnement');
  const keys: string[] = [];
  let cut = true;
  await page.route(/\/api\/v1\/workspaces\/[^/]+\/checkout$/, async (route) => {
    keys.push(route.request().headers()['idempotency-key'] ?? '');
    if (cut) {
      cut = false;
      await route.abort('connectionreset');
      return;
    }
    await route.continue();
  });
  await page.getByRole('button', { name: 'Payer Starter' }).click();
  const dialog = page.getByRole('dialog', { name: 'Avant de payer' });
  await dialog.getByRole('button', { name: 'Payer', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText(
    'La connexion a été coupée. Vérifie ton téléphone, puis appuie sur Réessayer.',
  );
  await checkScreen(page, 'paiement-coupure-fr', info, 'light');
  await dialog.getByRole('button', { name: 'Réessayer' }).click();
  await expect(page).toHaveURL(/^https:\/\/pay\.saspay\.test\//);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  expect(await paymentsOf(o.workspaceId)).toHaveLength(1);
  expect(errors).toEqual([]);
});

interface Verify {
  name: string;
  seed: Omit<Seed, 'workspaceId'>;
  subscription?: boolean;
  title: Record<Lang, string>;
  text: Record<Lang, RegExp>;
}

const VERIFY: Verify[] = [
  {
    name: 'attente',
    seed: { status: 'pending', amount: 12000, plan: 'pro' },
    title: { fr: 'Paiement en cours de vérification', en: 'Checking your payment' },
    text: { fr: /fermer cette page sans risque/, en: /close this page safely/ },
  },
  {
    name: 'reussi',
    seed: { status: 'succeeded', amount: 12000, plan: 'pro', fees: 360, debited: 12360 },
    subscription: true,
    title: { fr: 'Paiement confirmé', en: 'Payment confirmed' },
    text: {
      fr: /Ton abonnement Pro est actif jusqu’au \d+ \p{L}+\./u,
      en: /Your Pro subscription is active until \p{L}+ \d+\./u,
    },
  },
  {
    name: 'echoue',
    seed: { status: 'failed', amount: 12000, plan: 'pro' },
    title: { fr: 'Le paiement n’a pas abouti', en: 'The payment did not go through' },
    text: { fr: /Rien n’a été activé/, en: /Nothing was activated/ },
  },
  {
    name: 'expire',
    seed: { status: 'expired', amount: 12000, plan: 'pro' },
    title: { fr: 'Cette demande de paiement a expiré', en: 'This payment request has expired' },
    text: { fr: /ne paie pas une deuxième fois/, en: /do not pay a second time/ },
  },
  {
    name: 'manuel',
    seed: { status: 'manual', amount: 12000, plan: 'pro' },
    title: {
      fr: 'Paiement reçu, vérification en cours',
      en: 'Payment received, check in progress',
    },
    text: {
      fr: /Nous avons bien reçu l’argent, mais rien n’est encore activé/,
      en: /We received the money, but nothing is activated yet/,
    },
  },
];

async function runVerify(
  page: Page,
  info: { project: { name: string } },
  lang: Lang,
  theme: Theme,
) {
  const errors = watchConsole(page);
  for (const v of VERIFY) {
    await test.step(`${v.name} (${lang}, ${theme})`, async () => {
      await page.context().clearCookies();
      const o = await owner(page, lang, theme);
      if (v.subscription === true) {
        await setSubscription(o.workspaceId, {
          plan: 'pro',
          status: 'active',
          startedDaysAgo: 0,
          endsInDays: 30,
          calendarMonth: true,
        });
      }
      const id = await seedPayment({ workspaceId: o.workspaceId, ...v.seed });
      await page.goto(`/abonnement/verification?payment=${id}`);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.getByRole('heading', { level: 1, name: v.title[lang] })).toBeVisible({
        timeout: 20_000,
      });
      await expect(page.getByText(v.text[lang])).toBeVisible();
      if (v.name === 'reussi') {
        await expect(page.getByText(/12[\s\u202f\u00a0,]360[\s\u202f\u00a0]FCFA/)).toBeVisible();
      }
      await checkScreen(page, `verification-${v.name}-${lang}`, info, theme);
    });
  }
  return errors;
}

test('S25 : « Paiement en cours de vérification » dans chaque état, français clair', async ({
  page,
}, info) => {
  expect(await runVerify(page, info, 'fr', 'light')).toEqual([]);
});

test('S25 : « Paiement en cours de vérification » dans chaque état, français sombre', async ({
  page,
}, info) => {
  expect(await runVerify(page, info, 'fr', 'dark')).toEqual([]);
});

test('S25 : « Paiement en cours de vérification » en anglais (clair et sombre)', async ({
  page,
}, info) => {
  expect(await runVerify(page, info, 'en', 'light')).toEqual([]);
  expect(await runVerify(page, info, 'en', 'dark')).toEqual([]);
});

test('S25 : identifiant absent, paiement inconnu ou d’un autre espace, hors ligne', async ({
  page,
}, info) => {
  const errors = watchConsole(page, [
    { text: /status of 404/, url: /\/api\/v1\/workspaces\/[^/]+\/payments\/[0-9a-f-]{36}$/ },
    {
      text: /net::ERR_INTERNET_DISCONNECTED/,
      url: /\/api\/v1\/workspaces\/[^/]+\/payments\/[0-9a-f-]{36}$/,
    },
  ]);
  const o = await owner(page);
  await page.goto('/abonnement/verification');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Lien de paiement incomplet' }),
  ).toBeVisible();
  await checkScreen(page, 'verification-identifiant-absent-fr', info, 'light');

  // Le paiement d'un AUTRE espace ressemble à un paiement inconnu : « introuvable ».
  const other = await createConfirmedUser('Koffi', { onboarded: true });
  const otherWs = (await (
    await serviceRest(`workspaces?owner_id=eq.${other.id}&select=id`)
  ).json()) as {
    id: string;
  }[];
  const foreign = await seedPayment({
    workspaceId: otherWs[0]?.id ?? '',
    status: 'pending',
    amount: 5000,
  });
  await page.goto(`/abonnement/verification?payment=${foreign}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Paiement introuvable' })).toBeVisible({
    timeout: 20_000,
  });
  await checkScreen(page, 'verification-introuvable-fr', info, 'light');

  const mine = await seedPayment({ workspaceId: o.workspaceId, status: 'pending', amount: 5000 });
  await page.route(/\/api\/v1\/workspaces\/[^/]+\/payments\/[0-9a-f-]{36}$/, (route) =>
    route.abort('internetdisconnected'),
  );
  await page.goto(`/abonnement/verification?payment=${mine}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Tu n’es pas connecté' })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole('button', { name: 'Actualiser' })).toBeVisible();
  await checkScreen(page, 'verification-hors-ligne-fr', info, 'light');
  expect(errors).toEqual([]);
});

for (const [lang, theme] of [
  ['fr', 'light'],
  ['fr', 'dark'],
  ['en', 'light'],
] as const) {
  test(`S25 : historique des paiements, frais exacts (${lang}, ${theme})`, async ({
    page,
  }, info) => {
    const errors = watchConsole(page);
    const o = await owner(page, lang, theme);
    await page.goto('/abonnement');
    await expect(
      page.getByText(lang === 'fr' ? 'Aucun paiement pour le moment' : 'No payments yet'),
    ).toBeVisible({ timeout: 20_000 });
    await checkScreen(page, `historique-vide-${lang}`, info, theme);

    await seedPayment({
      workspaceId: o.workspaceId,
      status: 'succeeded',
      amount: 5000,
      fees: 150,
      debited: 5150,
      minutesAgo: 60 * 24 * 40,
    });
    await seedPayment({
      workspaceId: o.workspaceId,
      purpose: 'upgrade',
      plan: 'pro',
      status: 'failed',
      amount: 7000,
      minutesAgo: 60 * 24 * 10,
    });
    await seedPayment({
      workspaceId: o.workspaceId,
      purpose: 'credits',
      plan: null,
      credits: 3,
      status: 'manual',
      amount: 3000,
      minutesAgo: 60 * 24,
    });
    await page.goto('/abonnement');
    const list = page.getByRole('region', {
      name: lang === 'fr' ? 'Tes paiements' : 'Your payments',
    });
    await expect(list.getByRole('listitem')).toHaveCount(3, { timeout: 20_000 });
    await expect(list.getByText(/5[\s\u202f\u00a0,]150[\s\u202f\u00a0]FCFA/)).toBeVisible();
    await expect(list.getByText(/^150[\s\u202f\u00a0]FCFA$/)).toBeVisible();
    await checkScreen(page, `historique-${lang}`, info, theme);
    expect(errors).toEqual([]);
  });
}

for (const role of ['editor', 'viewer'] as const) {
  test(`S25 : ${role} : explication, aucun bouton de paiement, aucun appel de paiement`, async ({
    page,
  }, info) => {
    const errors = watchConsole(page);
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
    await page.getByRole('button', { name: 'Continuer' }).click();
    await expect(page).toHaveURL(/\/bienvenue\/meta$/);
    const calls = watchRequests(page, /\/(checkout|payments)/);
    await page.goto('/abonnement');
    await expect(page.getByText('Seul le propriétaire gère l’abonnement')).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByRole('button', { name: /^(Payer|Acheter) / })).toHaveCount(0);
    const id = crypto.randomUUID();
    await page.goto(`/abonnement/verification?payment=${id}`);
    await expect(page.getByText('Seul le propriétaire gère l’abonnement')).toBeVisible();
    expect(calls).toEqual([]);
    await checkScreen(page, `paiement-${role}-fr`, info, 'light');
    expect(errors).toEqual([]);
  });
}

// Récapitulatif « Avant de payer » et reprise d'un paiement en attente : chaque langue et chaque thème (captures 390 et 1280 px).
for (const lang of ['fr', 'en'] as const) {
  for (const theme of ['light', 'dark'] as const) {
    test(`S25 : récapitulatif de paiement (formule, crédits, montée) et reprise du paiement en attente (${lang}, ${theme})`, async ({
      page,
    }, info) => {
      const errors = watchConsole(page);
      await trapSaspayPage(page);
      const dialogName = /^(Avant de payer|Before you pay)$/;
      const fresh = async () => {
        await page.context().clearCookies();
        return owner(page, lang, theme);
      };
      const cheapPlan = {
        plan: 'starter',
        status: 'active',
        startedDaysAgo: 3,
        endsInDays: 27,
        calendarMonth: true,
      } as const;

      await test.step('formule', async () => {
        const o = await fresh();
        await markTrialUsed(o.user);
        await page.goto('/abonnement');
        await page.getByRole('button', { name: /^(Payer|Pay) Starter$/ }).click();
        await expect(page.getByRole('dialog', { name: dialogName })).toBeVisible();
        await checkScreen(page, `recap-formule-${lang}`, info, theme);
      });

      await test.step('crédits', async () => {
        const o = await fresh();
        await setSubscription(o.workspaceId, { ...cheapPlan, plan: 'pro' });
        await page.goto('/abonnement');
        await page.getByRole('button', { name: /^(Acheter des crédits|Buy credits)$/ }).click();
        const dialog = page.getByRole('dialog', { name: dialogName });
        await dialog.getByRole('button', { name: '5', exact: true }).click();
        await expect(dialog.getByRole('button', { name: /^(Payer|Pay)$/ })).toBeEnabled();
        await checkScreen(page, `recap-credits-${lang}`, info, theme);
      });

      await test.step('montée', async () => {
        const o = await fresh();
        await setSubscription(o.workspaceId, cheapPlan);
        await grantCredits(o.workspaceId, 6);
        await page.goto('/abonnement');
        await page.getByRole('button', { name: /^(Passer à|Upgrade to) Pro$/ }).click();
        await expect(page.getByRole('dialog', { name: dialogName })).toBeVisible();
        await checkScreen(page, `recap-montee-${lang}`, info, theme);
      });

      await test.step('paiement en attente repris', async () => {
        const o = await fresh();
        await markTrialUsed(o.user);
        await page.goto('/abonnement');
        await page.getByRole('button', { name: /^(Payer|Pay) Pro$/ }).click();
        await page
          .getByRole('dialog', { name: dialogName })
          .getByRole('button', { name: /^(Payer|Pay)$/ })
          .click();
        await expect(page).toHaveURL(/^https:\/\/pay\.saspay\.test\//);
        expect(await paymentsOf(o.workspaceId)).toHaveLength(1);
        await page.goto('/abonnement');
        const banner = page.getByRole('region', {
          name: /^(Tu as un paiement en attente|You have a payment waiting)$/,
        });
        await expect(banner).toBeVisible({ timeout: 20_000 });
        await checkScreen(page, `recap-attente-${lang}`, info, theme);
      });
      expect(errors).toEqual([]);
    });
  }
}
