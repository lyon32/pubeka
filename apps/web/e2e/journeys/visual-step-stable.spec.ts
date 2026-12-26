// Mise en page stable (TR-PRF) : à l'étape Visuel, la miniature de « Ta photo » arrive avec la réponse de /readiness. Si elle
// agrandit la ligne, « Garder ma photo » descend entre l'appui et le relâchement : le clic est perdu et l'Aperçu ne s'ouvre pas.
// Le test tient /readiness en attente, appuie sur le bouton, laisse la miniature arriver, puis relâche.
import { expect, test } from '@playwright/test';
import { reachVisualStep } from './support';

test('la miniature qui arrive pendant un appui ne déplace pas « Garder ma photo » : l’aperçu s’ouvre (TR-PRF)', async ({
  page,
}) => {
  await reachVisualStep(page, 'light');
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/readiness', async (route) => {
    await gate;
    await route.continue();
  });
  await page.reload();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Choisis l’image de ta pub' }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Garder ma photo' }).hover();
  await page.mouse.down();
  release();
  await expect(page.locator('li img')).toBeVisible();
  await page.mouse.up();

  await expect(page.getByRole('heading', { level: 1, name: 'Aperçu de ta pub' })).toBeVisible({
    timeout: 20_000,
  });
});
