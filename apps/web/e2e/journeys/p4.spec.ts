// Parcours P4 (S25, APPFLOW §15) : le client paie une formule ou des crédits avec Mobile Money, de bout en bout dans un vrai navigateur,
// et les chemins où l'on se trompe, où l'on triche, où la connexion se perd. FAUX SasPay uniquement (PUBEKA_FAKE_PROVIDERS) : aucun
// appel réel. La page SasPay n'existe pas (`pay.saspay.test`) : le navigateur y est détourné (`page.route`).
//
// Pilotage du faux (voir playwright.config.ts) : le test dit « le client a payé » en écrivant `<racine>/test-results/saspay-outcomes/
// <checkoutId>.json` ({ outcome, transactionId }), écriture ATOMIQUE (le faux relit les fichiers de TOUTES les sessions à chaque lecture :
// un fichier à moitié écrit ferait échouer les autres tests). Jamais de fichier invalide, jamais `success` sur une session fermée.
// Le webhook est posté à la vraie route, signé HMAC-SHA256 de « horodatage.corps brut » avec le secret de TEST de la configuration.
// Déjà prouvé ailleurs, non doublé ici : récapitulatif, double clic, coupure au clic, historique et états de la page de vérification
// (`payment-screens.spec.ts`) ; signature, rejeu, montant relu, tâche de rattrapage (`payments*.int.test.ts`, TR-SEC-05).
import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import {
  checkScreen,
  markTrialUsed,
  newOwner,
  setSubscription,
  watchConsole,
  type Owner,
  type Theme,
} from './billing-kit';
import { creditBalanceOf, grantCredits, serviceRest } from './support';

// Le faux SasPay vit dans la MÉMOIRE du serveur : une session créée par un serveur précédent (autre lancement des parcours, même base
// locale) lui est inconnue. Un webhook qui relit ces sessions-là recevrait « session inconnue » et répondrait 502, ce que SasPay ne
// fait jamais. On met donc à l'écart, avant les tests, les paiements encore ouverts d'un serveur précédent (base locale seulement :
// `serviceRest` refuse tout autre hôte). Sur une base neuve (la CI), il n'y en a aucun.
test.beforeAll(async () => {
  const response = await serviceRest(
    'payments?status=in.(pending,expired,failed)&provider_checkout_id=not.is.null',
    {
      method: 'PATCH',
      body: JSON.stringify({
        status: 'manual',
        review_reason: 'p4: session d’un serveur précédent',
      }),
    },
  );
  if (!response.ok)
    throw new Error(`Paiements anciens non mis à l’écart (${String(response.status)}).`);
});

const OUTCOMES = resolve(process.cwd(), '../../test-results/saspay-outcomes');
// Node ne résout pas `app.localhost` (le navigateur oui) : le webhook part vers 127.0.0.1 avec l'en-tête Host de l'application.
const WEBHOOK_URL = 'http://127.0.0.1:5173/api/v1/webhooks/saspay';
const APP_HOST = 'app.localhost:5173';
const FCFA = String.raw`[\s\u202f\u00a0]FCFA`;

interface PaymentRow {
  id: string;
  purpose: 'subscription' | 'upgrade' | 'credits';
  plan_code: string | null;
  credits_qty: number | null;
  amount_xaf: number;
  fees_xaf: number;
  debited_xaf: number | null;
  status: 'pending' | 'succeeded' | 'failed' | 'expired' | 'manual';
  provider_checkout_id: string | null;
  provider_payment_id: string | null;
}

interface SubscriptionRow {
  plan_code: string;
  status: string;
  period_start: string;
  period_end: string;
}

interface LedgerRow {
  kind: string;
  bucket: string;
  amount: number;
  payment_id: string | null;
}

async function rows<T>(path: string): Promise<T[]> {
  const response = await serviceRest(path);
  if (!response.ok) throw new Error(`Lecture ${path} : ${String(response.status)}.`);
  return (await response.json()) as T[];
}

const paymentsOf = (workspaceId: string) =>
  rows<PaymentRow>(
    `payments?workspace_id=eq.${workspaceId}&select=id,purpose,plan_code,credits_qty,amount_xaf,fees_xaf,debited_xaf,status,provider_checkout_id,provider_payment_id&order=created_at.asc`,
  );

const subscriptionsOf = (workspaceId: string) =>
  rows<SubscriptionRow>(
    `subscriptions?workspace_id=eq.${workspaceId}&select=plan_code,status,period_start,period_end&order=created_at.asc`,
  );

const ledgerOf = (workspaceId: string) =>
  rows<LedgerRow>(
    `credit_ledger?workspace_id=eq.${workspaceId}&select=kind,bucket,amount,payment_id`,
  );

async function lastPayment(workspaceId: string): Promise<PaymentRow> {
  const all = await paymentsOf(workspaceId);
  const last = all.at(-1);
  if (last === undefined) throw new Error('Aucun paiement créé.');
  return last;
}

/** Identifiant de transaction fixé, UNIQUE par appel (index unique en base : jamais deux fois le même, d'un test ou d'une exécution à l'autre). */
const newTransactionId = () => `tx_p4_${randomUUID().replaceAll('-', '')}`;

type Outcome = 'success' | 'failed' | 'pending' | 'expired';

/** Écriture atomique (fichier temporaire, puis renommage) de la consigne du faux SasPay pour UNE session. */
function setOutcome(payment: PaymentRow, outcome: Outcome, transactionId = newTransactionId()) {
  const checkoutId = payment.provider_checkout_id;
  if (checkoutId === null) throw new Error('Le paiement n’a pas de session SasPay.');
  mkdirSync(OUTCOMES, { recursive: true });
  const temporary = join(OUTCOMES, `${checkoutId}.${randomUUID()}.tmp`);
  writeFileSync(temporary, JSON.stringify({ outcome, transactionId }));
  renameSync(temporary, join(OUTCOMES, `${checkoutId}.json`));
  return transactionId;
}

function webhookSecret(): string {
  const secret = process.env.P4_WEBHOOK_SECRET;
  if (secret === undefined || secret === '') throw new Error('P4_WEBHOOK_SECRET absent (config).');
  return secret;
}

/** Un `transaction.success` comme SasPay l'envoie : ni session ni metadata ; signé comme dans la documentation SasPay. */
function webhookOf(transactionId: string, secret: string, at: Date = new Date()) {
  const body = JSON.stringify({
    event: 'transaction.success',
    data: {
      id: transactionId,
      reference: `TXN-${transactionId}`,
      type: 'PAIEMENT',
      status: 'SUCCESS',
      currency: 'XAF',
      country: 'CM',
      network: 'fake_network',
    },
  });
  const timestamp = String(Math.floor(at.getTime() / 1000));
  const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return {
    data: body,
    headers: {
      host: APP_HOST,
      'content-type': 'application/json',
      'x-webhook-signature': signature,
      'x-webhook-timestamp': timestamp,
      'x-webhook-event': 'transaction.success',
    },
  };
}

async function deliver(request: APIRequestContext, transactionId: string): Promise<number> {
  return (await request.post(WEBHOOK_URL, webhookOf(transactionId, webhookSecret()))).status();
}

/** La page SasPay n'existe pas : le navigateur y est envoyé (https, hôte SasPay) et reçoit une page vide. */
async function trapSaspayPage(page: Page): Promise<void> {
  await page.route(/^https:\/\/pay\.saspay\.test\//, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Page SasPay (faux)</h1>' }),
  );
}

/** Montant FCFA affiché avec des séparateurs de milliers quelconques (espace fine, insécable, virgule). */
function xafText(amount: number, whole = false): RegExp {
  const digits = String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, String.raw`[\s\u202f\u00a0,.]?`);
  return new RegExp(whole ? `^${digits}${FCFA}$` : `${digits}${FCFA}`);
}

/** Clic, ou (clavier) Tab jusqu'au bouton puis Entrée : AUCUN clic de souris (TR-ACC-03). */
async function activate(page: Page, target: Locator, keyboard: boolean): Promise<void> {
  if (!keyboard) {
    await target.click();
    return;
  }
  await expect(target).toBeVisible();
  for (let presses = 0; presses < 150; presses += 1) {
    if (await target.evaluate((el) => el === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(target).toBeFocused();
  await page.keyboard.press('Enter');
}

/** Lecture de l'API avec la session du navigateur (page ouverte sur la page de vérification : mêmes cookies). */
function readFromPage(page: Page, path: string): Promise<number> {
  return page.evaluate(async (url) => (await fetch(url)).status, path);
}

const dialogOf = (page: Page) => page.getByRole('dialog', { name: 'Avant de payer' });

/** [Payer X] ou [Passer à X] -> récapitulatif -> [Payer] -> page SasPay (détournée). Rend le paiement créé. */
async function startPayment(
  page: Page,
  owner: Owner,
  button: string | RegExp,
  keyboard: boolean,
  before?: () => Promise<void>,
): Promise<PaymentRow> {
  await activate(page, page.getByRole('button', { name: button }), keyboard);
  const dialog = dialogOf(page);
  await expect(dialog).toBeVisible();
  if (before !== undefined) await before();
  await activate(page, dialog.getByRole('button', { name: 'Payer', exact: true }), keyboard);
  await expect(page).toHaveURL(/^https:\/\/pay\.saspay\.test\//);
  return lastPayment(owner.workspaceId);
}

const verificationUrl = (payment: PaymentRow) => `/abonnement/verification?payment=${payment.id}`;

async function expectHeading(page: Page, title: string, timeout = 20_000): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible({ timeout });
}

async function neverConfirmed(page: Page): Promise<void> {
  await expect(page.getByText('Paiement confirmé')).toHaveCount(0);
}

/** Un abonnement neuf payé par le chemin du client : formule choisie, paiement, webhook, retour, abonnement actif. */
async function journey(
  page: Page,
  request: APIRequestContext,
  info: TestInfo,
  theme: Theme,
  keyboard: boolean,
): Promise<string[]> {
  const errors = watchConsole(page);
  await trapSaspayPage(page);
  const owner = await newOwner(page, { theme });
  await markTrialUsed(owner.user);
  const tag = keyboard ? 'clavier' : 'souris';

  await test.step('1. formule : récapitulatif, [Payer], page SasPay', async () => {
    await page.goto('/abonnement');
    await activate(page, page.getByRole('button', { name: 'Payer Starter' }), keyboard);
    const dialog = dialogOf(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('+ frais de paiement SasPay')).toBeVisible();
    await expect(dialog.getByText(xafText(5000))).toBeVisible();
    await checkScreen(page, `p4-${tag}-1-recapitulatif`, info, theme);
    await activate(page, dialog.getByRole('button', { name: 'Payer', exact: true }), keyboard);
    await expect(page).toHaveURL(/^https:\/\/pay\.saspay\.test\//);
  });
  const first = await lastPayment(owner.workspaceId);
  expect(first).toMatchObject({ purpose: 'subscription', plan_code: 'starter', amount_xaf: 5000 });
  expect(first.status).toBe('pending');

  await test.step('2. retour avant la confirmation : « en cours de vérification », rien d’activé', async () => {
    await page.goto(verificationUrl(first));
    await expectHeading(page, 'Paiement en cours de vérification');
    await neverConfirmed(page);
    await checkScreen(page, `p4-${tag}-2-verification-attente`, info, theme);
    expect(await subscriptionsOf(owner.workspaceId)).toEqual([]);
  });

  await test.step('3. le client a payé : webhook signé, puis « Paiement confirmé »', async () => {
    const transactionId = setOutcome(first, 'success');
    expect(await deliver(request, transactionId)).toBe(200);
    await expect
      .poll(async () => (await lastPayment(owner.workspaceId)).status, { timeout: 20_000 })
      .toBe('succeeded');
    await page.goto(verificationUrl(first));
    await expectHeading(page, 'Paiement confirmé');
    await expect(
      page.getByText(/Ton abonnement Starter est actif jusqu’au \d+ \p{L}+\./u),
    ).toBeVisible();
    const paid = await lastPayment(owner.workspaceId);
    expect(paid.provider_payment_id).toBe(transactionId);
    // Frais exacts du faux SasPay (2,5 % du prix) : 5 000 -> 125, total 5 125.
    expect(paid.fees_xaf).toBe(125);
    expect(paid.debited_xaf).toBe(5125);
    await expect(
      page.getByText(
        new RegExp(
          `Total débité : ${xafText(paid.debited_xaf ?? 0).source}, dont ${xafText(paid.fees_xaf).source} de frais de paiement SasPay\\.`,
        ),
      ),
    ).toBeVisible();
    await checkScreen(page, `p4-${tag}-3-confirme`, info, theme);
  });

  await test.step('4. abonnement actif, crédits reçus, historique avec les frais exacts', async () => {
    await activate(page, page.getByRole('link', { name: 'Voir mon abonnement' }), keyboard);
    await expect(page).toHaveURL(/\/abonnement$/);
    await expect(page.getByRole('heading', { level: 2, name: 'Formule active' })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByRole('button', { name: /^Payer / })).toHaveCount(0);
    const subscriptions = await subscriptionsOf(owner.workspaceId);
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]).toMatchObject({ plan_code: 'starter', status: 'active' });
    const monthly = (await ledgerOf(owner.workspaceId)).filter((l) => l.kind === 'grant_monthly');
    expect(monthly.map((l) => l.amount)).toEqual([10]);
    expect(await creditBalanceOf(owner.workspaceId)).toBe(10);
    const paid = await lastPayment(owner.workspaceId);
    const list = page.getByRole('region', { name: 'Tes paiements' });
    await expect(list.getByRole('listitem')).toHaveCount(1, { timeout: 20_000 });
    await expect(list.getByText(xafText(paid.debited_xaf ?? 0, true))).toBeVisible();
    await expect(list.getByText(xafText(paid.fees_xaf, true))).toBeVisible();
    await checkScreen(page, `p4-${tag}-4-abonnement-historique`, info, theme);
  });

  await test.step('5. achat de crédits : le solde augmente', async () => {
    await activate(page, page.getByRole('button', { name: 'Acheter des crédits' }), keyboard);
    const dialog = dialogOf(page);
    await expect(dialog).toBeVisible();
    await activate(page, dialog.getByRole('button', { name: '5', exact: true }), keyboard);
    await expect(dialog.getByText(xafText(5000))).toBeVisible();
    await activate(page, dialog.getByRole('button', { name: 'Payer', exact: true }), keyboard);
    await expect(page).toHaveURL(/^https:\/\/pay\.saspay\.test\//);
    const purchase = await lastPayment(owner.workspaceId);
    expect(purchase).toMatchObject({ purpose: 'credits', credits_qty: 5, amount_xaf: 5000 });
    expect(await deliver(request, setOutcome(purchase, 'success'))).toBe(200);
    await expect
      .poll(async () => (await lastPayment(owner.workspaceId)).status, { timeout: 20_000 })
      .toBe('succeeded');
    await page.goto(verificationUrl(purchase));
    await expectHeading(page, 'Paiement confirmé');
    await expect(page.getByText(/5 crédits ont été ajoutés à ton solde/)).toBeVisible();
    expect(await creditBalanceOf(owner.workspaceId)).toBe(15);
    await page.goto('/abonnement');
    await expect(
      page.getByRole('region', { name: 'Tes paiements' }).getByRole('listitem'),
    ).toHaveCount(2, { timeout: 20_000 });
    await checkScreen(page, `p4-${tag}-5-credits`, info, theme);
  });
  return errors;
}

test('P4 · EC-PAY-01, TR-PAY-05 : choisir une formule, payer, webhook signé avant le retour, abonnement actif, historique, puis crédits (souris, clair)', async ({
  page,
  request,
}, info) => {
  expect(await journey(page, request, info, 'light', false)).toEqual([]);
});

test('P4 · TR-ACC-03 : le même parcours ENTIÈREMENT au clavier, sans aucun clic (sombre)', async ({
  page,
  request,
}, info) => {
  expect(await journey(page, request, info, 'dark', true)).toEqual([]);
});

test('P4 · TR-PAY-05 : faux retour, paramètres forgés, webhook mal signé et webhook sans paiement réel : rien n’est activé', async ({
  page,
  request,
}, info) => {
  // Le 404 du paiement inconnu est voulu : le navigateur le note dans la console, ce n'est pas une erreur de l'application.
  const errors = watchConsole(page, [
    { text: /status of 404/, url: /\/api\/v1\/workspaces\/[^/]+\/payments\/[0-9a-f-]{36}$/ },
  ]);
  await trapSaspayPage(page);
  const owner = await newOwner(page);
  await markTrialUsed(owner.user);

  // Une adresse de retour qui ne correspond à aucun paiement de l'espace, avec des paramètres de succès forgés.
  await page.goto(`/abonnement/verification?payment=${randomUUID()}&status=success&paid=true`);
  await expectHeading(page, 'Paiement introuvable');
  await neverConfirmed(page);

  await page.goto('/abonnement');
  const payment = await startPayment(page, owner, 'Payer Starter', false);
  const forged = `${verificationUrl(payment)}&status=success&transaction_id=tx_forge&paid=true&status_code=200`;
  await page.goto(forged);
  await expectHeading(page, 'Paiement en cours de vérification');
  await neverConfirmed(page);
  await checkScreen(page, 'p4-faux-retour', info, 'light');

  // Webhook : mauvais secret, en-têtes absents, horodatage trop ancien.
  const transactionId = newTransactionId();
  const wrong = webhookOf(transactionId, 'whsec_autre_secret_factice');
  expect((await request.post(WEBHOOK_URL, wrong)).status()).toBe(401);
  const missing = webhookOf(transactionId, webhookSecret());
  expect(
    (
      await request.post(WEBHOOK_URL, {
        data: missing.data,
        headers: { host: APP_HOST, 'content-type': 'application/json' },
      })
    ).status(),
  ).toBe(401);
  const stale = webhookOf(transactionId, webhookSecret(), new Date(Date.now() - 3_600_000));
  expect((await request.post(WEBHOOK_URL, stale)).status()).toBe(401);

  // Bon secret, bon horodatage, mais SasPay n'a rien reçu : le webhook n'est qu'un signal, la relecture dit « pas payé ».
  expect(await deliver(request, transactionId)).toBe(200);
  const after = await lastPayment(owner.workspaceId);
  expect(after.status).toBe('pending');
  expect(await subscriptionsOf(owner.workspaceId)).toEqual([]);
  expect(await ledgerOf(owner.workspaceId)).toEqual([]);
  await page.goto(verificationUrl(payment));
  await expectHeading(page, 'Paiement en cours de vérification');
  await neverConfirmed(page);
  await page.goto('/abonnement');
  await expect(page.getByRole('heading', { level: 2, name: 'Formule active' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Tu as un paiement en attente' })).toBeVisible({
    timeout: 20_000,
  });
  expect(errors).toEqual([]);
});

test('P4 · EC-PAY-02 : connexion perdue après la validation, webhook jamais reçu : la page de vérification confirme seule', async ({
  page,
}, info) => {
  const errors = watchConsole(page, [
    {
      text: /net::ERR_INTERNET_DISCONNECTED/,
      url: /\/api\/v1\/workspaces\/[^/]+\/payments\/[0-9a-f-]{36}$/,
    },
  ]);
  await trapSaspayPage(page);
  const owner = await newOwner(page);
  await markTrialUsed(owner.user);
  await page.goto('/abonnement');
  const payment = await startPayment(page, owner, 'Payer Starter', false);
  await page.goto(verificationUrl(payment));
  await expectHeading(page, 'Paiement en cours de vérification');

  // Le client valide son code, puis perd la connexion : aucun webhook n'arrive (jamais envoyé, ici) et chaque lecture de la page échoue.
  const readings = /\/api\/v1\/workspaces\/[^/]+\/payments\/[0-9a-f-]{36}$/;
  await page.route(readings, (route) => route.abort('internetdisconnected'));
  await expect(
    page.getByText('La connexion est coupée. Vérifie ton téléphone : on réessaie tout seul.'),
  ).toBeVisible({ timeout: 60_000 });
  setOutcome(payment, 'success');
  await page.unroute(readings);
  // Relecture toutes les 15 s (jamais raccourcie) : on attend l'ÉTAT visible, pas une durée.
  await expectHeading(page, 'Paiement confirmé', 60_000);
  await expect(page.getByText(/Ton abonnement Starter est actif/)).toBeVisible();
  expect((await lastPayment(owner.workspaceId)).status).toBe('succeeded');
  expect(await subscriptionsOf(owner.workspaceId)).toHaveLength(1);
  await checkScreen(page, 'p4-connexion-perdue-confirme', info, 'light');
  expect(errors).toEqual([]);
});

test('P4 · EC-PAY-02 : téléphone éteint pendant le paiement, webhook reçu : au retour sur /abonnement tout est actif, sans repayer', async ({
  page,
  context,
  request,
}, info) => {
  const errors = watchConsole(page);
  await trapSaspayPage(page);
  const owner = await newOwner(page);
  await markTrialUsed(owner.user);
  await page.goto('/abonnement');
  const payment = await startPayment(page, owner, 'Payer Starter', false);
  await page.close();

  expect(await deliver(request, setOutcome(payment, 'success'))).toBe(200);

  const back = await context.newPage();
  const backErrors = watchConsole(back);
  await back.goto('/abonnement');
  await expect(back.getByRole('heading', { level: 2, name: 'Formule active' })).toBeVisible({
    timeout: 20_000,
  });
  await expect(back.getByRole('region', { name: 'Tu as un paiement en attente' })).toHaveCount(0);
  await expect(back.getByRole('button', { name: /^Payer / })).toHaveCount(0);
  expect(await creditBalanceOf(owner.workspaceId)).toBe(10);
  expect(await paymentsOf(owner.workspaceId)).toHaveLength(1);
  await checkScreen(back, 'p4-telephone-eteint-actif', info, 'light');
  expect([...errors, ...backErrors]).toEqual([]);
});

test('P4 · TR-PAY-05, TR-SEC-05 : même webhook livré plusieurs fois, et webhook plus page en même temps : un seul mois, un seul lot de crédits', async ({
  page,
  request,
}) => {
  const errors = watchConsole(page);
  await trapSaspayPage(page);
  const owner = await newOwner(page);
  await markTrialUsed(owner.user);
  await page.goto('/abonnement');
  const payment = await startPayment(page, owner, 'Payer Starter', false);
  const transactionId = setOutcome(payment, 'success');
  const api = `/api/v1/workspaces/${owner.workspaceId}/payments/${payment.id}`;

  const answers = await Promise.all([
    deliver(request, transactionId),
    deliver(request, transactionId),
    deliver(request, transactionId),
    readFromPage(page, api),
    readFromPage(page, api),
  ]);
  expect(answers).toEqual([200, 200, 200, 200, 200]);
  await expect
    .poll(async () => (await lastPayment(owner.workspaceId)).status, { timeout: 20_000 })
    .toBe('succeeded');
  // Un quatrième exemplaire, bien après : toujours rien de plus.
  expect(await deliver(request, transactionId)).toBe(200);
  await page.goto(verificationUrl(payment));
  await expectHeading(page, 'Paiement confirmé');

  const payments = await paymentsOf(owner.workspaceId);
  expect(payments.map((p) => p.status)).toEqual(['succeeded']);
  expect(await subscriptionsOf(owner.workspaceId)).toHaveLength(1);
  const ledger = await ledgerOf(owner.workspaceId);
  expect(ledger.filter((l) => l.kind === 'grant_monthly').map((l) => l.amount)).toEqual([10]);
  expect(await creditBalanceOf(owner.workspaceId)).toBe(10);
  expect(errors).toEqual([]);
});

test('P4 · TR-PAY-05 : un essai échoué ne active rien, le réessai réussi sur la même session active UNE fois', async ({
  page,
  request,
}, info) => {
  const errors = watchConsole(page);
  await trapSaspayPage(page);
  const owner = await newOwner(page);
  await markTrialUsed(owner.user);
  await page.goto('/abonnement');
  const payment = await startPayment(page, owner, 'Payer Starter', false);

  // Premier essai refusé (solde insuffisant) : la session SasPay reste ouverte, SasPay propose « Réessayer » sur sa page.
  expect(await deliver(request, setOutcome(payment, 'failed'))).toBe(200);
  await page.goto(verificationUrl(payment));
  await expectHeading(page, 'Paiement en cours de vérification');
  await neverConfirmed(page);
  expect((await lastPayment(owner.workspaceId)).status).toBe('pending');
  expect(await subscriptionsOf(owner.workspaceId)).toEqual([]);
  await checkScreen(page, 'p4-echec-attente', info, 'light');

  // Réessai réussi sur la MÊME session (autre transaction) : activé une seule fois.
  const retry = setOutcome(payment, 'success');
  expect(await deliver(request, retry)).toBe(200);
  await page.goto(verificationUrl(payment));
  await expectHeading(page, 'Paiement confirmé');
  expect(await paymentsOf(owner.workspaceId)).toHaveLength(1);
  expect((await lastPayment(owner.workspaceId)).provider_payment_id).toBe(retry);
  expect(await subscriptionsOf(owner.workspaceId)).toHaveLength(1);
  expect(await creditBalanceOf(owner.workspaceId)).toBe(10);
  expect(errors).toEqual([]);
});

test('P4 · EC-PAY-02 : session expirée, rien d’activé, puis un nouveau paiement est possible et réussit', async ({
  page,
  request,
}, info) => {
  const errors = watchConsole(page);
  await trapSaspayPage(page);
  const owner = await newOwner(page);
  await markTrialUsed(owner.user);
  await page.goto('/abonnement');
  const expired = await startPayment(page, owner, 'Payer Starter', false);

  setOutcome(expired, 'expired');
  await page.goto(verificationUrl(expired));
  await expectHeading(page, 'Cette demande de paiement a expiré', 45_000);
  await neverConfirmed(page);
  expect((await lastPayment(owner.workspaceId)).status).toBe('expired');
  expect(await subscriptionsOf(owner.workspaceId)).toEqual([]);
  await checkScreen(page, 'p4-expire', info, 'light');

  await page.getByRole('link', { name: 'Choisir à nouveau' }).click();
  await expect(page).toHaveURL(/\/abonnement$/);
  const fresh = await startPayment(page, owner, 'Payer Starter', false);
  expect(fresh.id).not.toBe(expired.id);
  expect(fresh.provider_checkout_id).not.toBe(expired.provider_checkout_id);
  expect(await deliver(request, setOutcome(fresh, 'success'))).toBe(200);
  await page.goto(verificationUrl(fresh));
  await expectHeading(page, 'Paiement confirmé');
  expect((await paymentsOf(owner.workspaceId)).map((p) => p.status)).toEqual([
    'expired',
    'succeeded',
  ]);
  expect(await subscriptionsOf(owner.workspaceId)).toHaveLength(1);
  expect(errors).toEqual([]);
});

test('P4 · TR-PAY-08, EC-PAY-06 : montée Starter vers Pro payée à quelques jours de la fin : 7 000 débités hors frais, +5 crédits, date de fin inchangée', async ({
  page,
  request,
}, info) => {
  const errors = watchConsole(page);
  await trapSaspayPage(page);
  const owner = await newOwner(page);
  await setSubscription(owner.workspaceId, {
    plan: 'starter',
    status: 'active',
    // Vingt-sept jours après le début d'un mois civil : la fin tombe dans un à quatre jours (EC-PAY-06).
    startedDaysAgo: 27,
    endsInDays: 3,
    calendarMonth: true,
  });
  await grantCredits(owner.workspaceId, 6);
  const [before] = await subscriptionsOf(owner.workspaceId);
  expect(before).toBeDefined();

  // Les crédits du mois Starter (10) sont versés à la première lecture du solde, pas à la création de l'abonnement : on lit le solde de
  // départ APRÈS ce versement, pour exiger exactement +5 (la montée règle d'abord le mois, puis ajoute la différence).
  await page.goto('/abonnement');
  await expect
    .poll(
      async () =>
        (await ledgerOf(owner.workspaceId))
          .filter((l) => l.kind === 'grant_monthly')
          .map((l) => l.amount),
      {
        timeout: 20_000,
      },
    )
    .toEqual([10]);
  const balanceBefore = await creditBalanceOf(owner.workspaceId);
  expect(balanceBefore).toBe(16);
  const payment = await startPayment(page, owner, 'Passer à Pro', false);
  expect(payment).toMatchObject({ purpose: 'upgrade', plan_code: 'pro', amount_xaf: 7000 });
  expect(await deliver(request, setOutcome(payment, 'success'))).toBe(200);
  await expect
    .poll(async () => (await lastPayment(owner.workspaceId)).status, { timeout: 20_000 })
    .toBe('succeeded');
  await page.goto(verificationUrl(payment));
  await expectHeading(page, 'Paiement confirmé');
  await expect(
    page.getByText(/Tu es passé à Pro\. Ton abonnement finit toujours le \d+ \p{L}+\./u),
  ).toBeVisible();

  const paid = await lastPayment(owner.workspaceId);
  expect(paid.amount_xaf).toBe(7000);
  // Frais exacts du faux SasPay (2,5 % du prix) : 7 000 -> 175, total 7 175.
  expect(paid.fees_xaf).toBe(175);
  expect(paid.debited_xaf).toBe(7175);
  const after = await subscriptionsOf(owner.workspaceId);
  expect(after).toHaveLength(1);
  expect(after[0]).toMatchObject({ plan_code: 'pro', status: 'active' });
  expect(after[0]?.period_end).toBe(before?.period_end);
  expect(after[0]?.period_start).toBe(before?.period_start);
  const upgradeLots = (await ledgerOf(owner.workspaceId)).filter(
    (l) => l.payment_id === payment.id,
  );
  expect(upgradeLots).toEqual([
    { kind: 'grant_monthly', bucket: 'monthly', amount: 5, payment_id: payment.id },
  ]);
  // Le client garde ce qu'il avait : jamais une remise à 15.
  expect(await creditBalanceOf(owner.workspaceId)).toBe(balanceBefore + 5);
  await checkScreen(page, 'p4-montee-confirmee', info, 'light');
  await page.goto('/abonnement');
  await expect(page.getByRole('button', { name: /^Passer à / })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('P4 · EC-PAY-03 : deux onglets, deux clés différentes, payés en même temps : une seule session, le même lien', async ({
  page,
  context,
}) => {
  const errors = watchConsole(page);
  await context.route(/^https:\/\/pay\.saspay\.test\//, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Page SasPay (faux)</h1>' }),
  );
  const owner = await newOwner(page);
  await markTrialUsed(owner.user);
  const second = await context.newPage();
  const secondErrors = watchConsole(second);
  const tabs = [page, second];
  for (const tab of tabs) {
    await tab.goto('/abonnement');
    await tab.getByRole('button', { name: 'Payer Starter' }).click();
    await expect(dialogOf(tab)).toBeVisible();
  }
  await Promise.all(
    tabs.map((tab) => dialogOf(tab).getByRole('button', { name: 'Payer', exact: true }).click()),
  );
  for (const tab of tabs) await expect(tab).toHaveURL(/^https:\/\/pay\.saspay\.test\//);
  const payments = await paymentsOf(owner.workspaceId);
  expect(payments).toHaveLength(1);
  expect(page.url()).toBe(second.url());
  expect([...errors, ...secondErrors]).toEqual([]);
});
