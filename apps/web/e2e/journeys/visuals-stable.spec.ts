// Mise en page stable (TR-PRF) : le solde de crédits arrive APRÈS l'affichage de l'écran « Nouveau visuel ». S'il agrandit
// l'en-tête, les cartes de choix descendent et l'appui en cours (appui puis relâchement) retombe à côté de la carte : le choix
// est perdu. Le test tient le solde en attente, appuie sur la carte, laisse le solde arriver, puis relâche.
import { expect, test } from '@playwright/test';
import { open, startRun } from './visuals-kit';

test('le solde qui arrive pendant un appui ne déplace pas les cartes : le choix est pris (TR-PRF)', async ({
  page,
}) => {
  const run = await startRun(page, { credits: 40 });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/credits/balance', async (route) => {
    await gate;
    await route.continue();
  });
  await open(run, '/visuels/nouveau');

  const card = page.getByText(/^(Un visuel sans photo|A visual without a photo)$/);
  await card.hover();
  await page.mouse.down();
  release();
  await expect(page.locator('p', { hasText: /^Crédits\s*40$/ })).toBeVisible();
  await page.mouse.up();

  await expect(
    page.getByRole('radio', { name: /Un visuel sans photo|A visual without a photo/ }),
  ).toBeChecked();
});
