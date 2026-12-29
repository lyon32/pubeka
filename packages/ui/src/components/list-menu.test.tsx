// @vitest-environment happy-dom
// Menu de choix : une option indisponible reste lisible avec sa raison mais ne se choisit pas ; le lien du bas est un vrai lien.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installSelectPolyfills } from '../testing/select';
import { ListMenu } from './list-menu';

beforeEach(installSelectPolyfills);
afterEach(cleanup);

function open(onValueChange = vi.fn()) {
  render(
    <>
      <span id="lbl">Page active</span>
      <ListMenu
        labelledBy="lbl"
        menuLabel="Changer de Page"
        value="a"
        emptyLabel="Aucune"
        onValueChange={onValueChange}
        options={[
          { value: 'a', label: 'Boutique A' },
          { value: 'b', label: 'Boutique B' },
          {
            value: 'c',
            label: 'Boutique C',
            description: 'Page perdue chez Meta',
            unavailable: true,
          },
        ]}
        renderFooter={(className) => (
          <a href="/reglages/pages" className={className}>
            Gérer mes Pages
          </a>
        )}
      />
    </>,
  );
  const trigger = screen.getByRole('button', { name: /Page active/ });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  return onValueChange;
}

describe('ListMenu', () => {
  it('choisit une option disponible', () => {
    const onValueChange = open();
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Boutique B' }));
    expect(onValueChange).toHaveBeenCalledWith('b');
  });

  it('une option indisponible porte sa raison, est aria-disabled et ne change rien', () => {
    const onValueChange = open();
    const item = screen.getByRole('menuitemradio', { name: 'Boutique C, Page perdue chez Meta' });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(item);
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('le lien du bas est un vrai lien de la liste', () => {
    open();
    const link = screen.getByRole('menuitem', { name: 'Gérer mes Pages' });
    expect(link.getAttribute('href')).toBe('/reglages/pages');
  });
});
