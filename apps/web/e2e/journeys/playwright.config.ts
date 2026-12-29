// Parcours critiques (TESTING §3.4) : `pnpm e2e:ci` construit l'application, la démarre sur le
// port 5173 puis lance les parcours à 390 et 1280 px ; les captures de la coque ajoutent 360 et
// 768 px (TR-PLT-01). La pile Supabase locale doit tourner (`pnpm ci:env` pour les variables).
import { defineConfig, devices } from '@playwright/test';

try {
  process.loadEnvFile('.env.local');
} catch {
  // Pas de fichier local : les variables viennent de l'environnement (CI).
}

const APP = 'http://app.localhost:5173';

// Secret de TEST du webhook SasPay (parcours P4) : constant et factice, jamais un vrai (ENV_SETUP §1.5). Le serveur le reçoit par
// `webServer.env` ; les tests le lisent dans `P4_WEBHOOK_SECRET` (les processus de test héritent de l'environnement posé ici).
const P4_WEBHOOK_SECRET = 'whsec_test_factice_parcours_p4_ne_pas_utiliser';
process.env.P4_WEBHOOK_SECRET = P4_WEBHOOK_SECRET;

// Navigateur des parcours : Chromium à chaque PR, les trois chaque lundi (`pnpm e2e:full`, TR-PLT-02).
const BROWSERS = {
  chromium: devices['Desktop Chrome'],
  firefox: devices['Desktop Firefox'],
  webkit: devices['Desktop Safari'],
};
const isBrowser = (value: string): value is keyof typeof BROWSERS => value in BROWSERS;
const browser = process.env.E2E_BROWSER ?? 'chromium';
if (!isBrowser(browser)) throw new Error(`E2E_BROWSER inconnu : ${browser}`);

// Part des parcours à lancer (« 1/2 ») : le contrôle du lundi en lance deux en parallèle. Absente : tous les parcours.
function readShard(value: string | undefined): { current: number; total: number } | null {
  if (value === undefined || value === '') return null;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
  const current = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (match === null || current > total) throw new Error(`E2E_SHARD invalide : ${value}`);
  return { current, total };
}

const viewport = (width: number, height: number) => ({
  ...BROWSERS[browser],
  viewport: { width, height },
});

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  fullyParallel: false,
  workers: 1,
  shard: readShard(process.env.E2E_SHARD),
  forbidOnly: process.env.CI !== undefined,
  retries: 0,
  reporter: process.env.CI === undefined ? 'list' : [['list'], ['github']],
  outputDir: '../../test-results/journeys',
  timeout: 90_000,
  use: {
    baseURL: APP,
    locale: 'fr-FR',
    timezoneId: 'Africa/Douala',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'pnpm exec next start -p 5173',
    cwd: '../..',
    port: 5173,
    reuseExistingServer: process.env.CI === undefined,
    timeout: 120_000,
    // `next start` tourne en NODE_ENV=production : sans cette option explicite, le faux fournisseur de médias ne rendrait aucun
    // résultat (il ne sert que les faux, PUBEKA_FAKE_PROVIDERS, jamais la production). Il poste lui-même son webhook (S23).
    // Parcours P4 (S25) : le test dit « le client a payé » en écrivant `<dossier>/<checkoutId>.json` ; le secret du webhook est un
    // secret de TEST, constant et factice, jamais un vrai (ENV_SETUP §1.5).
    env: {
      PUBEKA_FAKE_MEDIA_AUTO: '1',
      PUBEKA_FAKE_SASPAY_DIR: '../../test-results/saspay-outcomes',
      SASPAY_WEBHOOK_SECRET: P4_WEBHOOK_SECRET,
    },
  },
  projects: [
    {
      name: 'tel-360',
      testMatch: [
        'shell.spec.ts',
        'onboarding.spec.ts',
        'settings.spec.ts',
        'auth.spec.ts',
        'wizard.spec.ts',
        'proposal.spec.ts',
        'publication.spec.ts',
        'publication-errors.spec.ts',
        'publication-long.spec.ts',
        'publication-account.spec.ts',
        'billing.spec.ts',
      ],
      use: viewport(360, 740),
    },
    { name: 'tel-390', use: viewport(390, 844) },
    {
      name: 'tablette-768',
      testMatch: [
        'shell.spec.ts',
        'onboarding.spec.ts',
        'settings.spec.ts',
        'auth.spec.ts',
        'wizard.spec.ts',
        'proposal.spec.ts',
        'publication.spec.ts',
        'publication-errors.spec.ts',
        'publication-long.spec.ts',
        'publication-account.spec.ts',
        'billing.spec.ts',
      ],
      use: viewport(768, 1024),
    },
    { name: 'ordinateur-1280', use: viewport(1280, 800) },
  ],
});
