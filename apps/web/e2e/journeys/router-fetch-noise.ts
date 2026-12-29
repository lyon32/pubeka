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
// Ce module n'écarte QUE cela, et seulement dans WebKit et Firefox : le texte exact, au moment où la page principale navigue (de sa requête jusqu'à
// `DOMContentLoaded` du nouveau document), ou dans les 200 ms qui précèdent la requête de navigation (l'ordre des deux événements n'est pas
// garanti : dans les traces ils tombent à la même milliseconde). Firefox, lui, écrit l'annulation en objet : l'erreur est relue. Toute autre erreur de console, exception d'un autre texte, échec hors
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

  /**
   * Firefox écrit la même annulation par `console.error(erreur)` : le texte est « JSHandle@object », l'erreur est un `TypeError` dont le
   * message est celui de Firefox pour un `fetch` coupé (https://developer.mozilla.org/en-US/docs/Web/API/Window/fetch#exceptions ) ou,
   * quand la coupure tombe pendant la lecture du corps de la réponse, « Error in input stream » (relevé dans la trace de l'exécution
   * 52379797412 : l'objet de la ligne « JSHandle@object » valait {name: TypeError, message: Error in input stream}).
   * Exécution 52371635188 : ligne écrite par le même script de Next.js, 25 ms après la requête de navigation, `?_rsc=` sans réponse.
   */
  static isFirefoxFetchError(error: { name: string; message: string }): boolean {
    return (
      error.name === 'TypeError' &&
      /^(NetworkError when attempting to fetch resource\.?|Error in input stream)$/.test(
        error.message,
      )
    );
  }

  /** La ligne de console de WebKit pour un chargement coupé, écrite par un script de Next.js ? (texte et origine seulement) */
  static isLoadFailedLine(message: { type: string; text: string; url: string }): boolean {
    return (
      message.type === 'error' &&
      message.text === LOAD_FAILED_TEXT &&
      message.url.startsWith('http://app.localhost:5173/_next/static/')
    );
  }

  /** Ligne de console « JSHandle@object » écrite par un script de Next.js (Firefox) : à confirmer en relisant l'objet. */
  static isFirefoxObjectLine(message: { type: string; text: string; url: string }): boolean {
    return (
      message.type === 'error' &&
      message.text === 'JSHandle@object' &&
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

/**
 * Une erreur n'est retirée que lorsque DEUX choses sont prouvées, dans n'importe quel ordre et même après le chargement du nouveau
 * document : une navigation la coupait, et sa nature est celle d'un chargement coupé. Une seule des deux, ou aucune : elle reste comptée.
 */
export class Candidate {
  private navigation = false;
  private nature = false;
  private removed = false;
  constructor(private readonly remove: () => void) {}

  proveNavigation(): void {
    this.navigation = true;
    this.settle();
  }

  proveNature(confirmed: boolean): void {
    this.nature = confirmed;
    this.settle();
  }

  private settle(): void {
    if (this.removed || !this.navigation || !this.nature) return;
    this.removed = true;
    this.remove();
  }
}

export interface RouterFetchNoise {
  /** Ajoute `text` à `errors`, sauf si c'est l'annulation décrite plus haut. */
  pageError(error: Error, text: string): void;
  consoleError(message: ConsoleMessage, text: string): void;
}

/**
 * À appeler une fois par page, avant la première navigation. Chromium : tout est ajouté tel quel (et aucun écouteur n'est posé).
 * Événements : https://playwright.dev/docs/api/class-page#page-event-request , #page-event-dom-content-loaded , #page-event-page-error .
 * Une erreur du bon texte est d'abord ajoutée, puis retirée seulement quand la navigation ET (pour Firefox) la lecture de l'erreur la
 * confirment : tant que rien n'est prouvé, elle compte.
 */
export function watchRouterFetchNoise(page: Page, errors: string[]): RouterFetchNoise {
  const engine = page.context().browser()?.browserType().name();
  if (engine !== 'webkit' && engine !== 'firefox') {
    return {
      pageError: (_error, text) => void errors.push(text),
      consoleError: (_message, text) => void errors.push(text),
    };
  }
  const ledger = new NavigationLedger();
  /** Candidats dont la navigation n'est pas encore prouvée (un candidat prouvé n'a plus besoin d'être retrouvé). */
  const candidates = new Map<object, Candidate>();
  const candidate = (id: object, text: string, nature: Promise<boolean> | boolean): void => {
    const entry = new Candidate(() => {
      const at = errors.lastIndexOf(text);
      if (at >= 0) errors.splice(at, 1);
    });
    errors.push(text);
    if (ledger.explain(id, Date.now())) entry.proveNavigation();
    else candidates.set(id, entry);
    if (typeof nature === 'boolean') entry.proveNature(nature);
    // Lecture impossible (document déjà détruit) : rien n'est prouvé, l'erreur reste comptée.
    else
      void nature.then(
        (confirmed) => {
          entry.proveNature(confirmed);
        },
        () => undefined,
      );
  };
  page.on('request', (request: Request) => {
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
    for (const id of ledger.navigationStarted(Date.now())) {
      candidates.get(id)?.proveNavigation();
      candidates.delete(id);
    }
  });
  page.on('domcontentloaded', () => {
    ledger.documentLoaded();
    candidates.clear(); // seuls les candidats sans navigation prouvée sont ici : ils restent comptés
  });
  return {
    pageError: (error, text) => {
      if (NavigationLedger.isCancelledFetchError(error)) candidate(error, text, true);
      else errors.push(text);
    },
    consoleError: (message, text) => {
      const line = { type: message.type(), text: message.text(), url: message.location().url };
      if (NavigationLedger.isTurnstileBlobLine(line)) return;
      if (NavigationLedger.isLoadFailedLine(line)) {
        candidate(message, text, true);
      } else if (engine === 'firefox' && NavigationLedger.isFirefoxObjectLine(line)) {
        const first = message.args()[0];
        const nature =
          first === undefined
            ? Promise.resolve(false)
            : first
                .evaluate((e: unknown) =>
                  e instanceof Error ? { name: e.name, message: e.message } : null,
                )
                .then((e) => e !== null && NavigationLedger.isFirefoxFetchError(e));
        candidate(message, text, nature);
      } else {
        errors.push(text);
      }
    },
  };
}
