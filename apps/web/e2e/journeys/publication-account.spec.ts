// Publier avec deux comptes publicitaires (« lyon » et « Lyon »), aucun choisi, puis un compte qui change : FAUSSE Meta, FAUSSE IA, pile
// locale. Un brouillon sans compte suit le compte choisi dans Réglages (sans rechargement) ; si le compte change pendant que l'écran
// Publier est ouvert, le clic est refusé avec le nom du nouveau compte et le second clic publie UNE fois, sur ce compte.
import { expect, test, type Page } from '@playwright/test';
import { watchConsole } from './billing-kit';
import { checkOpenList, checkScreen } from './publication-kit';
import { reachPreview, serviceRest } from './support';

interface Account {
  id: string;
  metaId: string;
}

const patchAccount = (id: string, body: Record<string, unknown>) =>
  serviceRest(`ad_accounts?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(body) });

/** Deux comptes aux noms presque identiques, aucun actif (le premier est « lyon », le second « Lyon »). */
async function twoLyons(
  workspaceId: string,
  active: 'none' | 'first',
): Promise<[Account, Account]> {
  const found = (await (
    await serviceRest(
      `ad_accounts?workspace_id=eq.${workspaceId}&select=id,meta_ad_account_id,meta_connection_id`,
    )
  ).json()) as { id: string; meta_ad_account_id: string; meta_connection_id: string }[];
  const first = found[0];
  if (first === undefined) throw new Error('Compte de départ introuvable.');
  expect((await patchAccount(first.id, { name: 'lyon', is_active: false })).ok).toBe(true);
  const metaId = `act_${String(Math.floor(1e11 + Math.random() * 9e11))}`;
  const made = await serviceRest('ad_accounts', {
    method: 'POST',
    body: JSON.stringify({
      workspace_id: workspaceId,
      meta_connection_id: first.meta_connection_id,
      meta_ad_account_id: metaId,
      name: 'Lyon',
      currency: 'USD',
      has_payment_method: true,
      is_active: false,
    }),
  });
  const second = ((await made.json()) as { id: string }[])[0];
  if (second === undefined) throw new Error('Second compte non créé.');
  if (active === 'first') expect((await patchAccount(first.id, { is_active: true })).ok).toBe(true);
  return [
    { id: first.id, metaId: first.meta_ad_account_id },
    { id: second.id, metaId },
  ];
}

const campaignsOf = async (workspaceId: string) =>
  (await (
    await serviceRest(`campaigns?workspace_id=eq.${workspaceId}&select=status,ad_account_id`)
  ).json()) as { status: string; ad_account_id: string | null }[];

async function openPublish(page: Page) {
  await page.getByRole('button', { name: 'Continuer vers la publication' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Publier ta campagne' })).toBeVisible();
}

/** Publier : la clause de responsabilité (première publication) est acceptée si elle s'affiche. */
async function clickPublish(page: Page) {
  await page.getByRole('button', { name: 'Publier la campagne' }).click();
  const understood = page.getByRole('button', { name: 'J’ai compris' });
  if (await understood.isVisible()) await understood.click();
}

for (const theme of ['light', 'dark'] as const) {
  test(`brouillon sans compte : « Choisis ton compte », choix dans Réglages, retour sans rechargement, compte affiché (${theme})`, async ({
    page,
  }, info) => {
    const errors = watchConsole(page);
    let accounts: [Account, Account] | undefined;
    await reachPreview(page, theme, {
      beforeWizard: async (ws) => {
        accounts = await twoLyons(ws, 'none');
      },
    });
    await openPublish(page);
    await expect(
      page.getByText('Choisis ton compte publicitaire dans Réglages > Comptes Meta.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Publier la campagne' })).toBeDisabled();
    await checkScreen(page, 'preuve-publier-sans-compte', info, theme);

    // Réglages > Comptes Meta, par un lien de l'application (pas de rechargement : le cache de l'écran Publier reste).
    await page.evaluate(() => {
      const router = (window as unknown as { next?: { router?: { push(href: string): void } } })
        .next?.router;
      if (router === undefined) throw new Error('Routeur indisponible.');
      router.push('/reglages/comptes-meta');
    });
    await expect(page.getByRole('combobox', { name: 'Compte actif', exact: true })).toBeVisible({
      timeout: 20_000,
    });
    await page.getByRole('combobox', { name: 'Compte actif', exact: true }).click();
    await expect(page.getByRole('option')).toHaveCount(2);
    await checkOpenList(page, 'preuve-liste-comptes', info, theme);
    // Seul « lyon » (act_100000000001) existe chez la fausse Meta : le bilan relancé range les comptes sur la liste de Meta.
    await page.getByRole('option', { name: /^lyon\b/ }).click();
    const first = accounts?.[0];
    await expect(
      page.getByText(new RegExp(`Compte vérifié : .+ \\(${first?.metaId ?? ''}\\)`)),
    ).toBeVisible({
      timeout: 30_000,
    });
    await checkScreen(page, 'preuve-bilan-compte-choisi', info, theme);

    await page.goBack();
    await expect(
      page.getByRole('heading', { level: 1, name: 'Publier ta campagne' }),
    ).toBeVisible();
    await expect(page.getByText(new RegExp(`\\(${first?.metaId ?? ''}\\)`))).toBeVisible();
    await expect(page.getByRole('button', { name: 'Publier la campagne' })).toBeEnabled();
    await checkScreen(page, 'preuve-publier-compte-choisi', info, theme);
    expect(errors).toEqual([]);
  });

  test(`compte changé pendant que Publier est ouvert : message avec le nouveau compte, second clic, une seule publication sur ce compte (${theme})`, async ({
    page,
  }, info) => {
    // Le refus 409 du premier clic est voulu : le navigateur le note dans la console.
    const errors = watchConsole(page, [{ text: /409/, url: /\/publish$/ }]);
    let workspace = '';
    let accounts: [Account, Account] | undefined;
    await reachPreview(page, theme, {
      beforeWizard: async (ws) => {
        workspace = ws;
        accounts = await twoLyons(ws, 'first');
      },
    });
    await openPublish(page);
    const [first, second] = accounts ?? [];
    if (first === undefined || second === undefined) throw new Error('Comptes absents.');
    await expect(page.getByText(`lyon (${first.metaId})`)).toBeVisible();

    // Le client choisit « Lyon » ailleurs pendant que l'écran reste ouvert.
    expect((await patchAccount(first.id, { is_active: false })).ok).toBe(true);
    expect((await patchAccount(second.id, { is_active: true })).ok).toBe(true);
    await clickPublish(page);
    await expect(page.getByText('Ton compte publicitaire a changé.')).toBeVisible();
    await expect(page.getByText(/maintenant\s+«\s*Lyon/)).toBeVisible();
    await expect(page.getByText(`Lyon (${second.metaId})`, { exact: true })).toBeVisible();
    expect((await campaignsOf(workspace)).map((c) => c.status)).toEqual(['draft']);
    await checkScreen(page, 'preuve-publier-compte-change', info, theme);

    await clickPublish(page);
    await expect(page.getByText('Ta campagne est envoyée à Meta')).toBeVisible({ timeout: 60_000 });
    expect(await campaignsOf(workspace)).toEqual([
      { status: 'in_review', ad_account_id: second.id },
    ]);
    expect(errors).toEqual([]);
  });
}
