// @vitest-environment happy-dom
// TR-ACC-01 : la liste qui a le focus pendant un enregistrement le garde (`aria-disabled`) sans rien changer ; sans focus, `disabled` natif.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SelectField } from './select-field';

afterEach(cleanup);

const options = [
  { value: 'fr', label: 'Français' },
  { value: 'en', label: 'English' },
];

describe('SelectField en attente (TR-ACC-01)', () => {
  it('focalisée au moment de la désactivation : aria-disabled, aucun changement transmis', () => {
    const onChange = vi.fn();
    const view = (disabled: boolean) => (
      <SelectField
        label="Langue"
        value="fr"
        options={options}
        disabled={disabled}
        onChange={onChange}
      />
    );
    const { rerender } = render(view(false));
    const select = screen.getByLabelText('Langue');
    act(() => {
      select.focus();
    });
    rerender(view(true));
    expect(select.getAttribute('aria-disabled')).toBe('true');
    expect(select.hasAttribute('disabled')).toBe(false);
    fireEvent.change(select, { target: { value: 'en' } });
    expect(onChange).not.toHaveBeenCalled();
    act(() => {
      select.blur();
    });
    expect(select.hasAttribute('disabled')).toBe(true);
    expect(select.hasAttribute('aria-disabled')).toBe(false);
  });

  it('hors attente, le changement est transmis', () => {
    const onChange = vi.fn();
    render(<SelectField label="Langue" value="fr" options={options} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Langue'), { target: { value: 'en' } });
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
