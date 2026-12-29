// Parcours S25 « Page perdue puis retrouvée » (EC-META-03, APPFLOW §2.1, décisions du 29/12/2026) : une Page active avec une publicité est
// retirée par Meta, grisée « Page perdue chez Meta », puis revient après une reconnexion : normale mais « Pas activée ». Le client l'active
// et relance sa publicité LUI-MÊME, rien n'est relancé tout seul. FAUSSE Meta, FAUSSE IA, faux SasPay, pile locale : aucun service réel.
//
// La perte et le retour passent par la VRAIE synchronisation (`syncMetaAssets`, par « Revérifier » ou par la reconnexion) : la fausse Meta ne
// rend jamais qu'UNE Page (`200000000001`). Le test choisit donc laquelle des Pages en base porte cet identifiant (`renderOnly`) : celle qui ne
// le porte plus « n'est plus rendue par Meta ». `pages.lost_at` n'est JAMAIS posé à la main ici ; c'est toujours le code du produit qui le pose
// ou l'efface. Seule la tâche planifiée `campaign.lock-pause` (mise en pause des publicités d'une Page inactive) ne tourne pas dans cette pile.
import { randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { markTrialUsed, newOwner, setSubscription, watchConsole } from './billing-kit';
import {
  rows,
  seedPage,
  setAsideOldPayments,
  shoot,
  trapSaspayPage,
  type SeededPage,
} from './choice-kit';
import { publishThroughWizard } from './published';
import {
  connectFakeMeta,
  overflowsHorizontally,
  reachPreview,
  serviceRest,
  waitForAnimations,
} from './support';

test.beforeAll(setAsideOldPayments);

/** Le seul identifiant de Page que la fausse Meta rend (`FakeMetaConnector.listPages`). */
const RENDERED_BY_FAKE_META = '200000000001';

interface PageRow {
  id: string;
  name: string;
  active: boolean;
  lost_at: string | null;
  meta_page_id: string;
}

const pageRows = (workspaceId: string) =>
  rows<PageRow>(
    `pages?workspace_id=eq.${workspaceId}&select=id,name,active,lost_at,meta_page_id&order=name.asc`,
  );

/** Les Pages sont repérées par leur identifiant, pas par leur nom : la synchronisation donne à la Page rendue le nom que Meta lui donne. */
async function flagsOf(workspaceId: string, id: string) {
  const row = (await pageRows(workspaceId)).find((p) => p.id === id);
  return { active: row?.active, lost: row === undefined ? undefined : row.lost_at !== null };
}

const stateOf = async (workspaceId: string, ids: { boutique: string; second: string }) => ({
  boutique: await flagsOf(workspaceId, ids.boutique),
  second: await flagsOf(workspaceId, ids.second),
  campaigns: await rows<{ id: string; status: string; pause_reason: string | null }>(
    `campaigns?workspace_id=eq.${workspaceId}&select=id,status,pause_reason&order=created_at.asc`,
  ),
});

async function patch(path: string, body: Record<string, unknown>): Promise<void> {
  const response = await serviceRest(path, { method: 'PATCH', body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${path} non modifié (${String(response.status)}).`);
}

/** La fausse Meta ne rend plus que cette Page : l'autre Page qui portait l'identifiant en reçoit un que Meta ne rend pas. */
async function renderOnly(workspaceId: string, pageId: string): Promise<void> {
  for (const row of await pageRows(workspaceId)) {
    if (row.meta_page_id === RENDERED_BY_FAKE_META && row.id !== pageId) {
      await patch(`pages?id=eq.${row.id}`, {
        meta_page_id: String(600_000_000_000 + randomInt(0, 99_999_999_999)),
      });
    }
  }
  await patch(`pages?id=eq.${pageId}`, { meta_page_id: RENDERED_BY_FAKE_META });
}

/** Une Page de plus, déjà « rendue » par la fausse Meta (la Page de la publication, elle, n'est plus rendue : elle va être perdue). */
async function seedSecondPage(workspaceId: string, name: string): Promise<SeededPage> {
  const created = await seedPage(workspaceId, name, true);
  await renderOnly(workspaceId, created.id);
  return created;
}

/**
 * La vraie synchronisation, lancée depuis UN AUTRE onglet : l'écran du client, resté ouvert, ne sait encore rien (Page perdue APRÈS le
 * chargement de l'écran). Même route que « Revérifier ».
 */
async function syncFromAnotherTab(page: Page, workspaceId: string): Promise<void> {
  const [connection] = await rows<{ id: string }>(
    `meta_connections?workspace_id=eq.${workspaceId}&select=id`,
  );
  const other = await page.context().newPage();
  await other.goto('/reglages/comptes-meta');
  const status = await other.evaluate(
    async ({ workspace, id }) =>
      (
        await fetch(`/api/v1/workspaces/${workspace}/meta/connections/${id}/health-check`, {
          method: 'POST',
        })
      ).status,
    { workspace: workspaceId, id: connection?.id ?? '' },
  );
  await other.close();
  expect(status).toBe(200);
}

/** La liste du menu ouverte, claire puis sombre : capture, pas de défilement horizontal, axe sans violation sur la liste (comme `menu-pages`). */
async function shootMenu(page: Page, name: string, info: { project: { name: string } }) {
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((value) => {
      for (const element of document.querySelectorAll('[data-theme]'))
        element.setAttribute('data-theme', value);
    }, theme);
    await waitForAnimations(page);
    expect(await overflowsHorizontally(page), `défilement horizontal : ${name}`).toBe(false);
    await page.screenshot({
      path: `../../test-results/captures/${name}-${info.project.name}-${theme}.png`,
    });
    const results = await new AxeBuilder({ page }).include('[role="menu"]').analyze();
    expect(
      results.violations.map((v) => `${v.id} : ${v.nodes[0]?.target.join(' ') ?? ''}`),
      `axe : ${name} (${theme})`,
    ).toEqual([]);
  }
  await page.evaluate(() => {
    for (const element of document.querySelectorAll('[data-theme]'))
      element.setAttribute('data-theme', 'light');
  });
}

const menu = (page: Page) =>
  page
    .getByRole('button', { name: /^Page affichée/ })
    .filter({ visible: true })
    .first();

test('EC-META-03 : Page perdue puis retrouvée : grisée partout, l’écran passe à une autre Page, la réactivation et la relance sont faites par le client', async ({
  page,
}, info) => {
  const errors = watchConsole(page);
  const campaign = await publishThroughWizard(page, 'light');
  const { workspaceId } = campaign;
  await setSubscription(workspaceId, {
    plan: 'pro',
    status: 'active',
    startedDaysAgo: 2,
    endsInDays: 28,
  });
  await patch(`campaigns?id=eq.${campaign.id}`, { status: 'active' });
  const [boutique] = await pageRows(workspaceId);
  if (boutique === undefined) throw new Error('Page de la publication introuvable.');
  await patch(`pages?id=eq.${boutique.id}`, { name: 'Boutique Awa' });
  const salon = await seedSecondPage(workspaceId, 'Salon Awa');
  const ids = { boutique: boutique.id, second: salon.id };
  const stateNow = () => stateOf(workspaceId, ids);
  expect(await stateNow()).toEqual({
    boutique: { active: true, lost: false },
    second: { active: true, lost: false },
    campaigns: [{ id: campaign.id, status: 'active', pause_reason: null }],
  });

  await test.step('A4. changer de Page dans le menu : rien n’est mis en pause, rien n’est activé', async () => {
    await page.goto('/');
    await expect(menu(page)).toContainText('Boutique Awa', { timeout: 20_000 });
    const before = await stateNow();
    await menu(page).click();
    await page.getByRole('menuitemradio', { name: 'Salon Awa' }).click();
    await expect(menu(page)).toContainText('Salon Awa');
    await expect(page.getByText('Aucune campagne pour « Salon Awa »')).toBeVisible();
    expect(await stateNow()).toEqual(before);
    await menu(page).click();
    await page.getByRole('menuitemradio', { name: 'Boutique Awa' }).click();
    await expect(menu(page)).toContainText('Boutique Awa');
    expect(await stateNow()).toEqual(before);
  });

  await test.step('A1. Meta ne rend plus « Boutique Awa » : la synchronisation la marque perdue, grisée dans les réglages et le menu', async () => {
    await renderOnly(workspaceId, salon.id);
    await page.goto('/reglages/comptes-meta');
    await page.getByRole('button', { name: 'Revérifier' }).click();
    await expect(page.getByRole('button', { name: 'Revérifier' })).toBeEnabled({
      timeout: 30_000,
    });
    await expect
      .poll(async () => (await pageRows(workspaceId)).find((p) => p.id === boutique.id)?.lost_at)
      .not.toBeNull();
    expect(await stateNow()).toEqual({
      boutique: { active: false, lost: true },
      second: { active: true, lost: false },
      // La publicité n'est pas touchée par la synchronisation : seule la tâche planifiée la met en pause (absente de cette pile ; prouvée par pause-workspace.test.ts).
      campaigns: [{ id: campaign.id, status: 'active', pause_reason: null }],
    });

    await page.goto('/reglages/pages');
    await expect(page.getByRole('button', { name: 'Changer de Page active' })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByText('Page perdue chez Meta').first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Reconnecter Meta' })).toBeVisible();
    await shoot(page, 'perdue-1-reglages', info);

    await page.getByRole('button', { name: 'Changer de Page active' }).click();
    const dialog = page.getByRole('dialog', { name: 'Changer de Page active' });
    await expect(dialog.getByRole('checkbox', { name: /Boutique Awa/ })).toBeDisabled();
    await expect(dialog.getByText('Page perdue chez Meta')).toBeVisible();
    await shoot(page, 'perdue-2-fenetre', info, { dialog: true });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await page.goto('/');
    await expect(menu(page)).toContainText('Page de test', { timeout: 20_000 });
    await menu(page).click();
    const lost = page.getByRole('menuitemradio', { name: /Boutique Awa.*Page perdue chez Meta/ });
    await expect(lost).toHaveAttribute('aria-disabled', 'true');
    await shootMenu(page, 'perdue-3-menu', info);
    await lost.click({ force: true });
    // Le clic sur la Page grisée ne change rien : la liste reste ouverte, la Page rendue reste cochée.
    await expect(page.getByRole('menuitemradio', { name: /^Page de test/ })).toBeChecked();
    expect((await stateNow()).boutique).toEqual({ active: false, lost: true });
    await page.keyboard.press('Escape');
    await expect(menu(page)).toContainText('Page de test');
  });

  await test.step('la publicité reste vivante pendant la perte : le client la met lui-même en pause (permis)', async () => {
    await page.goto(`/campagnes/${campaign.id}`);
    await page.getByRole('button', { name: 'Mettre en pause' }).click();
    await expect(page.getByRole('button', { name: 'Reprendre', exact: true })).toBeVisible({
      timeout: 30_000,
    });
    expect((await stateNow()).campaigns[0]?.status).toBe('paused');
  });

  await test.step('A2. « Reconnecter Meta » : la Page revient, normale mais « Pas activée » ; rien n’est relancé tout seul', async () => {
    // Meta rend de nouveau « Boutique Awa » (et plus « Salon Awa »), la connexion a expiré : le client reconnecte.
    await renderOnly(workspaceId, boutique.id);
    await patch(`meta_connections?workspace_id=eq.${workspaceId}`, {
      status: 'expired',
      expires_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    });
    await page.route('https://fake-meta.test/**', (route) => {
      const url = new URL(route.request().url());
      const back = new URL(url.searchParams.get('redirect_uri') ?? '');
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      back.searchParams.set('code', 'code-de-test');
      return route.fulfill({ status: 302, headers: { location: back.toString() } });
    });
    await page.goto('/reglages/pages');
    await page.getByRole('link', { name: 'Reconnecter Meta' }).click();
    await expect(page).toHaveURL(/\/reglages\/comptes-meta/);
    await expect(
      page.getByRole('alert').filter({ hasText: 'Ta connexion Meta a expiré' }),
    ).toBeVisible({
      timeout: 20_000,
    });
    // Au retour, l'écran relance seul un bilan de santé : c'est une SECONDE synchronisation. On attend sa fin avant de lire la base.
    const autoCheck = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && response.url().endsWith('/health-check'),
    );
    await page.getByRole('button', { name: /^Reconnecter/ }).click();
    await expect(page.getByText('Ton compte Meta est connecté.')).toBeVisible({ timeout: 30_000 });
    expect((await autoCheck).status()).toBe(200);

    const after = await stateNow();
    // Retrouvée : normale mais pas activée, après la reconnexion ET après le bilan qui la suit. Rien n'est posé ici.
    expect(after.boutique).toEqual({ active: false, lost: false });
    expect(after.second).toEqual({ active: false, lost: true });
    // Rien n'est relancé tout seul : la publicité du client reste en pause.
    expect(after.campaigns).toEqual([{ id: campaign.id, status: 'paused', pause_reason: null }]);

    await page.goto('/reglages/pages');
    await expect(page.getByRole('button', { name: 'Changer de Page active' })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByText('Pas activée').first()).toBeVisible();
    await shoot(page, 'perdue-4-retrouvee', info);
  });

  await test.step('le client active lui-même « Boutique Awa » par « Changer de Page active » ; sa publicité reste en pause', async () => {
    await page.getByRole('button', { name: 'Changer de Page active' }).click();
    const dialog = page.getByRole('dialog', { name: 'Changer de Page active' });
    await dialog
      .getByRole('checkbox', { name: /Page de test/, disabled: false, checked: false })
      .check();
    await shoot(page, 'perdue-5-activer', info, { dialog: true });
    await dialog.getByRole('button', { name: 'Confirmer le changement' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(
      page.getByRole('status').filter({ hasText: 'Tes Pages actives sont à jour.' }),
    ).toBeVisible({ timeout: 30_000 });
    expect(await stateNow()).toEqual({
      boutique: { active: true, lost: false },
      second: { active: false, lost: true },
      campaigns: [{ id: campaign.id, status: 'paused', pause_reason: null }],
    });
  });

  await test.step('puis il relance sa publicité lui-même', async () => {
    await page.goto(`/campagnes/${campaign.id}`);
    await page.getByRole('button', { name: 'Reprendre', exact: true }).click();
    const confirm = page.getByRole('dialog');
    await expect(confirm).toBeVisible();
    await shoot(page, 'perdue-6-reprendre', info, { dialog: true });
    await confirm.getByRole('button', { name: 'Reprendre', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Mettre en pause' })).toBeVisible({
      timeout: 30_000,
    });
    expect((await stateNow()).campaigns[0]?.status).not.toBe('paused');
  });

  expect(errors).toEqual([]);
});

// ---- 409 `page_lost` : la Page est perdue APRÈS le chargement de l'écran ------------------------------------------------------------

const LOST_MESSAGE = /n’est plus accessible chez Meta/;

/** Une Page de la base devient « non rendue par Meta », puis la VRAIE synchronisation (autre onglet) la marque perdue. */
async function loseThroughSync(page: Page, workspaceId: string, pageId: string): Promise<void> {
  await patch(`pages?id=eq.${pageId}`, {
    meta_page_id: String(700_000_000_000 + randomInt(0, 99_999_999_999)),
  });
  await syncFromAnotherTab(page, workspaceId);
  expect((await pageRows(workspaceId)).find((p) => p.id === pageId)?.lost_at).not.toBeNull();
}

const pagesReads = (page: Page) => {
  const seen: string[] = [];
  page.on('request', (request) => {
    if (
      request.method() === 'GET' &&
      /\/workspaces\/[^/]+\/pages$/.test(new URL(request.url()).pathname)
    )
      seen.push(request.url());
  });
  return seen;
};

/** Message clair + lien « Reconnecter Meta » vers la connexion ; les Pages sont relues (lecture après le refus) et la Page est grisée au menu. */
async function expectLostRefusal(
  page: Page,
  readsBefore: number,
  reads: string[],
  info: { project: { name: string } },
  name: string,
) {
  const alert = page.getByRole('alert').filter({ hasText: LOST_MESSAGE });
  await expect(alert).toBeVisible({ timeout: 30_000 });
  await expect(alert.getByRole('link', { name: 'Reconnecter Meta' })).toHaveAttribute(
    'href',
    '/reglages/comptes-meta',
  );
  await expect
    .poll(() => reads.length, { message: 'Pages relues après le refus' })
    .toBeGreaterThan(readsBefore);
  await shoot(page, name, info);
}

test('EC-META-03 : publier une Page perdue après le chargement de l’aperçu : 409 clair, Pages relues, rien de publié', async ({
  page,
}, info) => {
  const errors = watchConsole(page, [
    { text: /status of 409/, url: /\/campaigns\/[0-9a-f-]{36}\/publish$/ },
  ]);
  let workspaceId = '';
  await reachPreview(page, 'light', {
    beforeWizard: (id) => {
      workspaceId = id;
      return Promise.resolve();
    },
  });
  const [wizardPage] = await pageRows(workspaceId);
  await page.getByRole('button', { name: 'Continuer vers la publication' }).click();
  await expect(page.getByRole('button', { name: 'Publier la campagne' })).toBeVisible();
  const reads = pagesReads(page);
  const before = reads.length;

  await loseThroughSync(page, workspaceId, wizardPage?.id ?? '');
  await page.getByRole('button', { name: 'Publier la campagne' }).click();
  await page.getByRole('button', { name: 'J’ai compris' }).click();

  await expectLostRefusal(page, before, reads, info, 'perdue-7-publier');
  // La préparation est relue tout de suite : la ligne « Page » dit « Page perdue chez Meta » (jamais « Prêt »), le lien mène à la connexion,
  // et « Publier la campagne » est bloqué.
  const pageRow = page.getByRole('listitem').filter({ hasText: /^Page/ });
  await expect(pageRow).toContainText('Page perdue chez Meta');
  await expect(pageRow).not.toContainText('Prêt');
  await expect(pageRow.getByRole('link', { name: 'Reconnecter Meta' })).toHaveAttribute(
    'href',
    '/reglages/comptes-meta',
  );
  await expect(page.getByRole('button', { name: 'Publier la campagne' })).toBeDisabled();
  // Rien n'est parti chez Meta : le brouillon reste un brouillon, sans identifiant de campagne Meta.
  expect(
    await rows(`campaigns?workspace_id=eq.${workspaceId}&select=status,meta_campaign_id`),
  ).toEqual([{ status: 'draft', meta_campaign_id: null }]);
  expect(errors).toEqual([]);
});

test('EC-META-03 : modifier une publicité dont la Page est perdue après le chargement : 409 clair, rien modifié', async ({
  page,
}, info) => {
  const errors = watchConsole(page, [
    { text: /status of 409/, url: /\/campaigns\/[0-9a-f-]{36}\/update$/ },
  ]);
  const campaign = await publishThroughWizard(page, 'light');
  const { workspaceId } = campaign;
  const [wizardPage] = await pageRows(workspaceId);
  const before = await rows<{ status: string; copy: { headline?: string } }>(
    `campaigns?id=eq.${campaign.id}&select=status,copy`,
  );
  await page.goto(`/campagnes/${campaign.id}?onglet=settings`);
  await page.getByRole('button', { name: 'Modifier', exact: true }).click();
  const form = page.getByRole('form', { name: 'Modifier la publicité' });
  await form.getByLabel('Titre').fill('Un titre qui ne partira pas');
  await form.getByRole('button', { name: 'Enregistrer' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'Envoyer à Meta' })).toBeVisible();
  const reads = pagesReads(page);
  const readsBefore = reads.length;

  await loseThroughSync(page, workspaceId, wizardPage?.id ?? '');
  await dialog.getByRole('button', { name: 'Envoyer à Meta' }).click();

  await expectLostRefusal(page, readsBefore, reads, info, 'perdue-8-modifier');
  expect(await rows(`campaigns?id=eq.${campaign.id}&select=status,copy`)).toEqual(before);
  expect(errors).toEqual([]);
});

test('EC-META-03 : reprendre une publicité dont la Page est perdue après le chargement : 409 clair, elle reste en pause', async ({
  page,
}, info) => {
  const errors = watchConsole(page, [
    { text: /status of 409/, url: /\/campaigns\/[0-9a-f-]{36}\/resume$/ },
  ]);
  const campaign = await publishThroughWizard(page, 'light');
  const { workspaceId } = campaign;
  const [wizardPage] = await pageRows(workspaceId);
  await page.goto(`/campagnes/${campaign.id}`);
  await page.getByRole('button', { name: 'Mettre en pause' }).click();
  const resume = page.getByRole('button', { name: 'Reprendre', exact: true });
  await expect(resume).toBeVisible({ timeout: 30_000 });
  const reads = pagesReads(page);
  const readsBefore = reads.length;

  await loseThroughSync(page, workspaceId, wizardPage?.id ?? '');
  await resume.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Reprendre', exact: true }).click();

  await expectLostRefusal(page, readsBefore, reads, info, 'perdue-9-reprendre');
  expect(await rows(`campaigns?id=eq.${campaign.id}&select=status`)).toEqual([
    { status: 'paused' },
  ]);
  expect(errors).toEqual([]);
});

test('EC-META-03 : payer avec une Page gardée perdue après l’ouverture de la fenêtre : 409 clair, liste relue dans la fenêtre, puis un nouveau clic crée un seul paiement', async ({
  page,
}, info) => {
  const errors = watchConsole(page, [
    { text: /status of 409/, url: /\/workspaces\/[0-9a-f-]{36}\/checkout$/ },
  ]);
  await trapSaspayPage(page);
  const owner = await newOwner(page);
  await markTrialUsed(owner.user);
  const { workspaceId } = owner;
  // La connexion à la fausse Meta rend une Page ; une seconde Page, que Meta ne rend pas, sera celle que le client garde.
  await connectFakeMeta(page, owner.user);
  const gone = await seedPage(workspaceId, 'Salon Awa', true);
  await page.goto('about:blank');
  const locked = {
    plan: 'pro',
    status: 'active',
    startedDaysAgo: 35,
    endsInDays: -5,
  } as const;
  await setSubscription(workspaceId, locked);

  await page.goto('/abonnement');
  await expect(page.getByText('Ton abonnement est terminé')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Payer Starter' }).click();
  const dialog = page.getByRole('dialog', { name: 'Avant de payer' });
  await expect(dialog.getByRole('heading', { name: 'Choisis ce que tu gardes' })).toBeVisible();
  await dialog.getByRole('radio', { name: 'Salon Awa' }).check();
  const pay = dialog.getByRole('button', { name: 'Payer', exact: true });
  await expect(pay).toBeEnabled();

  // La synchronisation exige un espace modifiable : l'espace est rouvert le temps de la lecture de Meta, puis reverrouillé AVANT le clic.
  await setSubscription(workspaceId, { ...locked, endsInDays: 20 });
  await loseThroughSync(page, workspaceId, gone.id);
  await setSubscription(workspaceId, locked);

  await pay.click();
  const refusal = dialog
    .getByRole('alert')
    .filter({ hasText: /Une des Pages n’est plus accessible chez Meta/ });
  await expect(refusal).toBeVisible({ timeout: 30_000 });
  // La fenêtre reste ouverte : la liste est relue sur place. Le message a le focus (annoncé), « Payer » est toujours là.
  await expect(pay).toBeVisible();
  await expect(refusal).toBeFocused();
  // Aucun paiement, aucune session SasPay : la ligne n'existe pas.
  expect(await rows(`payments?workspace_id=eq.${workspaceId}&select=id`)).toEqual([]);
  await expect(page).not.toHaveURL(/pay\.saspay\.test/);
  // La Page perdue ne compte plus : il ne reste qu'une Page vivante pour une formule d'une Page, le choix disparaît et [Payer] redevient possible.
  await expect(dialog.getByRole('heading', { name: 'Choisis ce que tu gardes' })).toHaveCount(0, {
    timeout: 20_000,
  });
  await expect(pay).toBeEnabled();
  await shoot(page, 'perdue-10-payer', info, { dialog: true });
  // Un nouveau clic est une NOUVELLE demande, sans fermer : un seul paiement est créé et le navigateur part chez SasPay.
  await pay.click();
  await expect(page).toHaveURL(/pay\.saspay\.test/, { timeout: 30_000 });
  expect(await rows(`payments?workspace_id=eq.${workspaceId}&select=id`)).toHaveLength(1);
  expect(errors).toEqual([]);
});
