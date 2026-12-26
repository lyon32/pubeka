// P3 (TESTING §3.4) : créer des visuels. Prouve : le coût et le solde sont affichés AVANT de lancer (et le solde de la base est
// celui de l'écran) ; les trois visuels arrivent UN PAR UN (état intermédiaire réel) ; quand un visuel échoue, l'écran le dit et
// le crédit est rendu (vérifié en base). Faux fournisseur : modèles d'essai A et B (supabase/seed.sql), aucun appel payant.
import { expect, test } from '@playwright/test';
import { creditBalanceOf } from './support';
import { checkScreen, chooseTestModel, startRun, submitGeneration } from './visuals-kit';

const CREDITS = 40;
const COST = 6; // 3 visuels × 2 crédits (niveau standard des modèles d'essai)

test('P3 · coût et solde avant, trois visuels un par un, aucun défaut (TR-MED, APPFLOW §9)', async ({
  page,
}) => {
  const run = await startRun(page, { credits: CREDITS });
  await chooseTestModel(run, 'A');

  // Avant de lancer : le coût, le solde et le solde d'après sont lisibles, et la base dit la même chose.
  await expect(page.getByText(`${String(COST)} crédits`, { exact: true }).first()).toBeVisible();
  await expect(page.locator('p', { hasText: /^Crédits\s*40$/ })).toBeVisible();
  const wide = (page.viewportSize()?.width ?? 0) >= 980;
  await expect(
    page.getByText(wide ? /Crédits restants après\s*·\s*34/ : /Il t.en restera 34/),
  ).toBeVisible();
  expect(await creditBalanceOf(run.ws)).toBe(CREDITS);
  await checkScreen(run, 'p3-creer');

  await submitGeneration(run);
  // Débité dès l'envoi (réservation).
  await expect.poll(() => creditBalanceOf(run.ws)).toBe(CREDITS - COST);

  // État intermédiaire : le visuel 1 est là, le 3 pas encore (le faux fournisseur livre à ~2 s, ~4 s, ~6 s).
  await expect(page.getByRole('heading', { level: 1, name: 'Tes visuels' })).toBeVisible();
  const first = page.getByRole('img', { name: 'Visuel 1 sur 3' });
  await expect(first).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('img', { name: 'Visuel 3 sur 3' })).toHaveCount(0);
  await expect(page.getByText('Tu peux quitter cette page', { exact: false })).toBeVisible();
  // Les visuels pas encore prêts le disent (en file ou en cours), la page ne prétend pas que tout est fini.
  await expect(page.getByText(/^(En file|En cours de création)$/).first()).toBeVisible();
  await expect(page.getByText('Tes 3 visuels sont prêts.')).toHaveCount(0);
  await checkScreen(run, 'p3-un-par-un');

  // Fin : trois visuels, message de réussite, rien n'est rendu.
  await expect(page.getByText('Tes 3 visuels sont prêts.')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('img', { name: /Visuel \d sur 3/ })).toHaveCount(3);
  expect(await creditBalanceOf(run.ws)).toBe(CREDITS - COST);
  await checkScreen(run, 'p3-termine');
});

test('P3 · un visuel échoue : l’écran le dit, le crédit est rendu en base (TR-CRE)', async ({
  page,
}) => {
  const run = await startRun(page, { credits: CREDITS });
  await chooseTestModel(run, 'B');
  await submitGeneration(run);
  await expect.poll(() => creditBalanceOf(run.ws)).toBe(CREDITS - COST);

  await expect(
    page.getByText(/2 visuels sur 3 sont prêts\. 2 crédits t.ont été rendus pour l.autre\./),
  ).toBeVisible({
    timeout: 45_000,
  });
  await expect(page.getByText('Ce visuel n’a pas pu être créé.')).toBeVisible();
  await expect(page.getByRole('img', { name: /Visuel \d sur 3/ })).toHaveCount(2);
  // 2 crédits rendus sur 6 : la base le confirme (l'écran ne suffit pas).
  await expect.poll(() => creditBalanceOf(run.ws)).toBe(CREDITS - COST + 2);
  await checkScreen(run, 'p3-partiel');
});
