'use client';
// TR-ACC-01, WCAG 2.4.3 : le bouton que la personne vient d'activer disparaît (remplacé par un autre, ou toute l'étape change) et le
// navigateur rend le focus à BODY : le clavier repart du haut de la page. Un seul mécanisme, posé une fois sur `main` : on retient
// le bouton ou le lien activé ; si, après un changement du contenu, le focus est sur BODY, il va au contrôle qui le remplace dans
// son bloc, sinon au titre du bloc, sinon au titre `h1` de la page, sinon à `main`. Jamais volé : rien n'est retenu au premier
// chargement ni quand le statut change tout seul, et dès que le focus va ailleurs (champ, fenêtre) on n'y touche plus.
import { useEffect, useRef, type RefObject } from 'react';

const REPLACEMENT = 'button, a[href]';
const HEADING = 'h1, h2, h3, [role="status"]';
const NATIVE = 'button, a[href], input, select, textarea';

/** Le dernier bouton ou lien activé par la personne, et le bloc qui le portait. */
let armed: { control: Element; block: Element | null } | null = null;

const lost = (): boolean =>
  document.activeElement === null || document.activeElement === document.body;

/** Vrai pendant que NOUS déplaçons le focus : ce n'est pas la personne qui va ailleurs. */
let moving = false;

const disarm = (): void => {
  armed = null;
};

/** La personne met le focus ailleurs (champ, fenêtre) : on n'y touche plus. */
const personMoved = (): void => {
  if (!moving) disarm();
};

const arm = (event: Event): void => {
  const control =
    event.target instanceof Element
      ? event.target.closest('button, a[href], [role="button"]')
      : null;
  armed = control === null ? null : { control, block: control.parentElement };
};

function focusOn(element: HTMLElement): void {
  // Un titre ou un message n'est pas focalisable de lui-même : comme `main`, il l'est par programme et sans contour.
  if (!element.hasAttribute('tabindex') && !element.matches(NATIVE)) {
    element.setAttribute('tabindex', '-1');
    element.classList.add('outline-none');
  }
  const box = element.getBoundingClientRect();
  // Déjà à l'écran : le focus ne fait pas défiler la page.
  moving = true;
  element.focus({ preventScroll: box.top >= 0 && box.bottom <= window.innerHeight });
  moving = false;
}

function rescue(root: HTMLElement): void {
  if (armed === null || !lost()) return;
  const { control, block } = armed;
  const inBlock = block !== null && block.isConnected && root.contains(block) ? block : null;
  const replacement = inBlock?.querySelector<HTMLElement>(REPLACEMENT) ?? null;
  // Le remplaçant est encore désactivé (action en cours) : on attend qu'il s'active, le focus ira alors sur lui.
  if (replacement?.matches(':disabled') === true) return;
  const target =
    (control.isConnected && control.matches(REPLACEMENT) && !control.matches(':disabled')
      ? control
      : null) ??
    replacement ??
    inBlock?.querySelector<HTMLElement>(HEADING) ??
    root.querySelector<HTMLElement>('h1') ??
    root;
  const found = target instanceof HTMLElement ? target : root;
  focusOn(found);
  // Le changement peut se faire en deux temps (l'écran se met à jour, puis la page change) : on reste attentif au nouveau focus.
  armed = { control: found, block: found.parentElement };
}

/** À poser sur l'élément `main` de l'application (une seule fois). */
export function useFocusRescue(): RefObject<HTMLElement | null> {
  const ref = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const root = ref.current;
    if (root === null) return undefined;
    // Capture : le bouton est lu avant que son gestionnaire ne change l'écran.
    document.addEventListener('click', arm, true);
    document.addEventListener('focusin', personMoved);
    const observer = new MutationObserver(() => {
      rescue(root);
    });
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled'],
    });
    return () => {
      document.removeEventListener('click', arm, true);
      document.removeEventListener('focusin', personMoved);
      observer.disconnect();
      disarm();
    };
  }, []);
  return ref;
}
