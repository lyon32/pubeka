// Aides des parcours des visuels (S23) : compte prêt, génération lancée par l'écran, contrôle d'un écran (défilement horizontal,
// accessibilité, console) et captures facultatives. Aucun service payant : modèles d'ESSAI et faux fournisseur (support.ts).
import { mkdirSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { watchRouterFetchNoise } from './router-fetch-noise';
import {
  axeAnalyze,
  createConfirmedUser,
  grantCredits,
  overflowsHorizontally,
  patchMe,
  serviceRest,
  openSession,
  workspaceIdOf,
  type TestUser,
} from './support';

/** Image 1×1 valide : suffit pour les envois de photo (le fournisseur est faux). */
export const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

export type Theme = 'light' | 'dark';
export type Locale = 'fr' | 'en';

/** Dossier des captures (hors dépôt) ; absent : on ne capture pas, on contrôle seulement. */
const CAPTURES = process.env.S23_CAPTURES_DIR;

export interface Run {
  page: Page;
  user: TestUser;
  ws: string;
  theme: Theme;
  locale: Locale;
  /** Erreurs de console et de page vues depuis le départ. */
  errors: string[];
}

/**
 * Ligne écrite quand le script de Cloudflare (`api.js`, `iframe.contentWindow.postMessage(message, origine)`) parle à son propre cadre
 * pas encore chargé ou déjà fermé. Chromium l'attribue à `challenges.cloudflare.com/turnstile` ; notre code n'appelle pas `postMessage`.
 * Si l'anti-robot échouait vraiment, la connexion du parcours échouerait. Seul ce message, de cette origine vers notre page, est écarté.
 * Firefox le préfixe de « [JavaScript Error: " » et emploie des apostrophes courbes.
 */
const TURNSTILE_FRAME_LINE =
  /^(?:\[JavaScript Error: ")?Failed to execute ['‘]postMessage['’] on ['‘]DOMWindow['’]: The target origin provided \(['‘]https:\/\/challenges\.cloudflare\.com['’]\) does not match the recipient window['’]s origin \(['‘]http:\/\/app\.localhost:5173['’]\)/;

/** Erreurs de console et de page vues depuis maintenant (tableau rempli au fil des événements). */
export function watchConsole(page: Page): string[] {
  const errors: string[] = [];
  const noise = watchRouterFetchNoise(page);
  page.on('console', (message) => {
    const url = message.location().url;
    if (
      message.type() === 'error' &&
      !TURNSTILE_FRAME_LINE.test(message.text()) &&
      !noise.consoleError(message)
    )
      errors.push(`console: ${message.text().slice(0, 160)} @ ${url.slice(0, 120)}`);
  });
  page.on('pageerror', (error) => {
    if (noise.pageError(error)) return;
    errors.push(`page: ${error.message.slice(0, 200)}`);
  });
  return errors;
}

/**
 * Les réponses 410 (Gone) reçues pour un visuel supprimé, relevées au niveau du RÉSEAU : c'est la preuve du 410. La ligne de
 * console « 410 (Gone) » n'est écrite que par Chromium (Firefox et WebKit se taisent) : `allowGoneLine` l'écarte si elle est là.
 */
export function watchGone(page: Page): string[] {
  const urls: string[] = [];
  page.on('response', (response) => {
    if (response.status() === 410 && /\/visuals\/[0-9a-f-]{36}$/.test(response.url()))
      urls.push(response.url());
  });
  return urls;
}

/** Retire de `errors` la seule ligne de console « 410 (Gone) » d'un visuel, quand le navigateur l'écrit. */
export function allowGoneLine(errors: string[]): void {
  const rest = errors.filter((e) => !/410 \(Gone\).*\/visuals\//.test(e));
  errors.splice(0, errors.length, ...rest);
}

/**
 * Budget mensuel des fournisseurs (15 $ par défaut) levé pour la base d'ESSAI : les parcours enchaînent des centaines de
 * générations factices qui compteraient chacune au budget, et la création répondrait 503 « budget_reached » en cours de suite.
 */
export async function liftProviderBudgets(): Promise<void> {
  const lifted = await serviceRest('media_providers?code=in.(fal,higgsfield,byteplus)', {
    method: 'PATCH',
    body: JSON.stringify({ monthly_budget_usd: 100000 }),
  });
  expect(lifted.ok).toBe(true);
}

/** Compte neuf, connecté, avec ses crédits, son thème et sa langue. `role` : rôle de l'unique membre (par défaut propriétaire). */
export async function startRun(
  page: Page,
  options: { credits?: number; theme?: Theme; locale?: Locale; role?: 'viewer' | 'editor' } = {},
): Promise<Run> {
  await liftProviderBudgets();
  const errors = watchConsole(page);
  const theme = options.theme ?? 'light';
  const locale = options.locale ?? 'fr';
  const user = await createConfirmedUser('Awa');
  await openSession(page, user);
  const ws = await workspaceIdOf(user);
  if ((options.credits ?? 40) > 0) await grantCredits(ws, options.credits ?? 40);
  await patchMe(page, { theme, ui_language: locale });
  if (options.role !== undefined) {
    const changed = await serviceRest(`workspace_members?workspace_id=eq.${ws}`, {
      method: 'PATCH',
      body: JSON.stringify({ role: options.role }),
    });
    expect(changed.ok).toBe(true);
  }
  return { page, user, ws, theme, locale, errors };
}

/** Chaque texte de l'écran vient d'une langue : tableau FR / EN d'un même libellé. */
export function pick<T>(run: Run, fr: T, en: T): T {
  return run.locale === 'fr' ? fr : en;
}

/** Page ouverte avec le thème attendu appliqué. */
export async function open(run: Run, path: string): Promise<void> {
  await run.page.goto(path);
  await expect(run.page.locator('html')).toHaveAttribute('data-theme', run.theme);
}

/**
 * Contrôle d'un écran STABLE : pas de défilement horizontal, axe sans violation, console sans erreur ; capture si
 * `S23_CAPTURES_DIR` est donné. À appeler quand l'état à montrer est déjà visible.
 */
export async function checkScreen(run: Run, name: string): Promise<void> {
  const { page } = run;
  expect(await overflowsHorizontally(page), `défilement horizontal : ${name}`).toBe(false);
  const result = await axeAnalyze(page);
  expect(
    result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`),
    `axe : ${name}`,
  ).toEqual([]);
  expect(run.errors, `console : ${name}`).toEqual([]);
  if (CAPTURES !== undefined) {
    mkdirSync(CAPTURES, { recursive: true });
    const width = String(page.viewportSize()?.width ?? 0);
    await page.screenshot({
      path: `${CAPTURES}/${name}-${width}-${run.theme}-${run.locale}.png`,
      fullPage: true,
    });
  }
}

export const SCREEN_TEXT = {
  fr: { create: 'Générer 3 visuels' },
  en: { create: 'Generate 3 visuals' },
} as const;

/** Ouvre « Nouveau visuel », choisit « Un visuel sans photo » et le modèle d'essai (lettre A à E), sans lancer. */
export async function chooseTestModel(
  run: Run,
  letter: 'A' | 'B' | 'C' | 'D' | 'E' | 'F',
): Promise<void> {
  await open(run, '/visuels/nouveau');
  // La case est masquée (sr-only) : on clique son texte, comme la personne, puis on vérifie qu'elle est cochée.
  await run.page.getByText(/^(Un visuel sans photo|A visual without a photo)$/).click();
  await expect(
    run.page.getByRole('radio', { name: /Un visuel sans photo|A visual without a photo/ }),
  ).toBeChecked();
  // Les modèles se chargent, puis seuls les 3 premiers sont montrés : D et E demandent « Voir tous les modèles ».
  await expect(run.page.getByRole('radio', { name: /essai A\b|test A\b/i })).toBeVisible();
  const wanted = run.page.getByRole('radio', {
    name: new RegExp(`essai ${letter}\\b|test ${letter}\\b`, 'i'),
  });
  if ((await wanted.count()) === 0)
    await run.page
      .getByRole('button', { name: /^(Voir tous les modèles|See all models)$/ })
      .click();
  await wanted.check();
}

/** Lance la génération et attend l'écran de suivi ; renvoie l'identifiant de la génération. */
export async function submitGeneration(run: Run): Promise<string> {
  await run.page.getByRole('button', { name: /^(Générer 3 visuels|Generate 3 visuals)/ }).click();
  await run.page.waitForURL(/\/visuels\/attente\/[0-9a-f-]{36}/);
  const match = /\/visuels\/attente\/([0-9a-f-]{36})/.exec(run.page.url());
  const id = match?.[1];
  if (id === undefined) throw new Error('Identifiant de génération absent.');
  return id;
}

/** Crée une génération de 3 visuels par l'écran, avec le modèle d'essai demandé. */
export async function generateWith(
  run: Run,
  letter: 'A' | 'B' | 'C' | 'D' | 'E' | 'F',
): Promise<string> {
  await chooseTestModel(run, letter);
  return submitGeneration(run);
}

/** Ouvre « Textes à poser sur le visuel » (section repliée) et remplit le titre et le prix. */
export async function fillCopy(run: Run, headline: string, price: string): Promise<void> {
  await run.page.getByText(/^(Textes à poser sur le visuel|Text to put on the visual)$/).click();
  await run.page.getByLabel(/^(Titre|Headline|Title)$/).fill(headline);
  await run.page.getByLabel(/^(Prix|Price)$/).fill(price);
}

/** Appel de l'API de l'application avec la session du navigateur (comme `patchMe`). */
export async function apiCall(
  page: Page,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  return page.evaluate(
    async ([m, p, b]) => {
      const response = await fetch(`/api/v1${p}`, {
        method: m,
        headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
        body: b === null ? null : JSON.stringify(b),
      });
      return {
        status: response.status,
        json: (await response.json().catch(() => null)) as unknown,
      };
    },
    [method, path, body ?? null] as const,
  );
}

/**
 * Crée par l'API 3 visuels (modèle d'essai) et attend qu'ils soient prêts : met en place l'atelier sans repasser par l'écran
 * de création (déjà prouvé par P3). Renvoie les identifiants des visuels prêts.
 */
export async function seedVisuals(
  run: Run,
  options: { model?: string; copy?: Record<string, string> } = {},
): Promise<string[]> {
  const created = await apiCall(run.page, 'POST', `/workspaces/${run.ws}/generations`, {
    capability: 'c1_text_to_image',
    model_id: options.model ?? 'fal:essai-a',
    level: 'standard',
    count: 3,
    format: '4:5',
    ...(options.copy === undefined ? {} : { copy: options.copy }),
  });
  expect(created.status, JSON.stringify(created.json).slice(0, 300)).toBeLessThan(300);
  const id = (created.json as { id: string }).id;
  let ids: string[] = [];
  await expect
    .poll(
      async () => {
        const got = await apiCall(run.page, 'GET', `/workspaces/${run.ws}/generations/${id}`);
        const body = got.json as { status: string; visuals?: { id: string; status: string }[] };
        ids = (body.visuals ?? []).filter((v) => v.status === 'ready').map((v) => v.id);
        return body.status;
      },
      { timeout: 60_000 },
    )
    .toMatch(/completed|partial/);
  return ids;
}

/**
 * Hauteur dans la page de chaque commande visible et active (`main`), par nom : deux relevés comparés disent si une commande a bougé
 * sous le doigt pendant qu'une réponse du serveur arrivait. Les commandes masquées ou désactivées ne peuvent pas perdre d'appui.
 */
export async function controlTops(page: Page): Promise<Record<string, number>> {
  return page.evaluate(() => {
    const tops: Record<string, number> = {};
    for (const el of document.querySelectorAll<HTMLElement>(
      'main button, main a[href], main label, main summary',
    )) {
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0 || el.matches(':disabled')) continue;
      // La barre du bas est fixée à l'écran : elle ne suit pas la page.
      if (el.closest('aside') !== null) continue;
      // Même nom dans plusieurs cases (« Choisir ») : la place de la case les distingue.
      const item = el.closest('li');
      const rank =
        item === null
          ? ''
          : `[${String([...(item.parentElement?.children ?? [])].indexOf(item) + 1)}] `;
      const name = rank + (el.getAttribute('aria-label') ?? el.textContent).trim().slice(0, 60);
      tops[name] ??= Math.round(box.top + window.scrollY);
    }
    return tops;
  });
}

/** Commandes présentes dans les deux relevés et qui ont bougé de plus d'un pixel. */
export function movedControls(
  before: Record<string, number>,
  after: Record<string, number>,
): string[] {
  return Object.entries(before).flatMap(([name, top]) => {
    const now = after[name];
    return now === undefined || Math.abs(now - top) <= 1
      ? []
      : [`${name} : ${String(top)} → ${String(now)}`];
  });
}
