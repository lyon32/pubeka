'use client';
import { useState, type FocusEvent, type MouseEvent } from 'react';

/**
 * Désactiver pendant une action en attente sans perdre le focus (TR-ACC-01). Un contrôle qui a le focus et reçoit l'attribut natif
 * `disabled` le perd : Chrome le rend à BODY, et le clavier repart du haut de la page. Tant que le contrôle a le focus, on le garde donc
 * focalisable en `aria-disabled="true"` (APG, « Focusability of disabled controls ») ; l'appelant NE DOIT RIEN FAIRE quand `soft` est
 * vrai (ce hook neutralise le clic ; pour un champ, l'appelant ignore aussi `onChange`). Le focus parti, ou `disabled` redevenu faux,
 * l'attribut natif reprend. À réutiliser partout : ne pas recopier cette logique.
 */
export function useFocusSafeDisabled<E extends Element>(
  disabled: boolean | undefined,
  handlers: {
    onClick?: ((event: MouseEvent<E>) => void) | undefined;
    onFocus?: ((event: FocusEvent<E>) => void) | undefined;
    onBlur?: ((event: FocusEvent<E>) => void) | undefined;
  } = {},
) {
  const [focused, setFocused] = useState(false);
  const soft = disabled === true && focused;
  return {
    soft,
    disabled: soft ? undefined : disabled,
    'aria-disabled': soft ? (true as const) : undefined,
    onClick: (event: MouseEvent<E>): void => {
      if (soft) {
        event.preventDefault();
        return;
      }
      handlers.onClick?.(event);
    },
    onFocus: (event: FocusEvent<E>): void => {
      setFocused(true);
      handlers.onFocus?.(event);
    },
    onBlur: (event: FocusEvent<E>): void => {
      // Fenêtre ou onglet qui perd le focus (autre application) : `blur` part, mais le contrôle reste `document.activeElement` ; on garde
      // l'état, sinon `disabled` natif s'applique et le focus est perdu au retour. Un vrai départ du focus change `activeElement`.
      if (document.activeElement !== event.currentTarget) setFocused(false);
      handlers.onBlur?.(event);
    },
  };
}
