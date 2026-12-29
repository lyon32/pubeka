// Liste déroulante native à étiquette encastrée (DS §5, même apparence que `Field`). Le
// contrôle natif garde le clavier, le lecteur d'écran et le sélecteur du téléphone.
import { cn, useFocusSafeDisabled } from '@pubeka/ui';
import { useId, type ComponentProps, type ReactNode } from 'react';

export type SelectFieldProps = Omit<ComponentProps<'select'>, 'id'> & {
  label: string;
  error?: ReactNode;
  options: readonly { value: string; label: string }[];
  placeholder?: string;
};

export function SelectField({
  label,
  error,
  options,
  placeholder,
  className,
  disabled,
  onChange,
  onFocus,
  onBlur,
  ...props
}: SelectFieldProps): ReactNode {
  const id = useId();
  // Désactivé pendant une action en attente : la liste garde le focus (`aria-disabled`, TR-ACC-01) sans rien changer ni s'ouvrir.
  const safe = useFocusSafeDisabled<HTMLSelectElement>(disabled, { onFocus, onBlur });
  const errorId = `${id}-error`;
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
        <select
          id={id}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          className="text-ink h-full min-w-0 flex-1 rounded-md bg-transparent px-4 text-base outline-none"
          {...props}
          disabled={safe.disabled}
          aria-disabled={safe['aria-disabled']}
          onFocus={safe.onFocus}
          onBlur={safe.onBlur}
          onMouseDown={(event) => {
            if (safe.soft) event.preventDefault();
          }}
          onKeyDown={(event) => {
            if (safe.soft && event.key !== 'Tab') event.preventDefault();
          }}
          onChange={(event) => {
            if (!safe.soft) onChange?.(event);
          }}
        >
          {placeholder === undefined ? null : <option value="">{placeholder}</option>}
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
      {error ? (
        <p id={errorId} className="text-meta text-error font-semibold">
          {error}
        </p>
      ) : null}
    </div>
  );
}
