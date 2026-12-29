// Parcours S25 (décisions du 28/12/2026) : changer de Page quand on veut (EC-CAMP-03) et déconnecter Meta sans laisser de publicités
// tourner dans le dos du client (décision du 28/12/2026, EC-META-12). FAUSSE Meta et FAUSSE IA (PUBEKA_FAKE_PROVIDERS), pile locale : la publicité vient du vrai
// assistant de publication, donc la fausse Meta du serveur la connaît et confirme la pause. Aucune publicité réelle.
import { expect, test } from '@playwright/test';
import { watchConsole } from './billing-kit';
import { pagesOf, rows, seedPage, shoot } from './choice-kit';
import { publishThroughWizard } from './published';
import { serviceRest } from './support';

const campaignOf = async (id: string) =>
  (
    (await (
      await serviceRest(`campaigns?id=eq.${id}&select=status,pause_reason,ad_account_id`)
    ).json()) as {
      status: string;
      pause_reason: string | null;
      ad_account_id: string | null;
    }[]
  )[0];

test('EC-CAMP-03 : changer de Page active à tout moment, avec le nombre de publicités mises en pause annoncé avant, puis la pause confirmée', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  const campaign = await publishThroughWizard(page, 'light');
  const { workspaceId } = campaign;
  const [current] = await pagesOf(workspaceId);
  expect(current?.active).toBe(true);
  const currentName = current?.name ?? '';
  await seedPage(workspaceId, 'Salon Awa', false);
  expect((await campaignOf(campaign.id))?.status).toBe('in_review');

  await page.goto('/reglages/pages');
  await expect(page.getByText('1 sur 1 Page active')).toBeVisible({ timeout: 20_000 });
  await shoot(page, 'pages-1-reglages', info);

  const open = page.getByRole('button', { name: 'Changer de Page active' });
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'Changer de Page active' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Ta formule permet 1 Page active.')).toBeVisible();
  // Rien ne change tant que la personne n'a pas choisi une AUTRE Page.
  const confirm = dialog.getByRole('button', { name: 'Confirmer le changement' });
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByRole('radio', { name: currentName })).toBeChecked();
  await shoot(page, 'pages-2-fenetre', info, { dialog: true });

  await dialog.getByRole('radio', { name: 'Salon Awa' }).check();
  const warning = dialog.getByText('Tu quittes une Page').locator('..');
  await expect(warning).toContainText(`1 publicité de « ${currentName} » sera mise en pause.`);
  await expect(warning).toContainText('Tu la relances toi-même quand tu veux');
  await expect(confirm).toBeEnabled();
  // Annoncé, rien de fait : la publicité diffuse encore.
  expect((await campaignOf(campaign.id))?.status).toBe('in_review');
  await shoot(page, 'pages-3-avertissement', info, { dialog: true });

  await confirm.click();
  await expect(dialog).toHaveCount(0);
  const result = page.getByRole('status').filter({ hasText: 'Tes Pages actives sont à jour.' });
  await expect(result).toContainText('1 publicité est en pause. Tu pourras la relancer toi-même.', {
    timeout: 30_000,
  });
  await expect(result).not.toContainText('Pubeka continue');
  // Meta a confirmé la pause : la base le dit aussi, avec le motif du changement de Page.
  expect(await campaignOf(campaign.id)).toMatchObject({ status: 'paused' });
  const after = await pagesOf(workspaceId);
  expect(after).toHaveLength(2);
  expect(after).toContainEqual({ name: 'Salon Awa', active: true });
  expect(after).toContainEqual({ name: currentName, active: false });
  await expect(page.getByText('1 sur 1 Page active')).toBeVisible();
  await shoot(page, 'pages-4-resultat', info);
  expect(errors).toEqual([]);
});

test('EC-META-12 : déconnexion de Meta : elle est refusée tant que des publicités tournent, le client les met en pause, puis déconnecte', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  const campaign = await publishThroughWizard(page, 'light');
  const { workspaceId } = campaign;

  await page.goto('/reglages/comptes-meta');
  await expect(page.getByText('Connecté', { exact: true })).toBeVisible({ timeout: 20_000 });
  // Au clavier (TR-ACC-01) : Entrée ouvre la fenêtre, le focus y entre et y reste quand « Déconnecter » se désactive, Échap le rend au bouton.
  const opener = page.getByRole('button', { name: 'Déconnecter', exact: true });
  await opener.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Déconnecter Meta ?' });
  await expect(dialog).toBeVisible();
  const leave = dialog.getByRole('button', { name: 'Déconnecter', exact: true });
  await expect(dialog.locator(':focus')).toHaveCount(1);
  await expect(dialog.getByText('1 publicité tourne encore')).toBeVisible({ timeout: 20_000 });
  await expect(leave).toBeDisabled();
  await expect(dialog.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(':focus')).toHaveCount(1);
  await shoot(page, 'meta-1-bloquee', info, { dialog: true });
  expect((await campaignOf(campaign.id))?.status).toBe('in_review');

  await dialog.getByRole('button', { name: 'Mettre mes publicités en pause' }).click();
  await expect(dialog.getByText('1 publicité est en pause.')).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByText('Aucune publicité ne tourne en ce moment.')).toBeVisible({
    timeout: 20_000,
  });
  await expect(leave).toBeEnabled();
  // Plus rien ne tourne : le bouton de pause disparaît et le focus passe au seul geste qui reste, « Déconnecter ».
  await expect(dialog.getByRole('button', { name: 'Mettre mes publicités en pause' })).toHaveCount(
    0,
  );
  await expect(leave).toBeFocused();
  expect(await campaignOf(campaign.id)).toMatchObject({ status: 'paused' });
  await shoot(page, 'meta-2-pause-faite', info, { dialog: true });

  await leave.click();
  await expect(page.getByRole('button', { name: 'Connecter mon compte Meta' })).toBeVisible({
    timeout: 20_000,
  });
  await expect(dialog).toHaveCount(0);
  // Aucune publicité ne tourne : pas de renvoi vers le Gestionnaire de publicités de Meta.
  await expect(page.getByText(/tournent? encore chez Meta/)).toHaveCount(0);
  expect(await rows(`meta_connections?workspace_id=eq.${workspaceId}&select=id`)).toEqual([]);
  expect((await pagesOf(workspaceId)).every((p) => !p.active)).toBe(true);
  await shoot(page, 'meta-3-deconnecte', info);
  expect(errors).toEqual([]);
});

test('EC-META-12 : connexion EXPIRÉE avec une publicité qui tourne, la déconnexion passe et renvoie vers le Gestionnaire de publicités de Meta', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  const campaign = await publishThroughWizard(page, 'light');
  const { workspaceId } = campaign;

  // La publicité est bien liée au compte publicitaire de CETTE connexion (c'est ce lien que la déconnexion compte).
  const [connection] = await rows<{ id: string }>(
    `meta_connections?workspace_id=eq.${workspaceId}&select=id`,
  );
  expect(connection).toBeDefined();
  const accounts = await rows<{ id: string }>(
    `ad_accounts?workspace_id=eq.${workspaceId}&meta_connection_id=eq.${connection?.id ?? ''}&select=id`,
  );
  expect(accounts).toHaveLength(1);
  expect((await campaignOf(campaign.id))?.ad_account_id).toBe(accounts[0]?.id);

  // La connexion expire (jeton périmé) : Pubeka ne peut plus rien arrêter chez Meta.
  const expired = await serviceRest(`meta_connections?id=eq.${connection?.id ?? ''}`, {
    method: 'PATCH',
    body: JSON.stringify({
      status: 'expired',
      expires_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    }),
  });
  expect(expired.ok).toBe(true);

  await page.goto('/reglages/comptes-meta');
  await expect(page.getByText('Expirée', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Ta connexion Meta a expiré')).toBeVisible();
  // L'onglet actif de la barre des réglages est entièrement visible à l'ouverture (à 390 px la barre défile : les autres peuvent dépasser).
  const activeTab = page.locator('main nav a[aria-current="page"]');
  await expect
    .poll(async () => {
      const box = await activeTab.boundingBox();
      const width = page.viewportSize()?.width ?? 0;
      return box !== null && box.x >= 0 && box.x + box.width <= width;
    })
    .toBe(true);
  await shoot(page, 'meta-4-expiree', info);
  await page.getByRole('button', { name: 'Déconnecter', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Déconnecter Meta ?' });
  await expect(dialog.getByText('Ta connexion n’est plus valable')).toBeVisible();
  const leave = dialog.getByRole('button', { name: 'Déconnecter', exact: true });
  await expect(leave).toBeEnabled();
  await shoot(page, 'meta-5-expiree-fenetre', info, { dialog: true });

  await leave.click();
  const notice = page.getByRole('alert').filter({ hasText: 'tourne encore chez Meta' });
  await expect(notice).toBeVisible({ timeout: 20_000 });
  await expect(notice).toContainText('Ta connexion avait expiré : Pubeka ne peut plus l’arrêter.');
  const link = notice.getByRole('link', {
    name: 'Ouvrir le Gestionnaire de publicités de Meta (nouvel onglet)',
  });
  await expect(link).toHaveAttribute('href', 'https://adsmanager.facebook.com/');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(page.getByRole('button', { name: 'Connecter mon compte Meta' })).toBeVisible();
  expect(await rows(`meta_connections?workspace_id=eq.${workspaceId}&select=id`)).toEqual([]);
  // La publicité, elle, n'a pas été touchée par Pubeka (il ne le peut plus) : c'est ce que dit le renvoi.
  expect((await campaignOf(campaign.id))?.status).toBe('in_review');
  await shoot(page, 'meta-6-renvoi-gestionnaire', info);
  expect(errors).toEqual([]);
});
