// Les chargements en arrière-plan du routeur de Next.js (préchargement des liens, `router.refresh()`) qu'une navigation de la page coupe.
//
// Ce que Next.js documente : « Next.js prefetches […] when a <Link /> enters the user's viewport […]. Prefetching is only enabled in
// production » (docs/01-app/03-api-reference/02-components/link.md) : c'est pourquoi on ne voit ceci que dans les parcours (`next start`).
// Quand la page change pendant un de ces chargements, le navigateur l'annule. Le code de Next.js le sait et se tait SI l'événement
// `pagehide` précède l'échec (client/components/router-reducer/fetch-server-response.js : « suppress error logging when the browser
// cancels in-flight requests during page unload »). WebKit (Safari) rejette la promesse AVANT `pagehide` : l'annulation est alors écrite
// comme une exception de page « Fetch API cannot load <adresse>?_rsc=… due to access control checks. » ou comme une ligne de console
// « TypeError: Load failed ». Chromium et Firefox ne les écrivent pas. Preuve : les traces de l'exécution GitHub 52324317484 (17 parcours
// sur 18) montrent chaque fois une requête `?_rsc=` sans réponse, démarrée dans les 15 ms qui précèdent un `page.goto`, et l'exception
// 0 à 40 ms après le début de cette navigation.
//
// Ce module n'écarte QUE cela, et seulement dans WebKit : le texte exact, avec une requête `_rsc` du routeur restée sans réponse, pendant
// qu'une navigation de la page principale est en cours (de sa requête jusqu'à `DOMContentLoaded` du nouveau document). Une autre erreur
// de console, une exception d'un autre texte, un échec hors navigation, une réponse 4xx ou 5xx restent comptés.
import type { ConsoleMessage, Page, Request } from '@playwright/test';

/** Adresse du message de WebKit : notre origine, une requête du routeur (`_rsc`), le motif exact. Playwright coupe « http: » dans `message`. */
const CANCELLED_FETCH_MESSAGE =
  /^\/app\.localhost:5173\/\S*[?&]_rsc=[\w-]+ due to access control checks\.$/;
/** Nom que Playwright tire de « Fetch API cannot load http://… » (il coupe au premier deux-points). */
const CANCELLED_FETCH_NAME = 'Fetch API cannot load http';
const LOAD_FAILED_TEXT = 'TypeError: Load failed';

/** Requête du routeur de Next.js : un GET qui porte le paramètre de cache `_rsc` (préchargement, rafraîchissement, navigation). */
export function isRouterFetch(method: string, url: string): boolean {
  if (method !== 'GET') return false;
  try {
    return new URL(url).searchParams.has('_rsc');
  } catch {
    return false;
  }
}

/**
 * Registre des chargements du routeur et de la navigation en cours. Sans dépendance au navigateur : alimenté par les événements de la
 * page (`watchRouterFetchNoise`), et testé seul. Les clés sont les objets `Request` (ou n'importe quel objet distinct en test).
 */
export class RouterFetchLedger {
  private navigating = false;
  /** Chargements du routeur démarrés dans ce document et jamais terminés avec succès : en cours, ou coupés. */
  private readonly unsettled = new Set<object>();

  requestStarted(key: object, info: { routerFetch: boolean; mainNavigation: boolean }): void {
    if (info.mainNavigation) this.navigating = true;
    if (info.routerFetch) this.unsettled.add(key);
  }

  /** Réponse reçue en entier : ce chargement n'a pas été coupé. */
  requestFinished(key: object): void {
    this.unsettled.delete(key);
  }

  /** Le nouveau document est prêt : la navigation est finie, les chargements de l'ancien document n'existent plus. */
  documentLoaded(): void {
    this.navigating = false;
    this.unsettled.clear();
  }

  /** Vrai si une navigation est en cours ET qu'un chargement du routeur est resté sans réponse complète. */
  get cancelledByNavigation(): boolean {
    return this.navigating && this.unsettled.size > 0;
  }

  /** L'exception de page de WebKit pour un chargement coupé (texte exact) pendant qu'une navigation le coupe. */
  explainsPageError(error: { name: string; message: string }): boolean {
    return (
      error.name === CANCELLED_FETCH_NAME &&
      CANCELLED_FETCH_MESSAGE.test(error.message) &&
      this.cancelledByNavigation
    );
  }

  /** La ligne de console de WebKit pour un chargement coupé, écrite par un script de Next.js, pendant une navigation qui le coupe. */
  explainsConsoleError(message: { type: string; text: string; url: string }): boolean {
    return (
      message.type === 'error' &&
      message.text === LOAD_FAILED_TEXT &&
      message.url.startsWith('http://app.localhost:5173/_next/static/') &&
      this.cancelledByNavigation
    );
  }
}

export interface RouterFetchNoise {
  pageError(error: Error): boolean;
  consoleError(message: ConsoleMessage): boolean;
}

const NOTHING_IS_NOISE: RouterFetchNoise = {
  pageError: () => false,
  consoleError: () => false,
};

/**
 * À appeler une fois par page, avant la première navigation. Hors WebKit : rien n'est écarté (et aucun écouteur n'est posé).
 * Événements : https://playwright.dev/docs/api/class-page#page-event-request , #page-event-request-finished ,
 * #page-event-dom-content-loaded , #page-event-page-error .
 */
export function watchRouterFetchNoise(page: Page): RouterFetchNoise {
  if (page.context().browser()?.browserType().name() !== 'webkit') return NOTHING_IS_NOISE;
  const ledger = new RouterFetchLedger();
  page.on('request', (request: Request) => {
    ledger.requestStarted(request, {
      routerFetch: isRouterFetch(request.method(), request.url()),
      mainNavigation: request.isNavigationRequest() && request.frame() === page.mainFrame(),
    });
  });
  page.on('requestfinished', (request) => {
    ledger.requestFinished(request);
  });
  page.on('domcontentloaded', () => {
    ledger.documentLoaded();
  });
  return {
    pageError: (error) => ledger.explainsPageError(error),
    consoleError: (message) =>
      ledger.explainsConsoleError({
        type: message.type(),
        text: message.text(),
        url: message.location().url,
      }),
  };
}
