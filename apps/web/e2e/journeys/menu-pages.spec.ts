// Parcours S25 « menu Page » (APPFLOW §2.1, décisions du 29/12/2026) : aucune Page, une Page, plusieurs ; Pages grisées avec leur raison ;
// changer de Page change l'accueil ET la liste sans rien mettre en pause ; la Page choisie est retenue sur l'appareil ; une Page perdue
// reste visible, non choisissable, jusque dans « Choisis ce que tu gardes ». FAUSSE Meta, pile locale : aucune publicité réelle.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { markTrialUsed, newOwner, setSubscription, watchConsole } from './billing-kit';
import { pagesOf, seedLiveCampaign, seedPage, setAsideOldPayments, shoot } from './choice-kit';
import { overflowsHorizontally, serviceRest, waitForAnimations } from './support';

test.beforeAll(setAsideOldPayments);

const menu = (page: Page) =>
  page
    .getByRole('button', { name: /^Page affichée/ })
    .filter({ visible: true })
    .first();

/** La liste ouverte, claire puis sombre : capture, pas de défilement horizontal, axe sans violation sur la liste. */
async function shootMenu(page: Page, name: string, info: { project: { name: string } }) {
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((value) => {
      for (const element of document.querySelectorAll('[data-theme]'))
        element.setAttribute('data-theme', value);
    }, theme);
    await waitForAnimations(page);
    expect(await overflowsHorizontally(page), `défilement horizontal : ${name}`).toBe(false);
    await page.screenshot({
      path: `../../test-results/captures/${name}-${info.project.name}-${theme}.png`,
    });
    const results = await new AxeBuilder({ page }).include('[role="menu"]').analyze();
    expect(
      results.violations.map((v) => `${v.id} : ${v.nodes[0]?.target.join(' ') ?? ''}`),
      `axe : ${name} (${theme})`,
    ).toEqual([]);
  }
  await page.evaluate(() => {
    for (const element of document.querySelectorAll('[data-theme]'))
      element.setAttribute('data-theme', 'light');
  });
}

async function patchPage(id: string, body: Record<string, unknown>): Promise<void> {
  const response = await serviceRest(`pages?id=eq.${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Page ${id} non modifiée (${String(response.status)}).`);
}

test('APPFLOW §2.1 : aucune Page, une Page, puis plusieurs avec Pages grisées ; changer de Page change l’accueil et la liste', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  const { workspaceId } = await newOwner(page);
  await setSubscription(workspaceId, {
    plan: 'pro',
    status: 'active',
    startedDaysAgo: 2,
    endsInDays: 28,
  });

  await test.step('1. aucune Page : « Connecter une Page »', async () => {
    await page.goto('/');
    await expect(
      page.getByRole('link', { name: 'Connecter une Page' }).filter({ visible: true }).first(),
    ).toBeVisible({ timeout: 20_000 });
    await shoot(page, 'menu-0-aucune', info);
  });

  await seedPage(workspaceId, 'Boutique Awa', true);
  await test.step('2. une seule Page : son nom, un clic ouvre ses réglages', async () => {
    await page.goto('/');
    const only = page
      .getByRole('link', { name: /Boutique Awa/ })
      .filter({ visible: true })
      .first();
    await expect(only).toBeVisible({ timeout: 20_000 });
    await expect(only).toHaveAttribute('href', '/reglages/pages');
    await shoot(page, 'menu-1-une', info);
  });

  const salon = await seedPage(workspaceId, 'Salon Awa', true);
  const lost = await seedPage(
    workspaceId,
    'Ancienne boutique de la famille Ndiaye à Douala Akwa',
    false,
  );
  await patchPage(lost.id, { lost_at: new Date().toISOString() });
  const atelier = await seedPage(workspaceId, 'Atelier Awa', true);
  await seedPage(workspaceId, 'Comptoir Awa', false); // limite de la formule atteinte : hors formule
  await seedLiveCampaign(workspaceId, atelier.id, 'Pub Atelier Awa');

  await test.step('3. plusieurs Pages : la première active est affichée, l’accueil montre ses campagnes', async () => {
    await page.goto('/');
    await expect(menu(page)).toContainText('Atelier Awa', { timeout: 20_000 });
    await expect(page.getByText('Pub Atelier Awa').first()).toBeVisible();
    await shoot(page, 'menu-2-accueil-atelier', info);
  });

  await test.step('4. la liste ouverte : Pages grisées avec leur raison, « Gérer mes Pages » en bas', async () => {
    await menu(page).click();
    const list = page.getByRole('menu');
    await expect(list).toBeVisible();
    await expect(
      list.getByRole('menuitemradio', { name: /Page perdue chez Meta/ }),
    ).toHaveAttribute('aria-disabled', 'true');
    await expect(
      list.getByRole('menuitemradio', { name: 'Comptoir Awa, Hors de ta formule' }),
    ).toBeVisible();
    await expect(list.getByRole('menuitem', { name: 'Gérer mes Pages' })).toBeVisible();
    await shootMenu(page, 'menu-3-ouvert', info);
    // Une Page grisée ne se choisit pas.
    // Playwright traite aria-disabled comme désactivé : le clic est forcé, comme le ferait un doigt.
    await list.getByRole('menuitemradio', { name: /Page perdue chez Meta/ }).click({ force: true });
    await expect(list).toBeVisible();
    await expect(list.getByRole('menuitemradio', { name: 'Atelier Awa' })).toBeChecked();
  });

  await test.step('5. choisir « Salon Awa » : accueil vide pour cette Page, rien n’est mis en pause, le choix est retenu', async () => {
    await page.getByRole('menuitemradio', { name: 'Salon Awa' }).click();
    await expect(menu(page)).toContainText('Salon Awa');
    await expect(page.getByText('Aucune campagne pour « Salon Awa »')).toBeVisible();
    await expect(page.getByText('Pub Atelier Awa')).toHaveCount(0);
    await shoot(page, 'menu-4-accueil-salon', info);
    const campaigns = (await (
      await serviceRest(`campaigns?workspace_id=eq.${workspaceId}&select=status`)
    ).json()) as { status: string }[];
    expect(campaigns.map((c) => c.status)).toEqual(['active']);
    expect(
      (await pagesOf(workspaceId))
        .filter((p) => p.active)
        .map((p) => p.name)
        .sort(),
    ).toEqual(['Atelier Awa', 'Boutique Awa', 'Salon Awa']);
    await page.goto('/campagnes');
    await expect(page.getByText('Aucune campagne pour « Salon Awa »')).toBeVisible({
      timeout: 20_000,
    });
    await shoot(page, 'menu-5-liste-salon', info);
    await page.reload();
    await expect(menu(page)).toContainText('Salon Awa', { timeout: 20_000 });
  });

  await test.step('6. « Salon Awa » désactivée : « Pas activée », la Page active la remplace sans message, le chemin vers les réglages est clair', async () => {
    await patchPage(salon.id, { active: false });
    await page.goto('/');
    await expect(menu(page)).toContainText('Atelier Awa', { timeout: 20_000 });
    // Le conteneur d'annonces de Next est un « alert » vide : seul un message écrit compte.
    await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toHaveCount(0);
    await menu(page).click();
    await expect(
      page.getByRole('menuitemradio', { name: 'Salon Awa, Pas activée' }),
    ).toHaveAttribute('aria-disabled', 'true');
    // Une place est libre : « Comptoir Awa » n'est plus « Hors de ta formule » mais « Pas activée ».
    await expect(
      page.getByRole('menuitemradio', { name: 'Comptoir Awa, Pas activée' }),
    ).toBeVisible();
    await shootMenu(page, 'menu-6-pas-activee', info);
    await page.getByRole('menuitem', { name: 'Gérer mes Pages' }).click();
    await expect(page).toHaveURL(/\/reglages\/pages$/);
    await expect(page.getByRole('button', { name: 'Changer de Page active' })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByText('Page perdue chez Meta').first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Reconnecter Meta' })).toBeVisible();
    await shoot(page, 'menu-7-reglages', info);
  });

  expect(errors).toEqual([]);
});

test('APPFLOW §2.1 : avant de payer une formule plus petite, une Page perdue chez Meta est grisée, non cochable, et ne compte pas', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  const owner = await newOwner(page);
  await markTrialUsed(owner.user);
  const { workspaceId } = owner;
  // On quitte l'accueil AVANT de verrouiller : ses lectures seraient refusées (403) et salirent la console.
  await page.goto('about:blank');
  await setSubscription(workspaceId, {
    plan: 'pro',
    status: 'active',
    startedDaysAgo: 35,
    endsInDays: -5,
  });
  await seedPage(workspaceId, 'Boutique Awa', true);
  await seedPage(workspaceId, 'Salon Awa', true);
  const gone = await seedPage(workspaceId, 'Ancienne boutique', true);
  await patchPage(gone.id, { lost_at: new Date().toISOString() });

  await page.goto('/abonnement');
  await expect(page.getByText('Ton abonnement est terminé')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Payer Starter' }).click();
  const dialog = page.getByRole('dialog', { name: 'Avant de payer' });
  await expect(dialog.getByRole('heading', { name: 'Choisis ce que tu gardes' })).toBeVisible();
  const lost = dialog.getByRole('radio', { name: /Ancienne boutique/ });
  await expect(lost).toBeDisabled();
  await expect(dialog.getByText('Page perdue chez Meta')).toBeVisible();
  await expect(dialog.getByText('0 sur 1 choisie')).toBeVisible();
  await expect(dialog.getByRole('radio', { name: 'Salon Awa' })).toBeEnabled();
  await shoot(page, 'menu-8-avant-paiement', info, { dialog: true });
  expect(errors).toEqual([]);
});

test('APPFLOW §2.1 : aucune Page active parmi plusieurs : le texte du menu est lisible en entier', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  const { workspaceId } = await newOwner(page);
  await setSubscription(workspaceId, {
    plan: 'pro',
    status: 'active',
    startedDaysAgo: 2,
    endsInDays: 28,
  });
  await seedPage(workspaceId, 'Boutique Awa', false);
  await seedPage(workspaceId, 'Salon Awa', false);
  await page.goto('/');
  const trigger = menu(page);
  await expect(trigger).toContainText('Aucune Page active', { timeout: 20_000 });
  // Rien n'est coupé : le texte tient dans sa boîte (aucune ellipse).
  const label = trigger.getByText('Aucune Page active');
  const clipped = await label.evaluate((element) => element.scrollWidth > element.clientWidth);
  expect(clipped).toBe(false);
  await shoot(page, 'menu-9-aucune-active', info);
  expect(errors).toEqual([]);
});
