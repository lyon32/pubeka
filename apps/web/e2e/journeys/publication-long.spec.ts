// Assistant de campagne, étape Publier : publication qui dure (« on vérifie » après 45 s), fausse IA et fausse Meta.
import { test, expect } from '@playwright/test';
import { reachPreview } from './support';
import { checkScreen, simulatePublish } from './publication-kit';

for (const theme of ['light', 'dark'] as const) {
  test(`publication longue : l'écran dit « on vérifie » et ne propose pas de republier (${theme})`, async ({
    page,
  }, info) => {
    test.setTimeout(150_000);
    await simulatePublish(page, 'long');
    await reachPreview(page, theme);
    await page.getByRole('button', { name: 'Continuer vers la publication' }).click();
    await page.getByRole('button', { name: 'Publier la campagne' }).click();
    await page.getByRole('button', { name: 'J’ai compris' }).click();
    await expect(page.getByText('Publication en cours…')).toBeVisible({ timeout: 20_000 });
    await checkScreen(page, 'publier-en-cours', info, theme);
    await expect(page.getByText('On vérifie')).toBeVisible({ timeout: 70_000 });
    await expect(page.getByRole('button', { name: 'Publier la campagne' })).toHaveCount(0);
    await checkScreen(page, 'publier-on-verifie', info, theme);
  });
}
