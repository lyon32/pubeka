'use client';
// Champ d'un formulaire d'accès. Ces pages arrivent déjà dessinées par le serveur : sur un téléphone lent, la personne tape avant
// que React ne les active. Avec `value={…}` (champ contrôlé), React remettait alors la valeur vide et effaçait la saisie. Le champ
// garde donc sa propre valeur (non contrôlé), et l'état la reprend dès l'activation.
import { useCallback, useState, type ChangeEvent } from 'react';

export interface TypedField {
  value: string;
  /** À étaler sur le champ : `<Field {...email.input} />`. */
  input: {
    ref: (element: HTMLInputElement | null) => void;
    onChange: (event: ChangeEvent<HTMLInputElement>) => void;
  };
}

export function useTypedField(): TypedField {
  const [value, setValue] = useState('');
  const ref = useCallback((element: HTMLInputElement | null) => {
    if (element !== null) setValue(element.value);
  }, []);
  const onChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setValue(event.target.value);
  }, []);
  return { value, input: { ref, onChange } };
}
