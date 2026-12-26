// Mise en page stable (TR-PRF) : le solde de crédits arrive APRÈS l'affichage de l'écran « Nouveau visuel ». S'il agrandit
// l'en-tête, les cartes de choix descendent et l'appui en cours (appui puis relâchement) retombe à côté de la carte : le choix
// est perdu. Le test tient le solde en attente, appuie sur la carte, laisse le solde arriver, puis relâche.
import { expect, test, type Page } from '@playwright/test';
import { grantCredits, reachVisualStep, serviceRest, workspaceIdOf } from './support';
import {
  apiCall,
  controlTops,
  movedControls,
  open,
  seedVisuals,
  startRun,
  watchConsole,
  type Run,
} from './visuals-kit';

test('le solde qui arrive pendant un appui ne déplace pas les cartes : le choix est pris (TR-PRF)', async ({
  page,
}) => {
  const run = await startRun(page, { credits: 40 });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/credits/balance', async (route) => {
    await gate;
    await route.continue();
  });
  await open(run, '/visuels/nouveau');

  const card = page.getByText(/^(Un visuel sans photo|A visual without a photo)$/);
  await card.hover();
  await page.mouse.down();
  release();
  await expect(page.locator('p', { hasText: /^Crédits\s*40$/ })).toBeVisible();
  await page.mouse.up();

  await expect(
    page.getByRole('radio', { name: /Un visuel sans photo|A visual without a photo/ }),
  ).toBeChecked();
});

/** Retient les réponses d'une adresse jusqu'à l'appel de la fonction renvoyée. */
async function hold(page: Page, url: string | RegExp): Promise<() => void> {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(url, async (route) => {
    await gate;
    await route.continue();
  });
  return release;
}

test('la liste des modèles qui arrive ne fait descendre aucune commande déjà affichée (TR-PRF)', async ({
  page,
}) => {
  const run = await startRun(page, { credits: 40 });
  const release = await hold(page, /\/media-models\?/);
  await open(run, '/visuels/nouveau');
  await expect(page.getByText(/^Crédits\s*40$/)).toBeVisible();
  const before = await controlTops(page);
  expect(Object.keys(before).length).toBeGreaterThan(0);
  release();
  await expect(page.getByRole('radio', { name: /essai A\b/i })).toBeVisible();
  expect(movedControls(before, await controlTops(page))).toEqual([]);
  // La suite du formulaire est bien là une fois la liste chargée.
  await expect(page.getByText(/^(Textes à poser sur le visuel)$/)).toBeVisible();
});

test('le visuel déjà choisi qui arrive ne fait descendre aucun des autres choix de l’étape Visuel (TR-PRF)', async ({
  page,
}) => {
  const errors = watchConsole(page);
  const user = await reachVisualStep(page, 'light');
  const ws = await workspaceIdOf(user);
  const run: Run = { page, user, ws, theme: 'light', locale: 'fr', errors };
  await grantCredits(ws, 40);
  const [visualId] = await seedVisuals(run);
  const patched = await serviceRest(`campaigns?workspace_id=eq.${ws}`, {
    method: 'PATCH',
    body: JSON.stringify({ visual_id: visualId }),
  });
  expect(patched.ok).toBe(true);

  const release = await hold(page, new RegExp(`/visuals/${String(visualId)}$`));
  const photoRead = page.waitForResponse(/\/readiness$/);
  await page.reload();
  await photoRead;
  await expect(
    page.getByRole('heading', { level: 1, name: 'Choisis l’image de ta pub' }),
  ).toBeVisible();
  const before = await controlTops(page);
  release();
  await expect(page.getByRole('button', { name: 'Garder ma photo' })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Ton visuel', exact: false }).first(),
  ).toBeVisible();
  expect(movedControls(before, await controlTops(page))).toEqual([]);
});

test('pendant l’attente, un visuel ou le résumé qui arrive ne déplace aucun bouton déjà affiché (TR-PRF)', async ({
  page,
}) => {
  const run = await startRun(page, { credits: 40 });
  await seedVisuals(run);
  const jobs = (await (
    await serviceRest(`generation_jobs?workspace_id=eq.${run.ws}&select=id&limit=1`)
  ).json()) as { id: string }[];
  const generationId = jobs[0]?.id;
  const path = `/workspaces/${run.ws}/generations/${String(generationId)}`;
  const full = (await apiCall(page, 'GET', path)).json as {
    slots: { slot: number; state: string; visual_id: string | null }[];
    visuals: { id: string }[];
  };
  // La vraie réponse du serveur, rejouée étape par étape : seul l'état des visuels change.
  let current: unknown = null;
  const stage = (status: string, ready: number[], extra: object = {}): void => {
    const slots = full.slots.map((s, i) =>
      ready.includes(i)
        ? s
        : {
            ...s,
            state: status === 'partial' ? 'refused' : status === 'queued' ? 'waiting' : 'running',
            visual_id: null,
          },
    );
    const ids = slots.map((s) => s.visual_id);
    current = {
      ...full,
      ...extra,
      status,
      slots,
      visuals: full.visuals.filter((v) => ids.includes(v.id)),
    };
  };
  await page.route(`**${path}`, (route) => route.fulfill({ json: current }));

  stage('queued', [], { queue_position: 4, eta_seconds: 60 });
  await open(run, `/visuels/attente/${String(generationId)}`);
  const cancel = page.getByRole('button', { name: /^Annuler/ });
  await expect(cancel).toBeVisible();
  const queued = await controlTops(page);
  stage('queued', [], {
    queue_position: 4,
    eta_seconds: 180,
    fallback_offer: { model_id: 'fal:essai-a', display_name: 'Modèle d’essai A', credits: 6 },
  });
  await expect(page.getByRole('button', { name: /Modèle d’essai A/ })).toBeVisible();
  expect(movedControls(queued, await controlTops(page)), 'offre de secours').toEqual([]);

  stage('running', [2], { queue_position: null, eta_seconds: 10 });
  await expect(page.getByRole('link', { name: /visuel 3/i })).toBeVisible();
  const third = await controlTops(page);
  stage('running', [0, 2], { queue_position: null, eta_seconds: 5 });
  await expect(page.getByRole('link', { name: /visuel 1/i })).toBeVisible();
  expect(movedControls(third, await controlTops(page)), 'visuel 1 prêt').toEqual([]);

  stage('partial', [0, 2], { queue_position: null, eta_seconds: null, credits_refunded: 2 });
  await expect(page.getByText(/2 visuels sur 3 sont prêts\./)).toBeVisible();
  expect(movedControls(third, await controlTops(page)), 'résumé').toEqual([]);
});
