// Les chargements en arrière-plan du routeur de Next.js (préchargement des liens, `router.refresh()`) qu'une navigation de la page coupe.
//
// Ce que Next.js documente : « Next.js prefetches […] when a <Link /> enters the user's viewport […]. Prefetching is only enabled in
// production » (docs/01-app/03-api-reference/02-components/link.md) : c'est pourquoi on ne voit ceci que dans les parcours (`next start`).
// Quand la page change pendant un de ces chargements, le navigateur l'annule. Le code de Next.js le sait et se tait SI l'événement
// `pagehide` précède l'échec (client/components/router-reducer/fetch-server-response.js : « suppress error logging when the browser
// cancels in-flight requests during page unload »). WebKit (Safari) rejette la promesse AVANT `pagehide` : l'annulation est alors écrite
// comme une exception de page « Fetch API cannot load <adresse>?_rsc=… due to access control checks. » ou comme une ligne de console
// « TypeError: Load failed ». Chromium et Firefox ne les écrivent pas.
// Preuve : dans les traces de l'exécution GitHub 52324317484 (17 parcours sur 18) et 52358280481, l'exception tombe à 0-40 ms de la requête
// de navigation de la page principale (`page.goto`), et les mêmes adresses `?_rsc=` répondent 200 quand aucune navigation ne les coupe.
// Playwright ne voit pas toujours la requête coupée (aucune ligne réseau pour l'une d'elles) : on ne la cherche donc pas.
//
// Ce module n'écarte QUE cela, et seulement dans WebKit : le texte exact, au moment où la page principale navigue (de sa requête jusqu'à
// `DOMContentLoaded` du nouveau document), ou dans les 200 ms qui précèdent la requête de navigation (l'ordre des deux événements n'est pas
// garanti : dans les traces ils tombent à la même milliseconde). Toute autre erreur de console, exception d'un autre texte, échec hors
// navigation ou réponse 4xx/5xx reste comptée.
import type { ConsoleMessage, Page, Request } from '@playwright/test';

/** Texte de l'exception : notre origine, une requête du routeur (`_rsc`), le motif exact. Playwright coupe « http: » dans `message`. */
const CANCELLED_FETCH_MESSAGE =
  /^\/app\.localhost:5173\/\S*[?&]_rsc=[\w-]+ due to access control checks\.$/;
/** Nom que Playwright tire de « Fetch API cannot load http://… » (il coupe au premier deux-points). */
const CANCELLED_FETCH_NAME = 'Fetch API cannot load http';
const LOAD_FAILED_TEXT = 'TypeError: Load failed';
/** Un message qui précède de moins que cela la requête de navigation lui est rattaché. */
const BEFORE_NAVIGATION_MS = 200;

/** Fenêtre de navigation de la page principale. Sans navigateur : alimentée par les événements de la page, et testée seule. */
export class NavigationLedger {
  private navigating = false;
  /** Messages du bon texte reçus hors navigation : un message écrit juste avant la requête de navigation lui sera rattaché. */
  private suspects: { id: object; at: number }[] = [];

  /** Le message est-il l'exception de page de WebKit pour un chargement du routeur coupé ? (texte seulement) */
  static isCancelledFetchError(error: { name: string; message: string }): boolean {
    return error.name === CANCELLED_FETCH_NAME && CANCELLED_FETCH_MESSAGE.test(error.message);
  }

  /** La ligne de console de WebKit pour un chargement coupé, écrite par un script de Next.js ? (texte et origine seulement) */
  static isLoadFailedLine(message: { type: string; text: string; url: string }): boolean {
    return (
      message.type === 'error' &&
      message.text === LOAD_FAILED_TEXT &&
      message.url.startsWith('http://app.localhost:5173/_next/static/')
    );
  }

  /**
   * Autre cause, voisine : WebKit écrit « Failed to load resource » (sans statut) pour un `blob:` du script anti-robot de Cloudflare
   * (Turnstile) qu'il abandonne pendant la connexion (exécution 52358280481 : requête du `blob:` sans réponse 15 ms avant la ligne, la
   * connexion réussit ensuite). Ce n'est pas notre code : seule cette ligne, de cette origine, est écartée. Un vrai échec de chargement
   * (autre origine, ou « Failed to load resource: the server responded with a status of 500 ») reste compté.
   */
  static isTurnstileBlobLine(message: { type: string; text: string; url: string }): boolean {
    return (
      message.type === 'error' &&
      message.text === 'Failed to load resource' &&
      message.url.startsWith('blob:https://challenges.cloudflare.com/')
    );
  }

  /**
   * Un message du bon texte arrive. Vrai : une navigation est ouverte, il est écarté. Faux : il est gardé, mais s'il précède de peu la
   * requête de navigation, `navigationStarted` le rendra.
   */
  explain(id: object, now: number): boolean {
    if (this.navigating) return true;
    this.suspects.push({ id, at: now });
    return false;
  }

  /** La page principale demande un nouveau document. Rend les messages gardés à tort : ils précédaient cette requête de peu. */
  navigationStarted(now: number): object[] {
    this.navigating = true;
    const late = this.suspects.filter((s) => now - s.at <= BEFORE_NAVIGATION_MS).map((s) => s.id);
    this.suspects = [];
    return late;
  }

  /** Le nouveau document est prêt : la navigation est finie. */
  documentLoaded(): void {
    this.navigating = false;
    this.suspects = [];
  }
}

export interface RouterFetchNoise {
  /** Ajoute `text` à `errors`, sauf si c'est l'annulation décrite plus haut. */
  pageError(error: Error, text: string): void;
  consoleError(message: ConsoleMessage, text: string): void;
}

/**
 * À appeler une fois par page, avant la première navigation. Hors WebKit : tout est ajouté tel quel (et aucun écouteur n'est posé).
 * Événements : https://playwright.dev/docs/api/class-page#page-event-request , #page-event-dom-content-loaded , #page-event-page-error .
 */
export function watchRouterFetchNoise(page: Page, errors: string[]): RouterFetchNoise {
  if (page.context().browser()?.browserType().name() !== 'webkit') {
    return {
      pageError: (_error, text) => void errors.push(text),
      consoleError: (_message, text) => void errors.push(text),
    };
  }
  const ledger = new NavigationLedger();
  const keptText = new Map<object, string>();
  const keep = (id: object, text: string, noise: boolean): void => {
    if (noise && ledger.explain(id, Date.now())) return;
    if (noise) keptText.set(id, text);
    errors.push(text);
  };
  page.on('request', (request: Request) => {
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
    for (const id of ledger.navigationStarted(Date.now())) {
      const text = keptText.get(id);
      const at = text === undefined ? -1 : errors.lastIndexOf(text);
      if (at >= 0) errors.splice(at, 1);
    }
    keptText.clear();
  });
  page.on('domcontentloaded', () => {
    ledger.documentLoaded();
    keptText.clear();
  });
  return {
    pageError: (error, text) => {
      keep(error, text, NavigationLedger.isCancelledFetchError(error));
    },
    consoleError: (message, text) => {
      const line = { type: message.type(), text: message.text(), url: message.location().url };
      if (NavigationLedger.isTurnstileBlobLine(line)) return;
      keep(message, text, NavigationLedger.isLoadFailedLine(line));
    },
  };
}
