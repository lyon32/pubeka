'use client';
// Liste de choix « garde-en au plus N » : cases à cocher, ou boutons ronds quand un seul choix est permis (on remplace, on n'empile pas).
// Rien n'est jamais présélectionné ici : l'état vient de l'appelant. Au maximum atteint, les autres cases sont grisées : on ne peut pas
// en choisir trop. Cibles de 44 px au moins ; le compteur est annoncé aux lecteurs d'écran.
import { cn } from '@pubeka/ui';
import { useId, type ReactNode } from 'react';

export interface ChoiceItem {
  id: string;
  label: string;
  /** Ligne secondaire (e-mail, état actuel). */
  hint?: string | undefined;
  /** Visible, grisé, non cochable, jamais compté (Page perdue chez Meta). */
  unavailable?: boolean | undefined;
}

export function ChoiceList({
  legend,
  items,
  selected,
  max,
  exclusive = false,
  counter,
  limitHint,
  onToggle,
}: {
  legend: string;
  items: readonly ChoiceItem[];
  selected: readonly string[];
  max: number;
  /** Un seul choix, qu'on remplace (boutons ronds) ; sinon des cases qu'on peut toutes décocher. */
  exclusive?: boolean;
  /** « 1 sur 1 choisie », déjà traduit. */
  counter: string;
  /** Dit quoi faire quand le maximum est atteint (cases grisées). */
  limitHint: string;
  onToggle: (id: string) => void;
}): ReactNode {
  const name = useId();
  const single = exclusive;
  const full = selected.length >= max;
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="flex w-full items-baseline justify-between gap-3 pb-1">
        <span className="font-semibold">{legend}</span>
        <span role="status" className="text-meta text-muted font-semibold tabular-nums">
          {counter}
        </span>
      </legend>
      <ul className="flex flex-col gap-2">
        {items.map((item) => {
          const checked = selected.includes(item.id);
          const blocked = (!single && full && !checked) || item.unavailable === true;
          return (
            <li key={item.id}>
              <label
                className={cn(
                  'has-[:focus-visible]:outline-focus flex min-h-11 items-center gap-3 rounded-md border px-3 py-2 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2',
                  checked ? 'border-focus bg-panel border-2' : 'border-field-line',
                  blocked ? 'text-muted cursor-not-allowed opacity-60' : 'cursor-pointer',
                )}
              >
                <input
                  type={single ? 'radio' : 'checkbox'}
                  name={name}
                  checked={checked}
                  disabled={blocked}
                  onChange={() => {
                    onToggle(item.id);
                  }}
                  className="accent-focus size-5 shrink-0 focus-visible:outline-none"
                />
                <span className="flex min-w-0 flex-col">
                  <span className="truncate font-semibold">{item.label}</span>
                  {item.hint === undefined ? null : (
                    <span className="text-meta text-muted truncate">{item.hint}</span>
                  )}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {full && !single ? <p className="text-meta text-muted">{limitHint}</p> : null}
    </fieldset>
  );
}
