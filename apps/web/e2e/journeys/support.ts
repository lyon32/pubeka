// Aides des parcours : création d'un compte de test par l'API d'administration de la pile
// Supabase LOCALE (jamais un vrai service, TESTING §1), connexion par l'écran, mesure du
// défilement horizontal.
import { deflateSync } from 'node:zlib';
import AxeBuilder from '@axe-core/playwright';
import { createServerClient } from '@supabase/ssr';
import { z } from 'zod';
import { expect, type Page } from '@playwright/test';

const LOCAL_SUPABASE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '')
    throw new Error(`Variable ${name} absente (pnpm ci:env).`);
  return value;
}

export interface TestUser {
  id: string;
  email: string;
  password: string;
}

/** Compte confirmé, créé sur la pile locale ; refuse toute autre adresse Supabase. */
/** `onboarded` : pays déjà choisi, donc pas de redirection vers la première configuration. */
export async function createConfirmedUser(
  firstName: string,
  options: { onboarded?: boolean } = {},
): Promise<TestUser> {
  const url = requireEnv('NEXT_PUBLIC_SUPABASE_URL');
  if (!LOCAL_SUPABASE.test(url))
    throw new Error('Les parcours ne créent des comptes que sur la pile locale.');
  const secret = requireEnv('SUPABASE_SECRET_KEY');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const user: TestUser = {
    id: '',
    email: `e2e-${suffix}@example.test`,
    password: `Pw-${suffix}-${Math.random().toString(36).slice(2)}`,
  };
  const response = await fetch(`${url}/auth/v1/admin/users`, {
    method: 'POST',
    headers: {
      apikey: secret,
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      email: user.email,
      password: user.password,
      email_confirm: true,
      user_metadata: { first_name: firstName },
    }),
  });
  if (!response.ok)
    throw new Error(`Création du compte de test refusée (${String(response.status)}).`);
  const created = (await response.json()) as { id: string };
  user.id = created.id;
  if (options.onboarded ?? true) {
    const profile = await fetch(`${url}/rest/v1/profiles?id=eq.${created.id}`, {
      method: 'PATCH',
      headers: {
        apikey: secret,
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ country_code: 'CM', city: 'Douala', timezone: 'Africa/Douala' }),
    });
    if (!profile.ok) throw new Error('Profil de test non préparé.');
  }
  return user;
}

const APP_URL = 'http://app.localhost:5173';

/**
 * Connexion par l'ÉCRAN : formulaire, vrai CAPTCHA de test. Supabase Auth appelle alors le vrai Cloudflare (siteverify) et la
 * page charge son script : ce chemin dépend d'Internet. À réserver aux parcours qui testent la connexion ; tous les autres
 * ouvrent leur session avec `openSession`.
 */
export async function signIn(page: Page, user: TestUser): Promise<void> {
  await page.goto('/connexion');
  await page.getByLabel('E-mail').fill(user.email);
  await page.getByLabel('Mot de passe').fill(user.password);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await expect(page).toHaveURL(/\/(bienvenue\/.*)?$/, { timeout: 20_000 });
}

/**
 * Ouvre la session d'un compte de test SANS l'écran de connexion, donc sans CAPTCHA ni Cloudflare. Pile LOCALE seulement :
 * 1. `POST /auth/v1/admin/generate_link` (clé de service, route d'administration, sans CAPTCHA) rend un `hashed_token` sans
 *    envoyer d'e-mail ;
 * 2. `verifyOtp({ token_hash, type: 'magiclink' })` de `@supabase/ssr` appelle `/auth/v1/verify`, qui n'exige pas de CAPTCHA
 *    (supabase/auth, internal/api/api.go : `verifyCaptcha` couvre /signup, /recover, /resend, /magiclink, /otp et /token, pas
 *    /verify ni /admin) ;
 * 3. la bibliothèque écrit elle-même les cookies de session (nom, découpage, encodage) : on les pose dans le navigateur.
 * Le CAPTCHA reste actif dans supabase/config.toml, et l'écran de connexion garde le sien (`signIn`).
 */
export async function openSession(page: Page, user: TestUser): Promise<void> {
  const url = requireEnv('NEXT_PUBLIC_SUPABASE_URL');
  if (!LOCAL_SUPABASE.test(url))
    throw new Error('Les parcours n’ouvrent une session que sur la pile locale.');
  const secret = requireEnv('SUPABASE_SECRET_KEY');
  const link = await fetch(`${url}/auth/v1/admin/generate_link`, {
    method: 'POST',
    headers: {
      apikey: secret,
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ type: 'magiclink', email: user.email }),
  });
  if (!link.ok) throw new Error(`Lien de session refusé (${String(link.status)}).`);
  const parsed = z.object({ hashed_token: z.string().min(1) }).safeParse(await link.json());
  if (!parsed.success) throw new Error('Lien de session sans jeton (hashed_token absent).');
  const tokenHash = parsed.data.hashed_token;
  const jar = new Map<string, string>();
  const client = createServerClient(url, requireEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY'), {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (cookies) => {
        for (const cookie of cookies) {
          if (cookie.value === '') jar.delete(cookie.name);
          else jar.set(cookie.name, cookie.value);
        }
      },
    },
  });
  const verified = await client.auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' });
  if (verified.error !== null) throw new Error(`Session refusée (${verified.error.message}).`);
  expect(jar.size).toBeGreaterThan(0);
  await page.context().addCookies(
    [...jar].map(([name, value]) => ({
      name,
      value,
      url: APP_URL,
      httpOnly: true,
      sameSite: 'Lax' as const,
    })),
  );
  await page.goto('/');
  await expect(page).toHaveURL(/\/(bienvenue\/.*)?$/, { timeout: 20_000 });
}

/** Vrai si la page déborde en largeur (TR-PLT-01 : aucun défilement horizontal). */
export function overflowsHorizontally(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
}

/** Enregistre un réglage du profil par l'API de l'application, avec la session du navigateur. */
export async function patchMe(page: Page, body: Record<string, unknown>): Promise<void> {
  const status = await page.evaluate(async (payload) => {
    const response = await fetch('/api/v1/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return response.status;
  }, body);
  expect(status).toBe(200);
}

// ---- Publication : espace relié à la FAUSSE Meta (PUBEKA_FAKE_PROVIDERS), base locale uniquement ---------------------------

/** Requête vers l'API REST de la pile LOCALE avec la clé de service (jamais un autre hôte). */
export async function serviceRest(path: string, init: RequestInit = {}): Promise<Response> {
  const url = requireEnv('NEXT_PUBLIC_SUPABASE_URL');
  if (!LOCAL_SUPABASE.test(url)) throw new Error('Les parcours ne touchent que la pile locale.');
  const secret = requireEnv('SUPABASE_SECRET_KEY');
  return fetch(`${url}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: secret,
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      prefer: 'return=representation',
      ...(init.headers instanceof Headers ? Object.fromEntries(init.headers) : {}),
    },
  });
}

export async function workspaceIdOf(user: TestUser): Promise<string> {
  const response = await serviceRest(`workspaces?owner_id=eq.${user.id}&select=id`);
  const rows = (await response.json()) as { id: string }[];
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('Espace du compte de test introuvable.');
  return id;
}

/**
 * S24 : publier exige un essai ou une formule (sans abonnement, la limite de campagnes vaut 0). Donne à l'espace une formule payée en
 * cours SI il n'a aucun abonnement (même écriture que `ensureSubscription` des tests d'intégration).
 */
export async function ensureSubscribed(workspaceId: string): Promise<void> {
  const found = (await (
    await serviceRest(`subscriptions?workspace_id=eq.${workspaceId}&select=id&limit=1`)
  ).json()) as { id: string }[];
  if (found.length > 0) return;
  const day = 86_400_000;
  const response = await serviceRest('subscriptions', {
    method: 'POST',
    body: JSON.stringify({
      workspace_id: workspaceId,
      plan_code: 'starter',
      status: 'active',
      period_start: new Date(Date.now() - 3 * day).toISOString(),
      period_end: new Date(Date.now() + 27 * day).toISOString(),
    }),
  });
  if (!response.ok) throw new Error('Abonnement de test non écrit.');
}

/**
 * Un taux d'ESSAI récent (valeur de test, pas une donnée du produit), pour que les montants en FCFA s'affichent avec le lien d'attribution.
 * Le produit lit le taux LE PLUS RÉCENT : un taux plus récent d'une autre source (posé à la main sur une base locale partagée) cacherait
 * celui-ci et supprimerait le lien. On n'en pose donc un neuf que si le plus récent n'est pas déjà un taux frais de cette source.
 */
export async function ensureTestRate(): Promise<void> {
  const since = Date.now() - 12 * 3_600_000;
  const latest = (await (
    await serviceRest(
      'exchange_rates?quote=eq.XAF&select=source,fetched_at&order=fetched_at.desc&limit=1',
    )
  ).json()) as { source: string; fetched_at: string }[];
  const newest = latest[0];
  if (newest?.source === 'exchangerate-api' && new Date(newest.fetched_at).getTime() >= since)
    return;
  const created = await serviceRest('exchange_rates', {
    method: 'POST',
    body: JSON.stringify({
      base: 'USD',
      quote: 'XAF',
      rate: 600,
      // Même fournisseur que le produit : l'écran doit alors afficher le lien d'attribution des taux.
      source: 'exchangerate-api',
      fetched_at: new Date().toISOString(),
    }),
  });
  if (!created.ok) throw new Error('Taux de test non écrit.');
}

/**
 * Relie l'espace à la fausse Meta par la VRAIE route de connexion (jeton chiffré, compte et Page en base), puis rend la Page
 * utilisable (WhatsApp lié) et le compte prêt (dollars, moyen de paiement présent). `payment: false` : moyen de paiement absent.
 */
export async function connectFakeMeta(
  page: Page,
  user: TestUser,
  options: { payment?: boolean; currency?: string } = {},
): Promise<string> {
  const workspaceId = await workspaceIdOf(user);
  await ensureSubscribed(workspaceId);
  // Depuis le navigateur (qui résout `app.localhost` et porte la session), comme `patchMe`.
  const authorizeUrl = await page.evaluate(async (id) => {
    const response = await fetch(`/api/v1/workspaces/${id}/meta/connect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { authorize_url: string };
    return body.authorize_url;
  }, workspaceId);
  expect(authorizeUrl).not.toBeNull();
  const state = new URL(authorizeUrl ?? '').searchParams.get('state');
  expect(state).not.toBeNull();
  const outcome = await page.evaluate(async (value) => {
    const response = await fetch(
      `/api/v1/meta/callback?state=${encodeURIComponent(value)}&code=code-de-test`,
      { redirect: 'manual' },
    );
    return { type: response.type, status: response.status };
  }, state ?? '');
  // Redirection vers l'application (opaque en mode manuel), jamais une erreur.
  expect(outcome.type).toBe('opaqueredirect');
  const pages = await serviceRest(`pages?workspace_id=eq.${workspaceId}`, {
    method: 'PATCH',
    body: JSON.stringify({ active: true, whatsapp_linked: true, whatsapp_number: '+237650198196' }),
  });
  expect(pages.ok).toBe(true);
  const accounts = await serviceRest(`ad_accounts?workspace_id=eq.${workspaceId}`, {
    method: 'PATCH',
    body: JSON.stringify({
      has_payment_method: options.payment ?? true,
      currency: options.currency ?? 'USD',
      is_active: true,
    }),
  });
  expect(accounts.ok).toBe(true);
  return workspaceId;
}

// ---- Assistant jusqu'à l'aperçu (partagé par les parcours de publication et de refus) -------------------------------------

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** Vraie petite photo PNG (dégradé 400×500, quelques Ko) : plus proche d'une photo de produit que l'image 1×1. */
export function samplePhotoPng(width = 400, height = 500): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buffer: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of buffer) c = (table[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const start = y * (width * 3 + 1);
    for (let x = 0; x < width; x += 1) {
      rows[start + 1 + x * 3] = Math.floor((x / width) * 255);
      rows[start + 2 + x * 3] = Math.floor((y / height) * 255);
      rows[start + 3 + x * 3] = 140;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Compte relié à la fausse Meta, wizard jusqu'à la proposition retenue : l'étape Visuel s'ouvre. */
export async function reachVisualStep(
  page: Page,
  theme: 'light' | 'dark',
  options: {
    payment?: boolean;
    currency?: string;
    photo?: Buffer;
    /** Espace préparé APRÈS la connexion à la fausse Meta et AVANT l'assistant (ex. deux comptes publicitaires, aucun actif). */
    beforeWizard?: (workspaceId: string) => Promise<void>;
  } = {},
) {
  await ensureTestRate();
  const user = await createConfirmedUser('Awa');
  await signIn(page, user);
  await patchMe(page, { theme, ui_language: 'fr' });
  const workspaceId = await connectFakeMeta(page, user, options);
  await options.beforeWizard?.(workspaceId);
  await page.goto('/campagnes/nouvelle');
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  // La Page active de l'espace relié est choisie d'office : on attend que la liste soit chargée avant d'analyser.
  await expect(page.getByLabel('Page', { exact: true })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: /Photo du produit/ }).click();
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: 'produit.png',
      mimeType: 'image/png',
      buffer: options.photo ?? PNG_1X1,
    });
  await page.getByRole('button', { name: /Description/ }).click();
  await page
    .getByLabel('Décris ton activité')
    .fill('Je vends des baskets Nike à Abidjan Cocody, à partir de 25 000 F. Livraison en 24 h.');
  await page.getByRole('button', { name: 'Analyser' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Quelques précisions' })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole('textbox').nth(0).fill('+237 690 12 34 56');
  await page.getByRole('textbox').nth(1).fill('Douala');
  await page.getByRole('button', { name: 'Générer la proposition' }).click();
  await expect(page.getByText('Tes réponses sont enregistrées.')).toBeVisible();
  await page.getByRole('button', { name: 'Continuer vers la proposition' }).click();
  await page.getByRole('button', { name: 'Générer la proposition' }).click();
  await expect(page.getByText('Coût estimé')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Continuer', exact: true }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Choisis l’image de ta pub' }),
  ).toBeVisible();
  return user;
}

/** Comme `reachVisualStep`, puis garde la photo envoyée à l'étape Sources : l'écran Aperçu s'ouvre. */
export async function reachPreview(
  page: Page,
  theme: 'light' | 'dark',
  options: Parameters<typeof reachVisualStep>[2] = {},
) {
  await reachVisualStep(page, theme, options);
  await page.getByRole('button', { name: 'Garder ma photo' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Aperçu de ta pub' })).toBeVisible({
    timeout: 20_000,
  });
}

// ---- Analyse d'accessibilité stable ------------------------------------------------------------------------------------------

/**
 * Attend la fin des animations et transitions CSS FINIES de la page (les boucles infinies, comme un indicateur de chargement,
 * sont ignorées). Sans cela, axe lit les couleurs d'un onglet PENDANT son fondu (`transition-colors`) : des gris intermédiaires
 * (ex. #adada9 sur #525250, ratio 3,47) qui n'existent pas à l'état stable. Le défaut est intermittent selon la vitesse de la
 * machine (diagnostic S18 : les 60 analyses lancées juste après un clic d'onglet en reproduisaient 89).
 */
export async function waitForAnimations(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const finite = document.getAnimations().filter((animation) => {
      const end = animation.effect?.getComputedTiming().endTime;
      return typeof end === 'number' && Number.isFinite(end);
    });
    await Promise.all(finite.map((animation) => animation.finished.catch(() => undefined)));
  });
}

/** Analyse axe sur un écran STABLE (animations terminées). */
export async function axeAnalyze(page: Page) {
  await waitForAnimations(page);
  return new AxeBuilder({ page }).analyze();
}

// ---- Génération de visuels sans dépense : modèles d'essai, crédits, ménage (S23) -------------------------------------------

/**
 * Modèles d'ESSAI semés par `supabase/seed.sql` (fictifs, jamais en production). Le faux fournisseur décide du sort de chaque
 * visuel d'après leur `endpoint`, et poste lui-même le webhook (le serveur des parcours est lancé avec PUBEKA_FAKE_MEDIA_AUTO=1).
 */
export const TEST_MODELS = {
  /** A : tout réussit, un visuel à la fois (~2 s, 4 s, 6 s). Recommandé pour « texte ». */
  staggered: 'fal:essai-a',
  /** B : le 3e visuel échoue, les autres réussissent (partiel, crédit rendu). Recommandé pour « produit ». */
  oneInThreeFails: 'fal:essai-b',
  /** C : tout est refusé. Recommandé pour « modifier ». */
  allRefused: 'fal:essai-c',
  /** D : le 3e visuel est refusé, les autres réussissent. */
  oneInThreeRefused: 'fal:essai-d',
  /** E : reste en file (bascule proposée après 10 s vers A, annulation). */
  staysQueued: 'higgsfield:essai-e',
  /** F : la position dans la file baisse (de 12 à 1), puis en cours, puis livré en 30 s environ. */
  queuePosition: 'fal:essai-f',
  /** Détourage : se termine seul. */
  cutout: 'fal:essai-detourage',
} as const;

/** Crédits ACHETÉS ajoutés à l'espace (même écriture que les tests d'intégration), pour pouvoir lancer une génération. */
export async function grantCredits(workspaceId: string, credits: number): Promise<void> {
  const response = await serviceRest('credit_ledger', {
    method: 'POST',
    body: JSON.stringify({
      workspace_id: workspaceId,
      bucket: 'purchased',
      kind: 'purchase',
      amount: credits,
    }),
  });
  if (!response.ok) throw new Error('Crédits de test non écrits.');
}

/** Solde total de l'espace (tous les paniers), pour vérifier qu'une génération ou un remboursement a bien bougé. */
export async function creditBalanceOf(workspaceId: string): Promise<number> {
  const rows = (await (
    await serviceRest(`credit_balances?workspace_id=eq.${workspaceId}&select=balance`)
  ).json()) as { balance: number | null }[];
  return rows.reduce((total, row) => total + (row.balance ?? 0), 0);
}

/**
 * Passe un visuel à « fichiers supprimés » comme le ménage (`media.cleanup`, TR-DON-02) : échéance dépassée, réservation
 * (`claim_expired_visuals`), puis suppression confirmée (`confirm_visuals_deleted`) ; les fichiers du stockage sont retirés aussi.
 * Écrit les mêmes colonnes que ces deux fonctions, pour CE visuel seulement (la fonction réelle réserverait ceux de tout le monde).
 */
export async function expireVisual(visualId: string): Promise<void> {
  const found = (await (
    await serviceRest(`visuals?id=eq.${visualId}&select=scene_path,render_paths`)
  ).json()) as { scene_path: string | null; render_paths: Record<string, unknown> | null }[];
  const row = found[0];
  if (row === undefined) throw new Error('Visuel de test introuvable.');
  const past = new Date(Date.now() - 60_000).toISOString();
  const marked = await serviceRest(`visuals?id=eq.${visualId}`, {
    method: 'PATCH',
    body: JSON.stringify({
      files_expire_at: past,
      files_purge_claimed_at: past,
      files_deleted_at: new Date().toISOString(),
    }),
  });
  if (!marked.ok) throw new Error('Visuel de test non expiré.');
  const paths = [row.scene_path, ...Object.values(row.render_paths ?? {})].filter(
    (path): path is string => typeof path === 'string',
  );
  const url = requireEnv('NEXT_PUBLIC_SUPABASE_URL');
  const secret = requireEnv('SUPABASE_SECRET_KEY');
  await fetch(`${url}/storage/v1/object/visuals`, {
    method: 'DELETE',
    headers: {
      apikey: secret,
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ prefixes: paths }),
  });
}

/** Choisit une option dans une liste Pubeka par l'interface réelle : ouvre la liste, puis clique l'option. */
export async function chooseOption(page: Page, label: string, option: string): Promise<void> {
  await page.getByRole('combobox', { name: label, exact: true }).click();
  await page.getByRole('option', { name: option }).first().click();
  await expect(page.getByRole('listbox')).toHaveCount(0);
}

/** Texte affiché par une liste Pubeka fermée. */
export async function selectedOf(page: Page, label: string): Promise<string> {
  return (await page.getByRole('combobox', { name: label, exact: true }).textContent()) ?? '';
}
