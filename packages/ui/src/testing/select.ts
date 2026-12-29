// Aides de test pour `Select` : elles pilotent la vraie liste (ouverture au clavier, choix d'une option),
// jamais la valeur à la main. À importer par `@pubeka/ui/testing` dans les tests de composants uniquement.
import { fireEvent, screen, within } from '@testing-library/react';

class NoopObserver {
  observe(): void {
    // happy-dom ne mesure rien : la liste n'a pas besoin d'observer sa taille.
  }
  unobserve(): void {
    // idem
  }
  disconnect(): void {
    // idem
  }
}

/** happy-dom n'a pas ces API que Radix utilise pour placer et faire défiler la liste. */
export function installSelectPolyfills(): void {
  const element = Element.prototype as unknown as Record<string, unknown>;
  for (const [name, fn] of [
    ['scrollIntoView', () => undefined],
    ['hasPointerCapture', () => false],
    ['releasePointerCapture', () => undefined],
    ['setPointerCapture', () => undefined],
  ] as const) {
    if (typeof element[name] !== 'function') element[name] = fn;
  }
  const g = globalThis as unknown as Record<string, unknown>;
  if (typeof g.ResizeObserver !== 'function') g.ResizeObserver = NoopObserver;
}

function trigger(label: string, index = 0): HTMLElement {
  const found = screen.getAllByRole('combobox', { name: label })[index];
  if (found === undefined) throw new Error(`Liste introuvable : ${label}`);
  return found;
}

/** Ouvre la liste comme au clavier (Entrée) et rend ses options. */
export function openSelect(label: string, index = 0): HTMLElement[] {
  installSelectPolyfills();
  fireEvent.keyDown(trigger(label, index), { key: 'Enter' });
  return within(screen.getByRole('listbox')).getAllByRole('option');
}

/** Textes (nom puis ligne secondaire) des options, liste ouverte puis refermée. */
export function optionTexts(label: string): string[] {
  const texts = openSelect(label).map((option) => option.textContent);
  fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
  return texts;
}

/** Choisit l'option dont le nom commence par `name` (ou répond à l'expression). */
export function chooseOption(label: string, name: string | RegExp, index = 0): void {
  const option = openSelect(label, index).find((o) =>
    typeof name === 'string' ? o.textContent.startsWith(name) : name.test(o.textContent),
  );
  if (option === undefined) throw new Error(`Option introuvable : ${String(name)}`);
  fireEvent.click(option);
}

/** Texte affiché dans la liste fermée. */
export function selectedText(label: string): string {
  return trigger(label).textContent;
}
