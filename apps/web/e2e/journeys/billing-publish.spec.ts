// Parcours S24 (APPFLOW §8.6, §15) : publier sans essai ni formule, puis avec la limite atteinte. Fausse Meta et fausse IA
// (PUBEKA_FAKE_PROVIDERS), pile locale. La campagne reste en brouillon, le quota n'est jamais consommé par un refus.
import { expect, test, type Page } from '@playwright/test';
import { checkScreen, clearSubscription, watchConsole } from './billing-kit';
import { ensureSubscribed, reachVisualStep, serviceRest, workspaceIdOf } from './support';

async function publishRefused(page: Page) {
  await page.getByRole('button', { name: 'Publier la campagne' }).click();
  const understood = page.getByRole('button', { name: 'J’ai compris' });
  if (await understood.isVisible()) await understood.click();
}

test('S24 : publier sans essai ni formule est refusé, brouillon gardé ; limite atteinte → « Passer à Pro »', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  const user = await reachVisualStep(page, 'light');
  await page.getByRole('button', { name: 'Garder ma photo' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Aperçu de ta pub' })).toBeVisible({
    timeout: 20_000,
  });
  const workspaceId = await workspaceIdOf(user);
  await page.getByRole('button', { name: 'Continuer vers la publication' }).click();

  // 1. Ni essai ni formule.
  await clearSubscription(workspaceId);
  await publishRefused(page);
  const alert = page
    .getByRole('alert')
    .filter({ hasText: 'Démarre ton essai gratuit ou choisis une formule' });
  await expect(alert).toBeVisible({ timeout: 30_000 });
  await expect(alert).toContainText('Ta campagne reste en brouillon, rien n’est perdu.');
  await expect(alert.getByRole('link', { name: 'Voir l’abonnement' })).toHaveAttribute(
    'href',
    '/abonnement',
  );
  await checkScreen(page, 'publier-sans-essai-fr', info, 'light');
  const drafts = async () =>
    (await (
      await serviceRest(`campaigns?workspace_id=eq.${workspaceId}&select=status`)
    ).json()) as { status: string }[];
  expect((await drafts()).map((c) => c.status)).toEqual(['draft']);

  // 2. Formule Starter (2 campagnes) dont les deux places sont déjà prises : le refus propose Pro.
  await ensureSubscribed(workspaceId);
  for (const name of ['Autre campagne A', 'Autre campagne B']) {
    const created = (await (
      await serviceRest('campaigns', {
        method: 'POST',
        body: JSON.stringify({ workspace_id: workspaceId, name }),
      })
    ).json()) as { id: string }[];
    const id = created[0]?.id;
    if (id === undefined) throw new Error('Campagne de test non créée.');
    const held = await serviceRest('rpc/hold_campaign_quota', {
      method: 'POST',
      body: JSON.stringify({
        p_workspace: workspaceId,
        p_campaign: id,
        p_at: new Date().toISOString(),
      }),
    });
    expect(held.ok).toBe(true);
  }
  await publishRefused(page);
  const reached = page
    .getByRole('alert')
    .filter({ hasText: 'Tu as publié tes 2 campagnes de ce mois' });
  await expect(reached).toBeVisible({ timeout: 30_000 });
  await expect(reached).toContainText('Passe à Pro pour la publier.');
  await expect(reached.getByRole('link', { name: 'Passer à Pro' })).toHaveAttribute(
    'href',
    '/abonnement',
  );
  await checkScreen(page, 'publier-limite-atteinte-fr', info, 'light');
  const own = (await drafts()).filter((c) => c.status !== 'draft');
  expect(own).toEqual([]);
  expect(errors.filter((e) => !/status of (402|4\d\d)/.test(e))).toEqual([]);
});
