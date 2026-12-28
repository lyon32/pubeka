// Le filtre de router-fetch-noise.ts n'écarte que l'annulation d'un chargement du routeur par une navigation (WebKit). Sans navigateur.
import { expect, test } from '@playwright/test';
import { isRouterFetch, RouterFetchLedger } from './router-fetch-noise';

const PAGE_ERROR = {
  name: 'Fetch API cannot load http',
  message: '/app.localhost:5173/campagnes?_rsc=_bvmGBDxa9wWUAA4 due to access control checks.',
};
const LOAD_FAILED = {
  type: 'error',
  text: 'TypeError: Load failed',
  url: 'http://app.localhost:5173/_next/static/chunks/0dvjkgypstz_7.js',
};

/** Un chargement du routeur démarre, puis la page navigue. */
function cancelled(): RouterFetchLedger {
  const ledger = new RouterFetchLedger();
  ledger.requestStarted({}, { routerFetch: true, mainNavigation: false });
  ledger.requestStarted({}, { routerFetch: false, mainNavigation: true });
  return ledger;
}

test('EC-PAY-02 : seules les requêtes GET avec _rsc sont des chargements du routeur', () => {
  expect(isRouterFetch('GET', 'http://app.localhost:5173/campagnes?_rsc=abc')).toBe(true);
  expect(
    isRouterFetch('GET', 'http://app.localhost:5173/abonnement/verification?payment=1&_rsc=abc'),
  ).toBe(true);
  expect(isRouterFetch('POST', 'http://app.localhost:5173/campagnes?_rsc=abc')).toBe(false);
  expect(isRouterFetch('GET', 'http://app.localhost:5173/api/v1/me')).toBe(false);
});

test('annulation par une navigation : les deux messages de WebKit sont écartés', () => {
  const ledger = cancelled();
  expect(ledger.explainsPageError(PAGE_ERROR)).toBe(true);
  expect(ledger.explainsConsoleError(LOAD_FAILED)).toBe(true);
});

test('hors navigation, le même message reste une erreur', () => {
  const ledger = new RouterFetchLedger();
  ledger.requestStarted({}, { routerFetch: true, mainNavigation: false });
  expect(ledger.explainsPageError(PAGE_ERROR)).toBe(false);
  expect(ledger.explainsConsoleError(LOAD_FAILED)).toBe(false);
});

test('navigation sans chargement du routeur coupé : le message reste une erreur', () => {
  const ledger = new RouterFetchLedger();
  ledger.requestStarted({}, { routerFetch: false, mainNavigation: true });
  expect(ledger.explainsPageError(PAGE_ERROR)).toBe(false);
  expect(ledger.explainsConsoleError(LOAD_FAILED)).toBe(false);
});

test('chargement du routeur terminé en entier : rien à excuser', () => {
  const ledger = new RouterFetchLedger();
  const fetch = {};
  ledger.requestStarted(fetch, { routerFetch: true, mainNavigation: false });
  ledger.requestStarted({}, { routerFetch: false, mainNavigation: true });
  ledger.requestFinished(fetch);
  expect(ledger.explainsPageError(PAGE_ERROR)).toBe(false);
});

test('le nouveau document chargé, la fenêtre se referme', () => {
  const ledger = cancelled();
  ledger.documentLoaded();
  expect(ledger.explainsPageError(PAGE_ERROR)).toBe(false);
  expect(ledger.explainsConsoleError(LOAD_FAILED)).toBe(false);
});

test('une vraie erreur reste détectée même pendant une navigation coupée', () => {
  const ledger = cancelled();
  expect(
    ledger.explainsPageError({ name: 'TypeError', message: 'Cannot read properties of undefined' }),
  ).toBe(false);
  expect(
    ledger.explainsPageError({
      ...PAGE_ERROR,
      message: '/evil.test/x?_rsc=a due to access control checks.',
    }),
  ).toBe(false);
  expect(
    ledger.explainsPageError({
      ...PAGE_ERROR,
      message: '/app.localhost:5173/api/v1/me due to access control checks.',
    }),
  ).toBe(false);
  expect(
    ledger.explainsConsoleError({ ...LOAD_FAILED, text: 'Failed to load resource: 500' }),
  ).toBe(false);
  expect(
    ledger.explainsConsoleError({ ...LOAD_FAILED, url: 'http://app.localhost:5173/api/v1/me' }),
  ).toBe(false);
  expect(ledger.explainsConsoleError({ ...LOAD_FAILED, type: 'warning' })).toBe(false);
});
