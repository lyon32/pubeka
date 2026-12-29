// @vitest-environment happy-dom
// TR-ACC-01 : la liste qui a le focus pendant un enregistrement le garde (`aria-disabled`) sans rien changer ni s'ouvrir.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chooseOption,
  installSelectPolyfills,
  openSelect,
  optionTexts,
  selectedText,
} from '../testing/select';
import { Select, type SelectOption } from './select';

beforeEach(installSelectPolyfills);
afterEach(cleanup);

const options: SelectOption[] = [
  { value: 'fr', label: 'Français' },
  { value: 'en', label: 'English' },
];

describe('Select en attente (TR-ACC-01)', () => {
  it('focalisée au moment de la désactivation : aria-disabled, ne s’ouvre pas, aucun changement transmis', () => {
    const onValueChange = vi.fn();
    const view = (disabled: boolean): ReactNode => (
      <Select
        label="Langue"
        value="fr"
        options={options}
        disabled={disabled}
        onValueChange={onValueChange}
      />
    );
    const { rerender } = render(view(false));
    const trigger = screen.getByRole('combobox', { name: 'Langue' });
    act(() => {
      trigger.focus();
    });
    rerender(view(true));
    expect(trigger.getAttribute('aria-disabled')).toBe('true');
    expect(trigger.hasAttribute('disabled')).toBe(false);
    expect(document.activeElement).toBe(trigger);
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onValueChange).not.toHaveBeenCalled();
    act(() => {
      trigger.blur();
    });
    expect(trigger.hasAttribute('disabled')).toBe(true);
    expect(trigger.hasAttribute('aria-disabled')).toBe(false);
  });
});

function Harness({ initial = 'fr' }: { initial?: string }): ReactNode {
  const [value, setValue] = useState(initial);
  return <Select label="Langue" value={value} options={options} onValueChange={setValue} />;
}

describe('Select, usage normal', () => {
  it('la valeur choisie s’affiche dès le premier rendu, sans attendre l’ouverture', () => {
    render(<Harness />);
    expect(selectedText('Langue')).toBe('Français');
  });

  it('choisir une option, par la vraie liste, change la valeur et rend le focus à la liste', () => {
    render(<Harness />);
    chooseOption('Langue', 'English');
    expect(selectedText('Langue')).toBe('English');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('une option à valeur vide devient le texte d’invite, sans erreur Radix', () => {
    const onValueChange = vi.fn();
    render(
      <Select
        label="Ton"
        value=""
        placeholder="Aucun"
        clearable
        options={[{ value: 'warm', label: 'Chaleureux' }]}
        onValueChange={onValueChange}
      />,
    );
    expect(selectedText('Ton')).toBe('Aucun');
    chooseOption('Ton', 'Chaleureux');
    expect(onValueChange).toHaveBeenLastCalledWith('warm');
  });

  it('revenir à « rien » renvoie la valeur vide', () => {
    const onValueChange = vi.fn();
    render(
      <Select
        label="Ton"
        value="warm"
        placeholder="Aucun"
        clearable
        options={[{ value: 'warm', label: 'Chaleureux' }]}
        onValueChange={onValueChange}
      />,
    );
    chooseOption('Ton', 'Aucun');
    expect(onValueChange).toHaveBeenLastCalledWith('');
  });

  it('deux comptes « lyon » et « Lyon » se distinguent dans la liste et une fois choisis', () => {
    const accounts: SelectOption[] = [
      { value: 'a', label: 'lyon', description: 'act_111 · XAF' },
      { value: 'b', label: 'Lyon', description: 'act_222 · USD' },
    ];
    render(<Select label="Compte" value="b" options={accounts} />);
    expect(selectedText('Compte')).toBe('Lyonact_222 · USD');
    // Lecteur d'écran : le nom de chaque option contient aussi sa ligne secondaire.
    expect(openSelect('Compte').map((o) => o.getAttribute('aria-label'))).toEqual([
      'lyon, act_111 · XAF',
      'Lyon, act_222 · USD',
    ]);
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    expect(optionTexts('Compte')).toEqual(['lyonact_111 · XAF', 'Lyonact_222 · USD']);
  });

  it('une option désactivable ne se choisit pas', () => {
    const onValueChange = vi.fn();
    render(
      <Select
        label="Page"
        value="a"
        onValueChange={onValueChange}
        options={[
          { value: 'a', label: 'Page A' },
          { value: 'b', label: 'Page B', disabled: true },
        ]}
      />,
    );
    const items = openSelect('Page');
    expect(items[1]?.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(items[1]!);
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('Entrée tenue appuyée sur une option ne choisit pas en boucle', () => {
    const onValueChange = vi.fn();
    render(<Select label="Langue" value="fr" options={options} onValueChange={onValueChange} />);
    const items = openSelect('Langue');
    fireEvent.keyDown(items[1]!, { key: 'Enter', repeat: true });
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('l’erreur est annoncée et liée à la liste', () => {
    render(<Select label="Pays" value="" options={options} error="Choisis ton pays." />);
    const trigger = screen.getByRole('combobox', { name: 'Pays' });
    expect(trigger.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('Choisis ton pays.').id).toBe(trigger.getAttribute('aria-describedby'));
  });

  it('options et valeur qui changent ensemble dans un formulaire : aucun changement vide parasite (pays puis monnaie)', () => {
    const onValueChange = vi.fn();
    const view = (value: string, list: SelectOption[]): ReactNode => (
      <form>
        <Select
          label="Monnaie"
          name="currency"
          value={value}
          options={list}
          onValueChange={onValueChange}
        />
      </form>
    );
    const { rerender } = render(
      view('XAF', [
        { value: 'XAF', label: 'FCFA (XAF)' },
        { value: 'XOF', label: 'FCFA (XOF)' },
      ]),
    );
    rerender(view('NGN', [{ value: 'NGN', label: 'naira (NGN)' }]));
    expect(selectedText('Monnaie')).toBe('naira (NGN)');
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('option choisie avec description : nom et description sur deux lignes, description entière (jamais tronquée)', () => {
    const id = 'act_12345678901234567 · USD';
    render(
      <Select
        label="Compte"
        value="a"
        options={[{ value: 'a', label: 'Un nom de compte très long', description: id }]}
      />,
    );
    const trigger = screen.getByRole('combobox', { name: 'Compte' });
    const name = screen.getByText('Un nom de compte très long');
    const description = screen.getByText(id);
    expect(name.parentElement).toBe(description.parentElement);
    expect(name.parentElement?.className).toContain('flex-col');
    expect(name.className).toContain('truncate');
    expect(description.className).not.toContain('truncate');
    expect(trigger.className).toContain('min-h-12');
  });
});
