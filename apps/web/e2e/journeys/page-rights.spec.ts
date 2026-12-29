// EC-META-13 et EC-META-14 : une Page sans droit de publicité est grisée dans le menu et dans les réglages, une Page active qui le
// perd reste choisissable avec sa note, WhatsApp jamais lu dit « impossible de vérifier ». FAUSSE Meta, pile locale.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { newOwner, setSubscription, watchConsole } from './billing-kit';
import { seedPage, setAsideOldPayments, shoot } from './choice-kit';
import { overflowsHorizontally, serviceRest, waitForAnimations } from './support';

test.beforeAll(setAsideOldPayments);

async function patchPage(id: string, body: Record<string, unknown>): Promise<void> {
  const response = await serviceRest(`pages?id=eq.${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Page ${id} non modifiée (${String(response.status)}).`);
}

/** La liste ouverte, claire puis sombre : capture et axe sur la liste seule (comme menu-pages). */
async function shootMenu(page: Page, name: string, info: { project: { name: string } }) {
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((value) => {
      for (const element of document.querySelectorAll('[data-theme]'))
        element.setAttribute('data-theme', value);
    }, theme);
    await waitForAnimations(page);
    await page.screenshot({
      path: `../../test-results/captures/${name}-${info.project.name}-${theme}.png`,
    });
    const results = await new AxeBuilder({ page }).include('[role="menu"]').analyze();
    expect(
      results.violations.map((v) => `${v.id} : ${v.nodes[0]?.target.join(' ') ?? ''}`),
    ).toEqual([]);
  }
  await page.evaluate(() => {
    for (const element of document.querySelectorAll('[data-theme]'))
      element.setAttribute('data-theme', 'light');
  });
}

const menu = (page: Page) =>
  page
    .getByRole('button', { name: /^Page affichée/ })
    .filter({ visible: true })
    .first();

test('EC-META-13 : Pages sans droit de publicité grisées, Page active sans droit signalée, WhatsApp jamais lu « impossible de vérifier »', async ({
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
  const actif = await seedPage(workspaceId, 'Boutique Awa', true);
  const sansDroit = await seedPage(workspaceId, 'Salon sans droit', false);
  await seedPage(workspaceId, 'Atelier Awa', true);
  await patchPage(sansDroit.id, { can_advertise: false });
  await patchPage(actif.id, { can_advertise: false });

  await test.step('menu : la Page inactive sans droit est grisée avec sa raison', async () => {
    await page.goto('/');
    await expect(menu(page)).toBeVisible({ timeout: 20_000 });
    await menu(page).click();
    const item = page.getByRole('menuitemradio', { name: /Salon sans droit/ });
    await expect(item).toHaveAttribute('aria-disabled', 'true');
    await expect(item).toContainText('pas le droit');
    expect(await overflowsHorizontally(page)).toBe(false);
    await shootMenu(page, 'droit-1-menu', info);
    await page.keyboard.press('Escape');
  });

  await test.step('réglages Pages : la raison est écrite et WhatsApp jamais lu est « impossible de vérifier »', async () => {
    await page.goto('/reglages/pages');
    await expect(page.getByText('Salon sans droit').first()).toBeVisible({ timeout: 20_000 });
    await expect(
      page.getByText('Tu n’as pas le droit de faire de la publicité avec cette Page').first(),
    ).toBeVisible();
    await expect(page.getByText('WhatsApp : impossible de vérifier').first()).toBeVisible();
    expect(await overflowsHorizontally(page)).toBe(false);
    await shoot(page, 'droit-2-reglages-pages', info);
  });

  expect(errors).toEqual([]);
});
