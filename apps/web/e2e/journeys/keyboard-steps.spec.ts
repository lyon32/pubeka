// TR-ACC-01, WCAG 2.4.3 : au clavier, quand le bouton activé disparaît (étape suivante, bouton remplacé), le focus ne tombe pas sur
// BODY : il va au contrôle qui le remplace ou au titre de la nouvelle étape. Pile locale, fausse Meta et fausse IA, aucun appel réel.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { newOwner } from './billing-kit';
import {
  connectFakeMeta,
  createConfirmedUser,
  ensureTestRate,
  openSession,
  samplePhotoPng,
  serviceRest,
  signIn,
} from './support';

/** Ce qui a le focus : « BODY », ou la balise et le texte. */
const focusOf = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    if (el === null || el === document.body) return 'BODY';
    return `${el.tagName} ${el.textContent.trim().slice(0, 40)}`;
  });

/** Active le bouton au clavier ; `settle` attend que l'écran ait changé, puis le focus est lu. */
async function activate(page: Page, button: Locator, settle: () => Promise<unknown>) {
  // Le bouton existe parfois avant d'être actif (données de l'étape en chargement) : Entrée sur un bouton inactif ne ferait rien.
  await expect(button).toBeEnabled();
  await button.focus();
  await page.keyboard.press('Enter');
  await settle();
}

test('TR-ACC-01 : première configuration : à chaque étape, le focus va au titre de la nouvelle étape, jamais au premier chargement', async ({
  page,
}) => {
  const user = await createConfirmedUser('Mariam', { onboarded: false });
  await openSession(page, user);
  await page.goto('/');
  await expect(page).toHaveURL(/\/bienvenue\/pays$/);
  // Premier chargement : le focus n'est pas déplacé.
  expect(await focusOf(page)).toBe('BODY');
  const next = async (button: Locator, url: RegExp) => {
    await activate(page, button, () => expect(page).toHaveURL(url));
    await expect.poll(() => focusOf(page)).toMatch(/^H1 /);
  };
  await page.getByLabel('Pays').selectOption('SN');
  await page.getByLabel('Ville').fill('Dakar');
  await next(page.getByRole('button', { name: 'Continuer' }), /langue$/);
  await next(page.getByRole('button', { name: 'Continuer' }), /essai$/);
  await next(page.getByRole('button', { name: 'Commencer' }), /meta$/);
  await next(page.getByRole('button', { name: 'Plus tard' }), /marque$/);
  await next(page.getByRole('button', { name: 'Plus tard' }), /\/$/);
});

test('TR-ACC-01 : bandeau « Meta non connecté » refermé : le focus reste dans la page', async ({
  page,
}) => {
  await newOwner(page);
  await page.goto('/campagnes/nouvelle');
  const prepare = page.getByRole('button', { name: 'Préparer sans publier' });
  await activate(page, prepare, () => expect(prepare).toHaveCount(0));
  await expect.poll(() => focusOf(page)).toMatch(/^H1 /);
});

test('TR-ACC-01 : assistant de campagne puis Pause et Reprendre : le focus reste dans la page', async ({
  page,
}) => {
  test.setTimeout(240_000);
  // Assistant, jusqu'à l'aperçu, au clavier.
  const startedAt = new Date(Date.now() - 5_000).toISOString();
  await ensureTestRate();
  const user = await createConfirmedUser('Awa');
  await signIn(page, user);
  await connectFakeMeta(page, user);
  await page.goto('/campagnes/nouvelle');
  await expect(page.getByLabel('Page', { exact: true })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: /Photo du produit/ }).click();
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({ name: 'p.png', mimeType: 'image/png', buffer: samplePhotoPng() });
  await page.getByRole('button', { name: /Description/ }).click();
  await page
    .getByLabel('Décris ton activité')
    .fill('Je vends des baskets Nike à Abidjan Cocody, à partir de 25 000 F. Livraison en 24 h.');
  const title = (name: string) =>
    expect(page.getByRole('heading', { level: 1, name })).toBeVisible({ timeout: 30_000 });
  const stays = async () => {
    await page.waitForLoadState('networkidle');
    await expect.poll(() => focusOf(page)).not.toBe('BODY');
  };
  await activate(page, page.getByRole('button', { name: 'Analyser' }), () =>
    title('Quelques précisions'),
  );
  await stays();
  await page.getByRole('textbox').nth(0).fill('+237 690 12 34 56');
  await page.getByRole('textbox').nth(1).fill('Douala');
  await activate(page, page.getByRole('button', { name: 'Générer la proposition' }), () =>
    expect(page.getByText('Tes réponses sont enregistrées.')).toBeVisible(),
  );
  await stays();
  await activate(page, page.getByRole('button', { name: 'Continuer vers la proposition' }), () =>
    expect(page.getByRole('button', { name: 'Générer la proposition' })).toBeVisible(),
  );
  await stays();
  await page.getByRole('button', { name: 'Générer la proposition' }).click();
  await expect(page.getByText('Coût estimé')).toBeVisible({ timeout: 30_000 });
  await activate(page, page.getByRole('button', { name: 'Continuer', exact: true }), () =>
    title('Choisis l’image de ta pub'),
  );
  await stays();
  await activate(page, page.getByRole('button', { name: 'Garder ma photo' }), () =>
    title('Aperçu de ta pub'),
  );
  await stays();
  await activate(page, page.getByRole('button', { name: 'Continuer vers la publication' }), () =>
    expect(page.getByRole('button', { name: 'Publier la campagne' })).toBeVisible(),
  );
  await stays();
  await page.getByRole('button', { name: 'Publier la campagne' }).click();
  await page.getByRole('button', { name: 'J’ai compris' }).click();
  await expect(page.getByText('Ta campagne est envoyée à Meta')).toBeVisible({ timeout: 60_000 });

  // Pause puis Reprendre : le focus passe au bouton qui remplace « Mettre en pause ».
  const rows = (await (
    await serviceRest(
      `campaigns?status=eq.in_review&created_at=gte.${startedAt}&order=created_at.desc&limit=1&select=id`,
    )
  ).json()) as { id: string }[];
  await page.goto(`/campagnes/${rows[0]?.id ?? ''}`);
  const pause = page.getByRole('button', { name: 'Mettre en pause' });
  await expect(pause).toBeVisible({ timeout: 20_000 });
  const resume = page.getByRole('button', { name: 'Reprendre', exact: true });
  await activate(page, pause, () => expect(resume).toBeVisible({ timeout: 30_000 }));
  await expect.poll(() => focusOf(page)).toBe('BUTTON Reprendre');
});
