// Parcours S25 « je garde mes Pages et mon équipe » (décisions du 28/12/2026) : le client d'un espace verrouillé prend une formule plus
// petite. FAUX SasPay, FAUSSE Meta (PUBEKA_FAKE_PROVIDERS), pile locale : aucun appel réel. Pilotage du faux : voir `choice-kit.ts`.
// Non prouvé ici (autre processus) : la pause des publicités des Pages quittées est faite par la tâche `campaign.lock-pause` ; la fausse Meta
// du serveur vit dans sa mémoire, le test ne peut pas lancer cette tâche contre elle. Cette pause est prouvée par
// `app/api/v1/billing/plan-choice.int.test.ts` (tâche lancée `inline`, Meta confirmant ou en échec, rejeu sans double effet).
import { expect, test, type Page } from '@playwright/test';
import { markTrialUsed, newOwner, addMember, setSubscription, watchConsole } from './billing-kit';
import {
  lastPayment,
  membersOf,
  pagesOf,
  payAndConfirm,
  seedLiveCampaign,
  seedPage,
  setAsideOldPayments,
  shoot,
  trapSaspayPage,
  verificationUrl,
} from './choice-kit';
import { createConfirmedUser, reachVisualStep, serviceRest, workspaceIdOf } from './support';

test.beforeAll(setAsideOldPayments);

test('TR-PLA-08, EC-CAMP-09, EC-TEAM-07 : espace verrouillé après Pro (3 Pages, 2 membres), Starter : Payer inactif sans choix, une Page et l’équipe confirmées, paiement, 1 Page active et 1 membre', async ({
  page,
  request,
}, info) => {
  const errors = watchConsole(page);
  // Adresses des réponses refusées : si une erreur de console apparaît, le message dit laquelle (la console du navigateur ne donne pas l'adresse).
  const refused: string[] = [];
  page.on('response', (response) => {
    if (response.status() >= 400)
      refused.push(`${String(response.status())} ${response.request().method()} ${response.url()}`);
  });
  await trapSaspayPage(page);
  const owner = await newOwner(page);
  await markTrialUsed(owner.user);
  const { workspaceId } = owner;

  // L'onglet qui vient de créer le compte reste ouvert sur le tableau de bord, dont les lectures (bandeau du haut, bandeau « Reprendre mes
  // pubs ») repartent d'elles-mêmes : si l'espace se verrouille pendant ce temps, le serveur les refuse (403) et le navigateur le note
  // dans la console. On quitte donc la page AVANT de verrouiller ; `/abonnement` s'ouvre ensuite déjà verrouillée, sans aucune de ces lectures.
  await page.goto('about:blank');

  // Espace verrouillé : Pro échu depuis 5 jours, 3 Pages actives (limite Pro), 2 membres (limite Pro), une publicité vivante par Page.
  await setSubscription(workspaceId, {
    plan: 'pro',
    status: 'active',
    startedDaysAgo: 35,
    endsInDays: -5,
  });
  const kept = await seedPage(workspaceId, 'Boutique Awa', true);
  const left = [
    await seedPage(workspaceId, 'Salon Awa', true),
    await seedPage(workspaceId, 'Atelier Awa', true),
  ];
  await addMember(workspaceId, await createConfirmedUser('Moussa'), 'editor');
  const keptCampaign = await seedLiveCampaign(workspaceId, kept.id, 'Pub Boutique');
  for (const leaving of left)
    await seedLiveCampaign(workspaceId, leaving.id, `Pub ${leaving.name}`);
  expect(await membersOf(workspaceId)).toHaveLength(2);

  await test.step('1. Starter : la fenêtre « Avant de payer » demande de choisir, [Payer] reste inactif', async () => {
    await page.goto('/abonnement');
    await expect(page.getByText('Ton abonnement est terminé')).toBeVisible({ timeout: 20_000 });
    await shoot(page, 'plan-choice-0-verrouille', info);
    await page.getByRole('button', { name: 'Payer Starter' }).click();
    const dialog = page.getByRole('dialog', { name: 'Avant de payer' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading', { name: 'Choisis ce que tu gardes' })).toBeVisible();
    await expect(
      dialog.getByText('Tu as 3 Pages actives. Cette formule en permet 1.'),
    ).toBeVisible();
    // Rien de présélectionné : aucune Page cochée, la case de l'équipe décochée, [Payer] inactif avec la raison écrite.
    await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0);
    await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(0);
    const pay = dialog.getByRole('button', { name: 'Payer', exact: true });
    await expect(pay).toBeDisabled();
    await expect(dialog.getByText('Fais ton choix ci-dessus pour pouvoir payer.')).toBeVisible();
    await shoot(page, 'plan-choice-1-avant-choix', info, { dialog: true });

    // Une Page seule : l'équipe reste à confirmer, [Payer] reste inactif.
    await dialog.getByRole('radio', { name: 'Boutique Awa' }).check();
    await expect(dialog.getByText('1 sur 1 choisie')).toBeVisible();
    await expect(pay).toBeDisabled();
    // Équipe : la formule ne garde que le propriétaire, la confirmation est exigée.
    await expect(dialog.getByText('Toi, propriétaire')).toBeVisible();
    await expect(dialog.getByText('Cette formule ne garde que toi dans l’équipe.')).toBeVisible();
    await dialog
      .getByRole('checkbox', { name: 'Je confirme : ces personnes perdent l’accès à cet espace.' })
      .check();
    await expect(pay).toBeEnabled();
    await expect(dialog.getByText('Fais ton choix ci-dessus pour pouvoir payer.')).toHaveCount(0);
    await shoot(page, 'plan-choice-2-choix-fait', info, { dialog: true });

    // Décocher la confirmation referme le paiement : le choix n'est jamais un effet d'une case oubliée.
    await dialog
      .getByRole('checkbox', { name: 'Je confirme : ces personnes perdent l’accès à cet espace.' })
      .uncheck();
    await expect(pay).toBeDisabled();
    await dialog
      .getByRole('checkbox', { name: 'Je confirme : ces personnes perdent l’accès à cet espace.' })
      .check();
    await expect(pay).toBeEnabled();
    await pay.click();
    await expect(page).toHaveURL(/^https:\/\/pay\.saspay\.test\//);
  });

  const payment = await lastPayment(workspaceId);
  expect(payment).toMatchObject({
    purpose: 'subscription',
    plan_code: 'starter',
    status: 'pending',
  });
  // Rien n'est appliqué avant le paiement confirmé.
  expect((await pagesOf(workspaceId)).filter((p) => p.active)).toHaveLength(3);
  expect(await membersOf(workspaceId)).toHaveLength(2);

  await test.step('2. le client a payé : page de vérification, choix appliqué', async () => {
    await payAndConfirm(request, workspaceId, payment);
    await page.goto(verificationUrl(payment));
    await expect(page.getByRole('heading', { level: 1, name: 'Paiement confirmé' })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByText('Tes Pages gardées sont actives.')).toBeVisible();
    await expect(
      page.getByText('Les personnes que tu n’as pas gardées n’ont plus accès à cet espace.'),
    ).toBeVisible();
    await expect(page.getByText('Il reste un choix à faire')).toHaveCount(0);
    await shoot(page, 'plan-choice-3-verification-appliquee', info);
  });

  // En base : une seule Page active (celle choisie), un seul membre (le propriétaire) ; les publicités des Pages quittées attendent la
  // tâche `campaign.lock-pause` (voir l'en-tête), celle de la Page gardée n'est jamais touchée.
  expect(await pagesOf(workspaceId)).toEqual([
    { name: 'Atelier Awa', active: false },
    { name: 'Boutique Awa', active: true },
    { name: 'Salon Awa', active: false },
  ]);
  expect(await membersOf(workspaceId)).toEqual([{ profile_id: owner.user.id, role: 'owner' }]);
  const keptRow = (await (
    await serviceRest(`campaigns?id=eq.${keptCampaign}&select=status`)
  ).json()) as { status: string }[];
  expect(keptRow).toEqual([{ status: 'active' }]);
  expect(await lastPayment(workspaceId)).toMatchObject({
    pages_outcome: 'applied',
    members_outcome: 'applied',
  });
  expect(errors, refused.join('\n')).toEqual([]);
});

/** L'onglet passe en arrière-plan (état « caché » du navigateur) : les relectures périodiques et au retour de focus se mettent en pause. */
async function hideTab(page: Page): Promise<void> {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

/** Le client revient sur l'onglet : l'état réel du navigateur reprend. */
async function showTab(page: Page): Promise<void> {
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'visibilityState');
    Reflect.deleteProperty(document, 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

test('TR-PLA-08, EC-CAMP-09 : paiement réussi avec un choix manquant, la page de vérification mène à l’écran des Pages et publier est refusé avec le même lien', async ({
  page,
  context,
  request,
}, info) => {
  // Les refus voulus (402 de la publication, 403 de l'estimation du coût tant que le choix manque) sont notés par le navigateur dans la
  // console : ce ne sont pas des erreurs de l'application. Adresses étroites, rien d'autre n'est toléré.
  const errors = watchConsole(page, [
    {
      text: /status of 40[23]/,
      url: /\/api\/v1\/workspaces\/[0-9a-f-]{36}\/campaigns\/[0-9a-f-]{36}\/(publish|estimate)$/,
    },
  ]);
  await context.route(/^https:\/\/pay\.saspay\.test\//, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Page SasPay (faux)</h1>' }),
  );
  const user = await reachVisualStep(page, 'light');
  await page.getByRole('button', { name: 'Garder ma photo' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Aperçu de ta pub' })).toBeVisible({
    timeout: 20_000,
  });
  await markTrialUsed(user);
  const workspaceId = await workspaceIdOf(user);
  // L'assistant garde son état dans la page : le paiement se fait dans un AUTRE onglet, l'aperçu reste ouvert ici.
  const billing = await context.newPage();
  const billingErrors = watchConsole(billing);
  // Comme dans un vrai navigateur, l'aperçu laissé dans un onglet d'arrière-plan n'est plus « visible » : il ne relit rien (les chiffres de
  // l'accueil sont relus toutes les 30 s) tant que le client n'y est pas revenu. Sans cela, Playwright le garde « visible » et son relevé
  // périodique tombe, une fois sur six environ, pendant que l'espace est verrouillé : refus légitime `403 workspace_locked`, noté dans la console.
  await hideTab(page);

  // Espace verrouillé (Pro échu) avec UNE seule Page active : Starter se paie sans rien choisir.
  await setSubscription(workspaceId, {
    plan: 'pro',
    status: 'active',
    startedDaysAgo: 35,
    endsInDays: -5,
  });
  await billing.goto('/abonnement');
  await billing.getByRole('button', { name: 'Payer Starter' }).click();
  const dialog = billing.getByRole('dialog', { name: 'Avant de payer' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Choisis ce que tu gardes' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Payer', exact: true }).click();
  await expect(billing).toHaveURL(/^https:\/\/pay\.saspay\.test\//);
  const payment = await lastPayment(workspaceId);

  // Pendant que le client est chez SasPay, deux Pages de plus deviennent actives (synchronisation Meta) : le choix manque à la confirmation.
  await seedPage(workspaceId, 'Salon Awa', true);
  await seedPage(workspaceId, 'Atelier Awa', true);
  await payAndConfirm(request, workspaceId, payment);

  await test.step('1. la page de vérification dit qu’il reste un choix et mène aux Pages', async () => {
    await billing.goto(verificationUrl(payment));
    await expect(billing.getByRole('heading', { level: 1, name: 'Paiement confirmé' })).toBeVisible(
      {
        timeout: 20_000,
      },
    );
    const alert = billing.getByRole('alert').filter({ hasText: 'Il reste un choix à faire' });
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('Tu as plus de Pages actives que ta formule n’en permet.');
    await expect(alert).toContainText(
      'tu ne peux ni publier, ni modifier, ni reprendre une publicité',
    );
    await expect(alert.getByRole('link', { name: 'Choisir mes Pages' })).toHaveAttribute(
      'href',
      '/reglages/pages',
    );
    await expect(billing.getByText('Tes Pages gardées sont actives.')).toHaveCount(0);
    await shoot(billing, 'plan-choice-4-verification-choix-manquant', info);
    expect(await lastPayment(workspaceId)).toMatchObject({
      status: 'succeeded',
      pages_outcome: 'choice_missing',
    });
    await alert.getByRole('link', { name: 'Choisir mes Pages' }).click();
    await expect(billing).toHaveURL(/\/reglages\/pages$/);
    await expect(billing.getByText('Tu as 3 Pages actives, ta formule en permet 1.')).toBeVisible({
      timeout: 20_000,
    });
    await expect(billing.getByRole('button', { name: 'Choisir mes Pages' })).toBeVisible();
    await shoot(billing, 'plan-choice-5-ecran-des-pages', info);
  });

  // L'onglet du paiement a fini son travail : on le ferme avant la suite (axe ouvre lui-même une page dans le contexte de l'aperçu).
  await billing.close();
  // Une page en arrière-plan ne peint plus : capture et axe y restent suspendus. L'aperçu repasse au premier plan.
  await page.bringToFront();
  await showTab(page);

  await test.step('2. publier est refusé, le brouillon est gardé, le lien mène aux Pages', async () => {
    await page.getByRole('button', { name: 'Continuer vers la publication' }).click();
    await page.getByRole('button', { name: 'Publier la campagne' }).click();
    const understood = page.getByRole('button', { name: 'J’ai compris' });
    const refused = page
      .getByRole('alert')
      .filter({ hasText: 'Choisis tes Pages avant de publier' });
    // On attend un ÉTAT certain (la confirmation OU le refus), puis on agit : jamais un test de visibilité juste après le clic.
    await expect(understood.or(refused)).toBeVisible({ timeout: 30_000 });
    if (await understood.isVisible()) await understood.click();
    await expect(refused).toBeVisible({ timeout: 30_000 });
    await expect(refused.getByRole('link')).toHaveAttribute('href', '/reglages/pages');
    await shoot(page, 'plan-choice-6-publier-refuse', info);
    const campaigns = (await (
      await serviceRest(`campaigns?workspace_id=eq.${workspaceId}&select=status`)
    ).json()) as { status: string }[];
    expect(campaigns.map((c) => c.status)).toEqual(['draft']);
    await refused.getByRole('link').click();
    await expect(page).toHaveURL(/\/reglages\/pages$/);
  });
  expect([...errors, ...billingErrors]).toEqual([]);
});
