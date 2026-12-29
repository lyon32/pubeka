'use client';
// TR-ACC-01, WCAG 2.4.3 : le bouton que la personne vient d'activer AU CLAVIER disparaît (remplacé par un autre, ou toute l'étape
// change) et le navigateur rend le focus à BODY : le clavier repart du haut de la page. Un seul mécanisme, posé une fois sur `main` :
// on retient le bouton ou le lien activé ; si, après un changement du contenu, le focus est sur BODY, il va au titre du bloc, sinon au
// titre `h1` de la page, sinon à `main`. JAMAIS à un autre bouton : une touche Entrée gardée appuyée ou répétée l'activerait (publier,
// payer). Le contrôle activé lui-même n'est rendu que s'il est le même élément, actif, avec le même nom (React réutilise parfois un
// nœud pour une autre action). Jamais volé : rien n'est retenu au premier chargement, à la souris ou au doigt, ni quand le statut
// change tout seul ; dès que le focus ou le pointeur va ailleurs, on n'y touche plus.
import { useEffect, useRef, type RefObject } from 'react';

const CONTROL = 'button, a[href], [role="button"]';
const HEADING = 'h1, h2, h3, [role="status"]';
const NATIVE = 'button, a[href], input, select, textarea';

/** Le dernier bouton ou lien activé au clavier, son nom, et le bloc qui le portait. */
let armed: { control: Element; name: string; block: Element | null; onRoot: boolean } | null = null;

const nameOf = (element: Element): string =>
  (element.getAttribute('aria-label') ?? element.textContent).trim();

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

/**
 * On ne retient que l'activation au CLAVIER (Entrée, Espace) : le contrôle a le focus et le clic n'a aucun compteur (`detail === 0`).
 * À la souris ou au doigt, `detail` vaut au moins 1 ; Safari ne focalise pas un bouton cliqué : le mécanisme ne fait rien.
 */
const arm = (event: Event): void => {
  const control =
    event.target instanceof Element && event instanceof MouseEvent && event.detail === 0
      ? event.target.closest(CONTROL)
      : null;
  armed =
    control !== null && control === document.activeElement
      ? { control, name: nameOf(control), block: control.parentElement, onRoot: false }
      : null;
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
  if (armed === null) return;
  // Posé sur `main` faute de titre (l'étape se charge) : dès qu'un titre apparaît, le focus y va.
  const waiting = armed.onRoot && document.activeElement === root;
  if (!lost() && !waiting) return;
  const { control, name, block } = armed;
  const inBlock = block !== null && block.isConnected && root.contains(block) ? block : null;
  const same =
    control.isConnected &&
    control.matches(CONTROL) &&
    !control.matches(':disabled') &&
    nameOf(control) === name;
  const target =
    (same ? control : null) ??
    inBlock?.querySelector<HTMLElement>(HEADING) ??
    root.querySelector<HTMLElement>('h1') ??
    root;
  const found = target instanceof HTMLElement ? target : root;
  if (waiting && found === root) return;
  focusOn(found);
  // Le changement peut se faire en deux temps (l'écran se met à jour, puis la page change) : on reste attentif au nouveau focus.
  armed = {
    control: found,
    name: nameOf(found),
    block: found.parentElement,
    onRoot: found === root,
  };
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
    // Un clic, un toucher : la personne passe à la souris, plus rien n'est retenu.
    document.addEventListener('pointerdown', disarm, true);
    const observer = new MutationObserver(() => {
      rescue(root);
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      document.removeEventListener('click', arm, true);
      document.removeEventListener('focusin', personMoved);
      document.removeEventListener('pointerdown', disarm, true);
      observer.disconnect();
      disarm();
    };
  }, []);
  return ref;
}
