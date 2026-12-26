// Atelier « Mes visuels » et détail d'un visuel (APPFLOW §9.3 à §9.5, §10) : liste, visuel expiré, texte modifié à 0 crédit avec
// Annuler, texte trop long, changement de scène (coût demandé, avant/après), « 3 autres », « similaire », envoi de photo, membre
// en lecture seule. Visuels créés par l'API avec le modèle d'essai A, crédits lus en base. Aucun appel payant.
import { expect, test, type Page } from '@playwright/test';
import { creditBalanceOf, expireVisual } from './support';
import {
  apiCall,
  checkScreen,
  open,
  PNG_1X1,
  pick,
  seedVisuals,
  startRun,
  type Locale,
  type Run,
  type Theme,
} from './visuals-kit';

const CREDITS = 40;
const AFTER_SEED = CREDITS - 6;

async function openDetail(run: Run, id: string): Promise<void> {
  await open(run, `/visuels/${id}`);
  await expect(
    run.page.getByRole('heading', { level: 1, name: /^(Visuel du|Visual from)/ }),
  ).toBeVisible();
}

const titleBox = (page: Page) => page.getByRole('textbox', { name: /^(Titre|Headline)$/ });
const priceBox = (page: Page) => page.getByRole('textbox', { name: /^(Prix|Price)$/ });

for (const { theme, locale } of [
  { theme: 'light', locale: 'fr' },
  { theme: 'dark', locale: 'en' },
] as { theme: Theme; locale: Locale }[]) {
  test(`atelier : liste puis visuel expiré, dit clairement qu'il n'est plus disponible (${theme}/${locale})`, async ({
    page,
  }) => {
    const run = await startRun(page, { credits: CREDITS, theme, locale });
    const ids = await seedVisuals(run, { copy: { headline: 'Baskets Nike' } });
    expect(ids).toHaveLength(3);

    await open(run, '/visuels');
    await expect(
      page.getByRole('link', { name: /^(Ouvrir le visuel du|Open the visual from)/ }),
    ).toHaveCount(3);
    await expect(
      page.getByText(pick(run, 'Supprimé dans 7 jours', 'Deleted in 7 days')).first(),
    ).toBeVisible();
    await checkScreen(run, 'atelier');

    const gone = ids[0] ?? '';
    await expireVisual(gone);
    await open(run, `/visuels?supprimes=1`);
    // Le visuel supprimé reste listé (grisé, « Supprimé ») mais n'a plus de lien : rien à ouvrir.
    await expect(
      page.getByRole('listitem').filter({ hasText: pick(run, 'Supprimé', 'Deleted') }),
    ).not.toHaveCount(0);
    await expect(
      page.getByRole('link', { name: /^(Ouvrir le visuel du|Open the visual from)/ }),
    ).toHaveCount(2);
    await open(run, `/visuels/${gone}`);
    await expect(
      page.getByRole('heading', {
        level: 1,
        name: pick(run, /n.est pas disponible/, /isn.t available|not available/),
      }),
    ).toBeVisible();
    await expect(
      page.getByText(
        pick(
          run,
          'Ce visuel n’est plus disponible : ses fichiers ont été supprimés.',
          'This visual is no longer available: its files were deleted.',
        ),
      ),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: pick(run, 'Créer un visuel', 'Create a visual') }),
    ).toBeVisible();
    await expect(page.getByRole('textbox')).toHaveCount(0);
    // Attendu : le serveur répond 410 (Gone) pour un visuel supprimé, le navigateur le note en console. Seul cet appel est écarté.
    const gone410 = run.errors.filter((e) => e.includes('410 (Gone)'));
    expect(gone410).toHaveLength(1);
    run.errors.splice(0, run.errors.length, ...run.errors.filter((e) => !e.includes('410 (Gone)')));
    await checkScreen(run, 'expire');
  });
}

test('texte modifié à 0 crédit : avant / après, Annuler le remet, Garder le conserve', async ({
  page,
}) => {
  const run = await startRun(page, { credits: CREDITS });
  const ids = await seedVisuals(run, { copy: { headline: 'Baskets Nike', price: '25 000 F' } });
  await openDetail(run, ids[0] ?? '');
  await expect(titleBox(page)).toHaveValue('Baskets Nike');
  await titleBox(page).fill('Baskets Air');
  await page.getByRole('button', { name: 'Enregistrer les textes' }).click();
  await expect(page.getByRole('region', { name: 'Avant / Après' })).toBeVisible();
  await checkScreen(run, 'texte-avant-apres');
  expect(await creditBalanceOf(run.ws)).toBe(AFTER_SEED);

  await page.getByRole('button', { name: 'Annuler', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Avant / Après' })).toHaveCount(0);
  await expect(titleBox(page)).toHaveValue('Baskets Nike');
  expect(await creditBalanceOf(run.ws)).toBe(AFTER_SEED);

  await titleBox(page).fill('Baskets Air');
  await page.getByRole('button', { name: 'Enregistrer les textes' }).click();
  await expect(page.getByRole('region', { name: 'Avant / Après' })).toBeVisible();
  await page.getByRole('button', { name: 'Garder', exact: true }).click();
  await page.reload();
  await expect(titleBox(page)).toHaveValue('Baskets Air');
  expect(await creditBalanceOf(run.ws)).toBe(AFTER_SEED);
});

test('texte trop long et lettre que la police ne sait pas écrire : refusé, rien n’est enregistré', async ({
  page,
}) => {
  const run = await startRun(page, { credits: CREDITS });
  const ids = await seedVisuals(run, { copy: { headline: 'Baskets Nike', price: '25 000 F' } });
  await openDetail(run, ids[0] ?? '');
  await titleBox(page).fill('W'.repeat(110));
  await page.getByRole('button', { name: 'Enregistrer les textes' }).click();
  await expect(
    page.getByText(
      '« Titre » est trop long pour tenir sur le visuel. Raccourcis-le : rien n’a été enregistré.',
    ),
  ).toBeVisible();
  await checkScreen(run, 'texte-trop-long');

  await titleBox(page).fill('Baskets Nike');
  await priceBox(page).fill('25 ɛ');
  await page.getByRole('button', { name: 'Enregistrer les textes' }).click();
  await expect(
    page.getByText(/contient une lettre que la police ne sait pas écrire : ɛ/),
  ).toBeVisible();
  await page.reload();
  await expect(titleBox(page)).toHaveValue('Baskets Nike');
  await expect(priceBox(page)).toHaveValue('25 000 F');
});

test('changer la scène : le coût est demandé, rien n’est dépensé avant, puis ancien / nouveau, garder ou revenir', async ({
  page,
}) => {
  const run = await startRun(page, { credits: CREDITS });
  const ids = await seedVisuals(run, { copy: { headline: 'Baskets Nike' } });
  const source = ids[0] ?? '';
  await openDetail(run, source);
  await page.getByLabel(/^Ta demande/).fill('fond plus sombre');
  await page.getByRole('button', { name: 'Envoyer la demande' }).click();
  await expect(
    page.getByRole('heading', { level: 2, name: 'Cette demande change la scène' }),
  ).toBeVisible();
  await page.getByRole('radio', { name: /essai A\b/i }).check();
  const confirm = page.getByRole('button', { name: /^Modifier la scène · \d+ crédits$/ });
  await expect(confirm).toContainText('2 crédits');
  expect(await creditBalanceOf(run.ws)).toBe(AFTER_SEED);
  await checkScreen(run, 'scene-cout');

  await confirm.click();
  await page.waitForURL(new RegExp(`/visuels/attente/[0-9a-f-]{36}\\?de=${source}`));
  await expect(
    page.getByRole('heading', { level: 2, name: 'Ta modification de scène' }),
  ).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByRole('img', { name: 'Ancien' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Nouveau' })).toBeVisible();
  await expect.poll(() => creditBalanceOf(run.ws)).toBe(AFTER_SEED - 2);
  await checkScreen(run, 'scene-avant-apres');
  await page.getByRole('button', { name: 'Garder le nouveau' }).click();
  await expect(page.getByText('Nouveau visuel choisi.')).toBeVisible();
  await page.getByRole('button', { name: 'Revenir à l’ancien' }).click();
  await expect(page.getByText('Ancien visuel choisi.')).toBeVisible();
  // Les crédits ne sont pas rendus : l'écran ne le prétend pas.
  await expect(page.getByText(/rendu/)).toHaveCount(0);
  expect(await creditBalanceOf(run.ws)).toBe(AFTER_SEED - 2);
});

test('« 3 autres » et « similaire » : les deux mènent à une nouvelle génération qui arrive', async ({
  page,
}) => {
  const run = await startRun(page, { credits: CREDITS });
  const ids = await seedVisuals(run, { copy: { headline: 'Baskets Nike' } });
  await openDetail(run, ids[0] ?? '');
  await page.getByRole('link', { name: 'Proposer des visuels similaires' }).click();
  await page.waitForURL(/\/visuels\/nouveau\?similaire=/);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.getByText(/^Un visuel sans photo$/).click();
  await page.getByRole('radio', { name: /essai A\b/i }).check();
  await page.getByRole('button', { name: /^Générer 3 visuels/ }).click();
  await page.waitForURL(/\/visuels\/attente\//);
  await expect(page.getByText('Tes 3 visuels sont prêts.')).toBeVisible({ timeout: 60_000 });
  expect(await creditBalanceOf(run.ws)).toBe(AFTER_SEED - 6);
  // « 3 autres » : lien vers la création d'après le visuel choisi (ou le premier prêt).
  await page.getByRole('link', { name: '3 autres' }).click();
  await page.waitForURL(/\/visuels\/nouveau\?similaire=/);
  await expect(page.getByRole('button', { name: /^Générer 3 visuels/ })).toBeVisible();
  await checkScreen(run, 'similaire');
});

test('envoi de photo : mauvais format, fichier trop lourd, envoi qui échoue puis réessayé', async ({
  page,
}) => {
  const run = await startRun(page, { credits: CREDITS });
  await open(run, '/visuels/nouveau');
  const file = page.locator('input[type="file"]').first();
  await file.setInputFiles({
    name: 'doc.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4'),
  });
  await expect(
    page.getByText('Ce format n’est pas accepté. Choisis une photo JPG, PNG ou WebP.'),
  ).toBeVisible();
  await checkScreen(run, 'photo-mauvais-format');

  await file.setInputFiles({
    name: 'lourde.png',
    mimeType: 'image/png',
    buffer: Buffer.alloc(30 * 1_048_576, 1),
  });
  await expect(
    page.getByText(/Cette image pèse plus de \d+ Mo\. Choisis une photo plus légère\./),
  ).toBeVisible();

  // L'envoi lui-même échoue (réseau coupé vers le stockage) : l'écran le dit, le bouton est bloqué ; puis réessai.
  await page.route(/\/storage\/v1\/object\/upload\//, (route) => route.abort());
  await file.setInputFiles({ name: 'produit.png', mimeType: 'image/png', buffer: PNG_1X1 });
  await expect(page.getByText(/L.envoi a échoué/)).toBeVisible();
  await expect(page.getByRole('button', { name: /^Générer 3 visuels/ })).toBeDisabled();
  await page.unroute(/\/storage\/v1\/object\/upload\//);
  await page.getByRole('button', { name: /^Réessayer l.envoi de/ }).click();
  await expect(page.getByText('Prête')).toBeVisible();
});

test('membre en lecture seule : il voit ses visuels, rien n’est activable', async ({ page }) => {
  const run = await startRun(page, { credits: CREDITS });
  const ids = await seedVisuals(run, { copy: { headline: 'Baskets Nike' } });
  const changed = await apiCall(page, 'GET', `/workspaces/${run.ws}`);
  expect(changed.status).toBe(200);
  const { serviceRest } = await import('./support');
  const patched = await serviceRest(`workspace_members?workspace_id=eq.${run.ws}`, {
    method: 'PATCH',
    body: JSON.stringify({ role: 'viewer' }),
  });
  expect(patched.ok).toBe(true);

  await openDetail(run, ids[0] ?? '');
  await expect(page.getByText(/Espace en lecture seule|lecture seule/).first()).toBeVisible();
  const actions = page
    .getByRole('button', { name: /Enregistrer les textes|Envoyer la demande|Créer le format/ })
    .and(page.locator(':enabled'));
  await expect(actions).toHaveCount(0);
  await checkScreen(run, 'lecteur-detail');

  await open(run, '/visuels/nouveau');
  await expect(page.getByText(/Ton rôle est lecteur|lecture seule/).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Générer 3 visuels/ })).toHaveCount(0);
  await checkScreen(run, 'lecteur-nouveau');
});
