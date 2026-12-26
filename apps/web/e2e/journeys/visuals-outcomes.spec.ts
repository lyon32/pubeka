// Issues d'une génération de visuels (APPFLOW §9.2 et §9.3) avec les modèles d'ESSAI du faux fournisseur : tout refusé (C),
// refus partiel (D), file qui n'avance pas puis bascule proposée (E), annulation. Clair/français et sombre/anglais.
// Le crédit rendu est lu en base, pas seulement à l'écran. Aucun appel payant.
import { expect, test } from '@playwright/test';
import { creditBalanceOf } from './support';
import { checkScreen, generateWith, pick, startRun, type Locale, type Theme } from './visuals-kit';

const CREDITS = 40;
const COST = 6;
const VARIANTS: { theme: Theme; locale: Locale }[] = [
  { theme: 'light', locale: 'fr' },
  { theme: 'dark', locale: 'en' },
];

for (const { theme, locale } of VARIANTS) {
  const label = `${theme}/${locale}`;

  test(`tout est refusé : chaque visuel le dit, les 6 crédits sont rendus en base (${label})`, async ({
    page,
  }) => {
    const run = await startRun(page, { credits: CREDITS, theme, locale });
    await generateWith(run, 'C');
    await expect(
      page.getByText(
        pick(
          run,
          /Le fournisseur a refusé ces visuels\..*6 crédits t.ont été rendus\./,
          /The provider refused these visuals\..*6 credits were returned\./,
        ),
      ),
    ).toBeVisible({ timeout: 45_000 });
    await expect(
      page.getByText(
        pick(
          run,
          'Ce visuel a été refusé par le fournisseur.',
          'The provider refused this visual.',
        ),
      ),
    ).toHaveCount(3);
    await expect(page.getByRole('img', { name: /(Visuel|Visual) \d/ })).toHaveCount(0);
    await expect.poll(() => creditBalanceOf(run.ws)).toBe(CREDITS);
    await checkScreen(run, 'refuse');
  });

  test(`refus partiel : 2 visuels prêts, 1 refusé, 2 crédits rendus (${label})`, async ({
    page,
  }) => {
    const run = await startRun(page, { credits: CREDITS, theme, locale });
    await generateWith(run, 'D');
    await expect(
      page.getByText(
        pick(
          run,
          /2 visuels sur 3 sont prêts\. 2 crédits t.ont été rendus pour l.autre\./,
          /2 visuals out of 3 are ready\. 2 credits were returned for the other one\./,
        ),
      ),
    ).toBeVisible({ timeout: 45_000 });
    await expect(
      page.getByText(
        pick(
          run,
          'Ce visuel a été refusé par le fournisseur.',
          'The provider refused this visual.',
        ),
      ),
    ).toHaveCount(1);
    await expect(page.getByRole('img', { name: /(Visuel|Visual) \d/ })).toHaveCount(2);
    await expect.poll(() => creditBalanceOf(run.ws)).toBe(CREDITS - COST + 2);
    await checkScreen(run, 'partiel-refus');
  });

  test(`file qui n'avance pas : attente, estimation, bascule proposée, acceptée (${label})`, async ({
    page,
  }, info) => {
    const run = await startRun(page, { credits: CREDITS, theme, locale });
    await generateWith(run, 'E');
    await expect(
      page
        .getByText(pick(run, /^(En file|En cours de création)$/, /^(In queue|Being created)$/))
        .first(),
    ).toBeVisible();
    // Estimation du temps (« ~N s ») : montrée dès la file.
    await expect(page.getByText(/^~\d+ s$/).first()).toBeVisible();
    // La position dans la file (TR-PRF-07) : on note si l'écran la montre, sans la simuler.
    const shown = await page
      .getByText(/(Position \d+ dans la file|position \d+ in the queue)/i)
      .count();
    info.annotations.push({ type: 'position-dans-la-file-affichee', description: String(shown) });
    await checkScreen(run, 'attente');

    // La règle d'essai propose le secours après 10 s en file (serveur : l'horloge du navigateur n'y change rien).
    await expect(
      page
        .getByText(pick(run, /Ce modèle est très demandé/, /This model is in high demand/))
        .first(),
    ).toBeVisible({ timeout: 45_000 });
    await checkScreen(run, 'attente-bascule');
    await page
      .getByRole('button', {
        name: pick(run, /^Utiliser .*A \(\d+ crédits\)$/, /^Use .*A \(\d+ credits\)$/),
      })
      .click();
    await expect(
      page.getByText(pick(run, 'Tes 3 visuels sont prêts.', 'Your 3 visuals are ready.')),
    ).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => creditBalanceOf(run.ws)).toBe(CREDITS - COST);
  });

  test(`file qui n'avance pas : annuler rend tous les crédits (${label})`, async ({ page }) => {
    const run = await startRun(page, { credits: CREDITS, theme, locale });
    await generateWith(run, 'E');
    await expect.poll(() => creditBalanceOf(run.ws)).toBe(CREDITS - COST);
    await page
      .getByRole('button', { name: pick(run, 'Annuler la génération', 'Cancel the generation') })
      .click();
    await expect(
      page.getByText(
        pick(
          run,
          /Génération annulée\. 6 crédits t.ont été rendus\./,
          /Generation canceled\. 6 credits were returned\./,
        ),
      ),
    ).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => creditBalanceOf(run.ws)).toBe(CREDITS);
  });
}
