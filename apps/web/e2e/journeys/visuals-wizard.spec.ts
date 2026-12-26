// Étape « Visuel » de l'assistant de campagne (APPFLOW §8.4) : créer avec l'IA à partir de la photo de la campagne, choisir dans
// l'atelier, garder sa photo, aperçu du BON visuel, publication avec la fausse Meta, brouillon repris dont le visuel a disparu.
// Faux fournisseur d'images (modèles d'essai) et fausse Meta : aucun appel payant. Clair/français et sombre/anglais.
import { expect, test, type Page } from '@playwright/test';
import {
  expireVisual,
  grantCredits,
  patchMe,
  reachVisualStep,
  samplePhotoPng,
  serviceRest,
  workspaceIdOf,
} from './support';
import {
  checkScreen,
  pick,
  liftProviderBudgets,
  seedVisuals,
  allowGoneLine,
  watchConsole,
  watchGone,
  type Locale,
  type Run,
  type Theme,
} from './visuals-kit';

const VARIANTS: { theme: Theme; locale: Locale }[] = [
  { theme: 'light', locale: 'fr' },
  { theme: 'dark', locale: 'en' },
];

/** Assistant jusqu'à l'étape Visuel (parcours français partagé), puis la langue de la variante : l'écran se relit du serveur. */
async function toVisualStep(
  page: Page,
  theme: Theme,
  locale: Locale,
  photo?: Buffer,
): Promise<Run> {
  await liftProviderBudgets();
  const errors = watchConsole(page);
  const user = await reachVisualStep(page, theme, photo === undefined ? {} : { photo });
  const ws = await workspaceIdOf(user);
  await grantCredits(ws, 40);
  const run: Run = { page, user, ws, theme, locale, errors };
  if (locale === 'en') {
    await patchMe(page, { ui_language: 'en' });
    await page.reload();
  }
  await expect(
    page.getByRole('heading', {
      level: 1,
      name: pick(run, 'Choisis l’image de ta pub', 'Choose your ad’s image'),
    }),
  ).toBeVisible();
  return run;
}

const previewHeading = (run: Run) =>
  run.page.getByRole('heading', {
    level: 1,
    name: pick(run, 'Aperçu de ta pub', 'Preview your ad'),
  });

/** Identifiant de la campagne ouverte (adresse `/campagnes/<id>/…`), lu en base : ses champs `visual_id` et `status`. */
async function campaignRow(
  run: Run,
): Promise<{ id: string; visual_id: string | null; status: string }> {
  const rows = (await (
    await serviceRest(
      `campaigns?workspace_id=eq.${run.ws}&order=created_at.desc&limit=1&select=id,visual_id,status`,
    )
  ).json()) as { id: string; visual_id: string | null; status: string }[];
  const row = rows[0];
  if (row === undefined) throw new Error('Campagne introuvable en base.');
  return row;
}

for (const { theme, locale } of VARIANTS) {
  const label = `${theme}/${locale}`;

  test(`créer avec l'IA dans l'assistant (description, sans photo) : le visuel choisi arrive à l'aperçu (${label})`, async ({
    page,
  }) => {
    const run = await toVisualStep(page, theme, locale);
    await checkScreen(run, 'etape-visuel');

    await page
      .getByRole('button', { name: pick(run, 'Créer avec l’IA', 'Create with AI') })
      .click();
    // Création à partir d'une description : la création À PARTIR DE LA PHOTO de la campagne reste « En file » sans jamais partir
    // (défaut du produit signalé au compte-rendu), elle n'est donc pas prouvée ici.
    await page.getByText(/^(Un visuel sans photo|A visual without a photo)$/).click();
    await expect(page.getByRole('radio', { name: /essai A\b|test A\b/i })).toBeVisible();
    await page.getByRole('radio', { name: /essai A\b|test A\b/i }).check();
    await checkScreen(run, 'etape-visuel-creer');
    await page
      .getByRole('button', { name: pick(run, /^Générer 3 visuels/, /^Generate 3 visuals/) })
      .click();

    await expect(
      page.getByText(pick(run, 'Tes 3 visuels sont prêts.', 'Your 3 visuals are ready.')),
    ).toBeVisible({ timeout: 60_000 });
    await checkScreen(run, 'etape-visuel-prets');
    await page
      .getByRole('button', { name: pick(run, 'Utiliser le visuel 2', 'Use visual 2') })
      .click();

    await expect(previewHeading(run)).toBeVisible({ timeout: 20_000 });
    await expect(
      page
        .getByRole('img', {
          name: pick(
            run,
            'Ton visuel, tel qu’il apparaît dans la pub',
            'Your visual, as it appears in the ad',
          ),
        })
        .first(),
    ).toBeVisible();
    const row = await campaignRow(run);
    expect(row.visual_id).not.toBeNull();
    await checkScreen(run, 'apercu-visuel-ia');
  });

  test(`visuel de l'atelier : l'aperçu montre CE visuel, la publication part avec lui (${label})`, async ({
    page,
  }) => {
    const run = await toVisualStep(page, theme, locale);
    const ids = await seedVisuals(run);
    expect(ids).toHaveLength(3);

    await page
      .getByRole('button', {
        name: pick(run, 'Choisir dans mes visuels', 'Choose from my visuals'),
      })
      .click();
    await expect(
      page.getByRole('heading', {
        name: pick(run, 'Choisis un de tes visuels', 'Choose one of your visuals'),
      }),
    ).toBeVisible();
    await checkScreen(run, 'etape-visuel-atelier');
    await page
      .getByRole('button', { name: pick(run, /^Utiliser le visuel 2,/, /^Use visual 2,/) })
      .click();

    await expect(previewHeading(run)).toBeVisible({ timeout: 20_000 });
    const altVisual = pick(
      run,
      'Ton visuel, tel qu’il apparaît dans la pub',
      'Your visual, as it appears in the ad',
    );
    const image = page
      .getByRole('img', {
        name: pick(
          run,
          'Ton visuel, tel qu’il apparaît dans la pub',
          'Your visual, as it appears in the ad',
        ),
      })
      .first();
    await expect(image).toBeVisible();
    // CE visuel : la campagne pointe sur lui, et l'image affichée vient de ses fichiers (son identifiant est dans l'adresse).
    const row = await campaignRow(run);
    const wanted = row.visual_id ?? '';
    expect(ids).toContain(wanted);
    const files = (await (
      await serviceRest(`visuals?id=eq.${wanted}&select=render_paths`)
    ).json()) as { render_paths: Record<string, string> }[];
    const file = files[0]?.render_paths['4:5'] ?? '';
    expect(file).not.toBe('');
    // Jamais la photo de la campagne sous l'alt « Ton visuel » : dès que l'image est là, c'est celle du visuel choisi.
    expect(decodeURIComponent((await image.getAttribute('src')) ?? '')).toContain(file);
    await expect(page.locator(`img[alt="${altVisual}"][src*="/object/sign/sources/"]`)).toHaveCount(
      0,
    );
    await checkScreen(run, 'apercu-visuel-atelier');

    await page
      .getByRole('button', {
        name: pick(run, 'Continuer vers la publication', 'Continue to publishing'),
      })
      .click();
    await page
      .getByRole('button', { name: pick(run, 'Publier la campagne', 'Publish the campaign') })
      .click();
    await page.getByRole('button', { name: pick(run, 'J’ai compris', 'I understand') }).click();
    await expect(
      page.getByText(
        pick(run, 'Ta campagne est envoyée à Meta', 'Your campaign has been sent to Meta'),
      ),
    ).toBeVisible({ timeout: 60_000 });
    const published = await campaignRow(run);
    expect(published.status).toBe('in_review');
    expect(published.visual_id).toBe(wanted);
    await checkScreen(run, 'publie-visuel-atelier');
  });

  test(`garder sa photo : l'aperçu montre la photo, aucun visuel n'est retenu (${label})`, async ({
    page,
  }) => {
    const run = await toVisualStep(page, theme, locale);
    await page.getByRole('button', { name: pick(run, 'Garder ma photo', 'Keep my photo') }).click();
    await expect(previewHeading(run)).toBeVisible({ timeout: 20_000 });
    await expect(
      page
        .getByRole('img', {
          name: pick(
            run,
            'Ta photo, telle qu’elle apparaît dans la pub',
            'Your photo, as it appears in the ad',
          ),
        })
        .first(),
    ).toBeVisible();
    expect((await campaignRow(run)).visual_id).toBeNull();
    await checkScreen(run, 'apercu-photo');
  });

  test(`brouillon repris dont le visuel a été supprimé : message clair à l'aperçu et à l'étape Visuel (${label})`, async ({
    page,
  }) => {
    const run = await toVisualStep(page, theme, locale);
    const gones = watchGone(page);
    const ids = await seedVisuals(run);
    await page
      .getByRole('button', {
        name: pick(run, 'Choisir dans mes visuels', 'Choose from my visuals'),
      })
      .click();
    await page
      .getByRole('button', { name: pick(run, /^Utiliser le visuel 1,/, /^Use visual 1,/) })
      .click();
    await expect(previewHeading(run)).toBeVisible({ timeout: 20_000 });

    // Le brouillon est repris plus tard : le visuel retenu a entre-temps perdu ses fichiers.
    const chosen = (await campaignRow(run)).visual_id ?? '';
    expect(ids).toContain(chosen);
    await expireVisual(chosen);
    await page.reload();
    await expect(previewHeading(run)).toBeVisible({ timeout: 20_000 });
    await expect(
      page.getByRole('heading', {
        name: pick(
          run,
          /^Ton visuel (n’est plus utilisable|a expiré)$/,
          /^Your visual (can no longer be used|has expired)$/,
        ),
      }),
    ).toBeVisible();
    await checkScreen(run, 'apercu-visuel-supprime');

    await page
      .getByRole('button', { name: pick(run, 'Choisir un visuel', 'Choose a visual') })
      .click();
    await expect(
      page.getByRole('heading', {
        name: pick(run, 'Ton visuel n’est plus disponible', 'Your visual is no longer available'),
      }),
    ).toBeVisible();
    // La réponse 410 attendue est prouvée par le réseau ; la ligne de console correspondante n'existe que sous Chromium, seule permise.
    await expect.poll(() => gones.length).toBeGreaterThan(0);
    allowGoneLine(run.errors);
    expect(run.errors).toEqual([]);
    await checkScreen(run, 'etape-visuel-supprime');
  });

  test(`créer avec la photo de la campagne (« Mon produit en situation ») : envois partis, bon visuel à l'aperçu (${label})`, async ({
    page,
  }) => {
    const run = await toVisualStep(page, theme, locale, samplePhotoPng());
    await page
      .getByRole('button', { name: pick(run, 'Créer avec l’IA', 'Create with AI') })
      .click();
    await expect(
      page.getByRole('radio', { name: /Mon produit en situation|My product in a scene/ }),
    ).toBeChecked();
    await expect(
      page.getByText(pick(run, 'La photo de ta campagne', 'Your campaign photo')),
    ).toBeVisible();
    await page.getByRole('radio', { name: /essai A\b|test A\b/i }).check();
    await checkScreen(run, 'etape-visuel-creer-photo');
    await page
      .getByRole('button', { name: pick(run, /^Générer 3 visuels/, /^Generate 3 visuals/) })
      .click();
    await expect(
      page.getByText(pick(run, 'Tes 3 visuels sont prêts.', 'Your 3 visuals are ready.')),
    ).toBeVisible({ timeout: 60_000 });

    // En base : la capacité est celle de la photo, et les envois au fournisseur sont partis.
    const jobs = (await (
      await serviceRest(
        `generation_jobs?workspace_id=eq.${run.ws}&select=id,capability,model_id,status,request`,
      )
    ).json()) as {
      capability: string;
      model_id: string;
      id: string;
      status: string;
      request: { product_image_path?: string };
    }[];
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.capability).toBe('c2_reference_to_image');
    expect(jobs[0]?.model_id).toBe('fal:essai-a');
    expect(jobs[0]?.status).toMatch(/completed|partial/);
    // Les envois sont partis : chaque tentative est « envoyée » puis « terminée » (jamais restée « préparée »).
    const attempts = (await (
      await serviceRest('rpc/attempts_of_job', {
        method: 'POST',
        body: JSON.stringify({ p_job: jobs[0]?.id, p_workspace: run.ws }),
      })
    ).json()) as { state: string }[];
    expect(attempts.length).toBeGreaterThan(0);
    expect(attempts.map((a) => a.state)).not.toContain('prepared');
    expect(new Set(attempts.map((a) => a.state))).toEqual(new Set(['done']));
    expect(jobs[0]?.request.product_image_path ?? '').not.toBe('');

    await checkScreen(run, 'etape-visuel-prets-photo');
    await page
      .getByRole('button', { name: pick(run, 'Utiliser le visuel 2', 'Use visual 2') })
      .click();
    await expect(previewHeading(run)).toBeVisible({ timeout: 20_000 });
    const altVisual = pick(
      run,
      'Ton visuel, tel qu’il apparaît dans la pub',
      'Your visual, as it appears in the ad',
    );
    const image = page.getByRole('img', { name: altVisual }).first();
    await expect(image).toBeVisible();
    const chosen = (await campaignRow(run)).visual_id ?? '';
    expect(chosen).not.toBe('');
    const files = (await (
      await serviceRest(`visuals?id=eq.${chosen}&select=render_paths`)
    ).json()) as { render_paths: Record<string, string> }[];
    const file = files[0]?.render_paths['4:5'] ?? '';
    expect(file).not.toBe('');
    expect(decodeURIComponent((await image.getAttribute('src')) ?? '')).toContain(file);
    await expect(page.locator(`img[alt="${altVisual}"][src*="/object/sign/sources/"]`)).toHaveCount(
      0,
    );
    await checkScreen(run, 'apercu-visuel-photo');
  });
}
