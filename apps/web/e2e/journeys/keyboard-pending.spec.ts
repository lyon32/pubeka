// TR-ACC-01 : le focus clavier ne tombe pas sur BODY quand le bouton ou le choix qui l'a se désactive pendant une action en attente.
// La réponse du serveur est RETENUE (jamais d'attente par durée) : on lit le focus et l'on prouve qu'aucun double envoi ne part,
// puis on coupe la requête. Pile locale, aucun paiement réel.
import { expect, test, type Page, type Route } from '@playwright/test';
import { markTrialUsed, newOwner, watchRequests } from './billing-kit';
import { connectFakeMeta } from './support';

/** Retient chaque requête qui correspond ; `release()` la coupe. */
async function hold(page: Page, pattern: RegExp) {
  const held: Route[] = [];
  await page.route(pattern, (route) => {
    if (route.request().method() === 'GET') return route.fallback();
    held.push(route);
    return undefined;
  });
  return {
    count: () => held.length,
    release: async () => {
      for (const route of held) await route.abort();
    },
  };
}

const activeIsBody = (page: Page) => page.evaluate(() => document.activeElement === document.body);

test('TR-ACC-01 : « Avant de payer » : [Payer] garde le focus pendant l’envoi et une seule demande part (clic, Entrée, Espace)', async ({
  page,
}) => {
  const owner = await newOwner(page);
  await markTrialUsed(owner.user);
  const requests = watchRequests(page, /\/checkout$/);
  const gate = await hold(page, /\/checkout$/);
  await page.goto('/abonnement');
  await page.getByRole('button', { name: 'Payer Starter' }).click();
  const dialog = page.getByRole('dialog', { name: 'Avant de payer' });
  await expect(dialog).toBeVisible();
  const pay = dialog.getByRole('button', { name: 'Payer', exact: true });
  await pay.focus();
  await page.keyboard.press('Enter');

  const waiting = dialog.getByRole('button', { name: /Ouverture/ });
  await expect(waiting).toBeFocused();
  expect(await activeIsBody(page)).toBe(false);
  await expect(waiting).toHaveAttribute('aria-disabled', 'true');
  await expect(waiting).not.toHaveAttribute('disabled');

  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');
  await expect(waiting).toBeFocused();
  expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1);

  // Au pointeur : le bouton ne prend pas le clic (`pointer-events: none`, comme `disabled`), `force` pour que Playwright essaie quand même.
  // Le clic tombe à côté : le focus quitte le bouton, qui redevient `disabled` natif (plus dans l'ordre de tabulation).
  await waiting.dblclick({ force: true });
  await expect(waiting).toHaveAttribute('disabled', '');
  await expect(waiting).not.toHaveAttribute('aria-disabled');
  expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  expect(gate.count()).toBe(1);
  await gate.release();
});

test('TR-ACC-01 : changer de langue : le choix garde le focus pendant l’enregistrement, sans second envoi', async ({
  page,
}) => {
  await newOwner(page);
  await page.goto('/');
  await page
    .getByRole('button', { name: 'Ouvrir le menu du compte' })
    .filter({ visible: true })
    .first()
    .click();
  const english = page.getByRole('radio', { name: 'English' });
  await english.focus();
  const gate = await hold(page, /\/api\/v1\/me$/);
  await page.keyboard.press('Enter');
  // L'enregistrement est affiché en attente (désactivé, d'une façon ou d'une autre) AVANT de lire le focus.
  await expect
    .poll(() => english.evaluate((el) => el.hasAttribute('disabled') || el.ariaDisabled === 'true'))
    .toBe(true);
  await expect(english).toBeFocused();
  expect(await activeIsBody(page)).toBe(false);
  await expect(english).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  expect(gate.count()).toBe(1);
  await gate.release();
});

test('TR-ACC-01 : kit de marque : Entrée dans un champ garde le focus dans ce champ, lecture seule pendant l’envoi, un seul PUT', async ({
  page,
}) => {
  const owner = await newOwner(page);
  await connectFakeMeta(page, owner.user);
  await page.goto('/reglages/kit-de-marque');
  const field = page.getByRole('textbox', { name: 'Principale' });
  await field.fill('#112233');
  const gate = await hold(page, /\/brand-kit$/);
  await field.focus();
  await page.keyboard.press('Enter');
  await expect(field).toHaveAttribute('readonly', '');
  await expect(field).toBeFocused();
  expect(await activeIsBody(page)).toBe(false);
  await page.keyboard.press('Enter');
  await page.keyboard.type('zz');
  await page.keyboard.press('Enter');
  await expect(field).toHaveValue('#112233');
  await expect(field).toBeFocused();
  expect(gate.count()).toBe(1);
  await gate.release();
});

test('TR-ACC-01 : Entrée gardée sur « Payer » : après un échec, la répétition ne lance pas « Réessayer »', async ({
  page,
}) => {
  const owner = await newOwner(page);
  await markTrialUsed(owner.user);
  const requests = watchRequests(page, /\/checkout$/);
  const gate = await hold(page, /\/checkout$/);
  await page.goto('/abonnement');
  await page.getByRole('button', { name: 'Payer Starter' }).click();
  const dialog = page.getByRole('dialog', { name: 'Avant de payer' });
  await dialog.getByRole('button', { name: 'Payer', exact: true }).focus();
  // La touche reste enfoncée : une première pression, puis des répétitions (`repeat`).
  for (let i = 0; i < 5; i += 1) await page.keyboard.down('Enter');
  await expect(dialog.getByRole('button', { name: /Ouverture/ })).toBeVisible();
  await gate.release();
  // Le même bouton devient « Réessayer » alors que la touche est toujours tenue.
  await expect(dialog.getByRole('button', { name: /Réessayer/ })).toBeVisible({ timeout: 10_000 });
  for (let i = 0; i < 6; i += 1) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await page.waitForLoadState('networkidle');
  expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1);
});
