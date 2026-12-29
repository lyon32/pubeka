'use client';
// Liste déroulante Pubeka (DS §5) : même boîte à étiquette encastrée que `Field`, liste propre à la marque
// (pas la liste du navigateur). Bâtie sur `Select` de radix-ui : flèches, Entrée, Espace, Échap, Début, Fin et
// premières lettres (recherche par saisie) viennent de Radix ; lecteur d'écran : rôle `combobox` + `listbox`.
import { Check, ChevronDown } from 'lucide-react';
import { Select as SelectPrimitive } from 'radix-ui';
import { useId, type FocusEvent, type ReactNode } from 'react';
import { cn } from '../lib/cn';
import { useFocusSafeDisabled } from '../lib/use-focus-safe-disabled';

export interface SelectOption {
  value: string;
  label: string;
  /** Ligne secondaire, plus petite (identifiant, devise, mention). Affichée aussi une fois l'option choisie. */
  description?: string;
  /** Option visible mais non choisissable (« Hors de ta formule »). */
  disabled?: boolean;
}

export interface SelectProps {
  label: string;
  value: string;
  options: readonly SelectOption[];
  onValueChange?: (value: string) => void;
  /** Texte quand aucune valeur n'est choisie (valeur vide). */
  placeholder?: string;
  /** Avec un `placeholder`, le propose aussi comme choix pour revenir à « rien ». */
  clearable?: boolean;
  error?: ReactNode;
  disabled?: boolean;
  name?: string;
  required?: boolean;
  autoComplete?: string;
  className?: string;
  onBlur?: (event: FocusEvent<HTMLButtonElement>) => void;
  onFocus?: (event: FocusEvent<HTMLButtonElement>) => void;
}

// Radix refuse une option de valeur vide : on la remplace par un jeton interne, jamais vu de l'extérieur.
const EMPTY = '__pubeka_empty__';
const toInner = (value: string): string => (value === '' ? EMPTY : value);
const toOuter = (value: string): string => (value === EMPTY ? '' : value);

export function Select({
  label,
  value,
  options,
  onValueChange,
  placeholder,
  clearable,
  error,
  disabled,
  name,
  required,
  autoComplete,
  className,
  onBlur,
  onFocus,
}: SelectProps): ReactNode {
  const id = useId();
  const errorId = `${id}-error`;
  // Désactivé pendant une action en attente : la liste garde le focus (`aria-disabled`, TR-ACC-01) sans rien changer ni s'ouvrir.
  const safe = useFocusSafeDisabled<HTMLButtonElement>(disabled, { onFocus, onBlur });
  const selected = options.find((option) => option.value === value && value !== '');
  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      <div
        className={cn(
          'border-field-line bg-panel focus-within:border-focus relative flex h-12 items-center rounded-md border focus-within:border-2',
          error ? 'border-error border-2' : null,
        )}
      >
        <label
          htmlFor={id}
          className="bg-panel text-muted absolute -top-2.5 left-3 px-1 text-xs font-semibold"
        >
          {label}
        </label>
        <SelectPrimitive.Root
          value={value}
          onValueChange={(next) => {
            // Radix ne choisit jamais « vide » (le choix « rien » passe par EMPTY). Dans un formulaire, son <select> caché émet un
            // changement vide quand les options et la valeur changent ensemble (pays puis monnaie) : on l'ignore.
            if (next === '' || safe.soft) return;
            onValueChange?.(toOuter(next));
          }}
          {...(name === undefined ? {} : { name })}
          {...(required === undefined ? {} : { required })}
          {...(autoComplete === undefined ? {} : { autoComplete })}
        >
          <SelectPrimitive.Trigger
            id={id}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            aria-disabled={safe['aria-disabled']}
            disabled={safe.disabled}
            className="text-ink flex h-full min-w-0 flex-1 items-center gap-2 rounded-md bg-transparent px-4 text-left text-base outline-none disabled:opacity-60 [&>span:first-child]:min-w-0 [&>span:first-child]:flex-1 [&>span:first-child]:truncate"
            onFocus={safe.onFocus}
            onBlur={safe.onBlur}
            onClick={safe.onClick}
            onKeyDown={(event) => {
              if (safe.soft && event.key !== 'Tab') event.preventDefault();
              else safe.onKeyDown(event);
            }}
            onPointerDown={(event) => {
              if (safe.soft) event.preventDefault();
            }}
          >
            {/* Radix ignore `className` sur Value : la mise en page est sur le span intérieur, et le span de Radix peut rétrécir. */}
            <SelectPrimitive.Value placeholder={placeholder ?? ''}>
              {selected === undefined ? null : (
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate">{selected.label}</span>
                  {selected.description === undefined ? null : (
                    <span className="text-meta text-muted min-w-0 truncate">
                      {selected.description}
                    </span>
                  )}
                </span>
              )}
            </SelectPrimitive.Value>
            <SelectPrimitive.Icon asChild>
              <ChevronDown aria-hidden="true" className="text-muted size-4 shrink-0" />
            </SelectPrimitive.Icon>
          </SelectPrimitive.Trigger>
          <SelectPrimitive.Portal>
            <SelectPrimitive.Content
              position="popper"
              tabIndex={0}
              sideOffset={6}
              collisionPadding={12}
              className="border-line bg-panel text-ink shadow-float z-[60] max-h-[min(20rem,var(--radix-select-content-available-height))] w-(--radix-select-trigger-width) min-w-48 overflow-y-auto rounded-md border outline-none"
            >
              <SelectPrimitive.Viewport className="p-1" style={{ overflow: 'visible' }}>
                {clearable === true && placeholder !== undefined ? (
                  <Item option={{ value: '', label: placeholder }} muted />
                ) : null}
                {options.map((option) => (
                  <Item key={option.value} option={option} />
                ))}
              </SelectPrimitive.Viewport>
            </SelectPrimitive.Content>
          </SelectPrimitive.Portal>
        </SelectPrimitive.Root>
      </div>
      {error ? (
        <p id={errorId} className="text-meta text-error font-semibold">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function Item({ option, muted }: { option: SelectOption; muted?: boolean }): ReactNode {
  return (
    <SelectPrimitive.Item
      value={toInner(option.value)}
      textValue={option.label}
      // Radix nomme l'option par son seul libellé : « lyon » et « Lyon » se liraient pareil. La ligne secondaire fait partie du nom.
      aria-labelledby={undefined}
      aria-label={
        option.description === undefined ? option.label : `${option.label}, ${option.description}`
      }
      {...(option.disabled === undefined ? {} : { disabled: option.disabled })}
      // Entrée ou Espace tenue : une activation par appui, sinon la liste se rouvre et rechange la valeur en boucle.
      onKeyDown={(event) => {
        if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
      }}
      className={cn(
        'data-[highlighted]:bg-bg flex min-h-11 cursor-pointer items-center gap-3 rounded-sm py-1.5 pr-2 pl-3 outline-none select-none data-[highlighted]:shadow-[inset_3px_0_0_var(--color-focus)]',
        'data-[disabled]:text-muted data-[disabled]:cursor-not-allowed',
        muted ? 'text-muted' : null,
      )}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <SelectPrimitive.ItemText>
          <span className="block truncate text-base">{option.label}</span>
        </SelectPrimitive.ItemText>
        {option.description === undefined ? null : (
          <span className="text-meta text-muted truncate">{option.description}</span>
        )}
      </span>
      <SelectPrimitive.ItemIndicator>
        <Check aria-hidden="true" className="text-ink size-4 shrink-0" />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  );
}
