// Le filtre de router-fetch-noise.ts n'écarte que l'annulation d'un chargement du routeur par une navigation (WebKit). Sans navigateur.
import { expect, test } from '@playwright/test';
import { Candidate, NavigationLedger } from './router-fetch-noise';

const PAGE_ERROR = {
  name: 'Fetch API cannot load http',
  message: '/app.localhost:5173/campagnes?_rsc=_bvmGBDxa9wWUAA4 due to access control checks.',
};
const LOAD_FAILED = {
  type: 'error',
  text: 'TypeError: Load failed',
  url: 'http://app.localhost:5173/_next/static/chunks/0dvjkgypstz_7.js',
};

test('EC-PAY-02 : le texte exact de WebKit est reconnu', () => {
  expect(NavigationLedger.isCancelledFetchError(PAGE_ERROR)).toBe(true);
  expect(NavigationLedger.isLoadFailedLine(LOAD_FAILED)).toBe(true);
});

test('EC-PAY-02 : une vraie erreur n’est jamais reconnue, même pendant une navigation', () => {
  const real = NavigationLedger;
  expect(
    real.isCancelledFetchError({
      name: 'TypeError',
      message: 'Cannot read properties of undefined',
    }),
  ).toBe(false);
  expect(
    real.isCancelledFetchError({
      ...PAGE_ERROR,
      message: '/evil.test/x?_rsc=a due to access control checks.',
    }),
  ).toBe(false);
  expect(
    real.isCancelledFetchError({
      ...PAGE_ERROR,
      message: '/app.localhost:5173/api/v1/me due to access control checks.',
    }),
  ).toBe(false);
  expect(
    real.isLoadFailedLine({
      ...LOAD_FAILED,
      text: 'Failed to load resource: the server responded with a status of 500',
    }),
  ).toBe(false);
  expect(
    real.isLoadFailedLine({ ...LOAD_FAILED, url: 'http://app.localhost:5173/api/v1/me' }),
  ).toBe(false);
  expect(real.isLoadFailedLine({ ...LOAD_FAILED, type: 'warning' })).toBe(false);
});

test('pendant la navigation de la page principale, le message est écarté', () => {
  const ledger = new NavigationLedger();
  ledger.navigationStarted(1000);
  expect(ledger.explain({}, 1010)).toBe(true);
});

test('hors navigation, le message est gardé : une erreur isolée reste comptée', () => {
  const ledger = new NavigationLedger();
  expect(ledger.explain({}, 1000)).toBe(false);
});

test('écrit à la même milliseconde que la requête de navigation : rendu à celle-ci', () => {
  const ledger = new NavigationLedger();
  const id = {};
  expect(ledger.explain(id, 1000)).toBe(false);
  expect(ledger.navigationStarted(1001)).toEqual([id]);
});

test('écrit bien avant la requête de navigation : il reste une erreur', () => {
  const ledger = new NavigationLedger();
  expect(ledger.explain({}, 1000)).toBe(false);
  expect(ledger.navigationStarted(5000)).toEqual([]);
});

test('le nouveau document chargé, la fenêtre se referme', () => {
  const ledger = new NavigationLedger();
  ledger.navigationStarted(1000);
  ledger.documentLoaded();
  expect(ledger.explain({}, 3000)).toBe(false);
});

test('connexion : seule la ligne du blob de Cloudflare est reconnue, un vrai échec de chargement reste une erreur', () => {
  const blob = {
    type: 'error',
    text: 'Failed to load resource',
    url: 'blob:https://challenges.cloudflare.com/d593ce96-1c3e-4b4b-a143-62885878aa05',
  };
  expect(NavigationLedger.isTurnstileBlobLine(blob)).toBe(true);
  expect(
    NavigationLedger.isTurnstileBlobLine({ ...blob, url: 'http://app.localhost:5173/api/v1/me' }),
  ).toBe(false);
  expect(
    NavigationLedger.isTurnstileBlobLine({
      ...blob,
      text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)',
    }),
  ).toBe(false);
  expect(NavigationLedger.isTurnstileBlobLine({ ...blob, url: 'blob:https://evil.test/x' })).toBe(
    false,
  );
});

test('Firefox : seul le TypeError de fetch coupé est reconnu, dans un script de Next.js', () => {
  expect(
    NavigationLedger.isFirefoxFetchError({
      name: 'TypeError',
      message: 'NetworkError when attempting to fetch resource.',
    }),
  ).toBe(true);
  expect(
    NavigationLedger.isFirefoxFetchError({ name: 'TypeError', message: 'x is undefined' }),
  ).toBe(false);
  expect(
    NavigationLedger.isFirefoxFetchError({
      name: 'RangeError',
      message: 'NetworkError when attempting to fetch resource.',
    }),
  ).toBe(false);
  const line = {
    type: 'error',
    text: 'JSHandle@object',
    url: 'http://app.localhost:5173/_next/static/chunks/0eq1912--03uq.js',
  };
  expect(NavigationLedger.isFirefoxObjectLine(line)).toBe(true);
  expect(
    NavigationLedger.isFirefoxObjectLine({ ...line, url: 'http://app.localhost:5173/api/v1/me' }),
  ).toBe(false);
});

test('Firefox : la nature lue après la navigation, ou avant, même après le nouveau document : retirée une seule fois', () => {
  let removed = 0;
  const late = new Candidate(() => {
    removed++;
  });
  late.proveNavigation();
  expect(removed).toBe(0);
  late.proveNature(true);
  late.proveNature(true);
  expect(removed).toBe(1);
  const early = new Candidate(() => {
    removed++;
  });
  early.proveNature(true);
  early.proveNavigation();
  expect(removed).toBe(2);
});

test('Firefox : nature non lue, ou autre qu’un chargement coupé, ou sans navigation : l’erreur reste comptée', () => {
  let removed = 0;
  const unread = new Candidate(() => {
    removed++;
  });
  unread.proveNavigation();
  const other = new Candidate(() => {
    removed++;
  });
  other.proveNavigation();
  other.proveNature(false);
  const noNavigation = new Candidate(() => {
    removed++;
  });
  noNavigation.proveNature(true);
  expect(removed).toBe(0);
});
