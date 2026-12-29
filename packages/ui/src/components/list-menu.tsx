'use client';
// Menu de choix Pubeka (DS §5) : même aspect que `Select`, mais bâti sur le menu de radix-ui pour accepter, sous les options, un VRAI
// lien (« Gérer mes Pages ») que la liste `Select` ne peut pas contenir. Clavier : flèches, Entrée, Échap. Une option indisponible reste
// dans l'ordre du clavier, se lit avec sa raison (`aria-disabled`) et ne se choisit pas.
import { Check, ChevronDown } from 'lucide-react';
import { DropdownMenu } from 'radix-ui';
import type { ReactNode } from 'react';
import { cn } from '../lib/cn';

export interface ListMenuOption {
  value: string;
  label: string;
  /** Ligne secondaire (raison, fin d'identifiant). */
  description?: string | undefined;
  /** Visible, grisée, non choisissable. */
  unavailable?: boolean | undefined;
}

export interface ListMenuProps {
  /** Id de l'étiquette visible qui nomme le bouton. */
  labelledBy: string;
  /** Nom de la liste pour un lecteur d'écran. */
  menuLabel: string;
  value: string;
  options: readonly ListMenuOption[];
  onValueChange: (value: string) => void;
  /** Le contenu du bouton quand aucune option n'est choisie. */
  emptyLabel: string;
  /** Lien sous les options : reçoit les classes du ui pour garder le même aspect. */
  renderFooter?: (className: string) => ReactNode;
  className?: string;
}

const ROW = 'flex min-h-11 min-w-0 items-center gap-2 text-left';
const HIGHLIGHT =
  'data-[highlighted]:bg-bg data-[highlighted]:shadow-[inset_3px_0_0_var(--color-focus)] outline-none';

export function ListMenu({
  labelledBy,
  menuLabel,
  value,
  options,
  onValueChange,
  emptyLabel,
  renderFooter,
  className,
}: ListMenuProps): ReactNode {
  const selected = options.find((option) => option.value === value);
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger
        aria-labelledby={labelledBy}
        className={cn(
          ROW,
          'border-field-line bg-panel focus-visible:border-focus data-[state=open]:border-focus w-full rounded-md border px-3 outline-none focus-visible:border-2',
          className,
        )}
      >
        {selected === undefined ? (
          <span className="text-muted min-w-0 flex-1 py-1.5 font-semibold">{emptyLabel}</span>
        ) : (
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate font-semibold" title={selected.label}>
              {selected.label}
            </span>
            {selected.description === undefined ? null : (
              <span className="text-meta text-muted truncate">{selected.description}</span>
            )}
          </span>
        )}
        <ChevronDown aria-hidden="true" className="text-muted size-4 shrink-0" />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          sideOffset={6}
          collisionPadding={12}
          aria-label={menuLabel}
          className="border-line bg-panel text-ink shadow-float z-[60] max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))] w-(--radix-dropdown-menu-trigger-width) min-w-56 overflow-y-auto rounded-md border p-1"
        >
          <DropdownMenu.RadioGroup
            value={value}
            // Radix appelle ce rappel même quand `onSelect` est annulé : une option indisponible est écartée ici.
            onValueChange={(next) => {
              if (options.find((option) => option.value === next)?.unavailable !== true) {
                onValueChange(next);
              }
            }}
          >
            {options.map((option) => (
              <DropdownMenu.RadioItem
                key={option.value}
                value={option.value}
                aria-disabled={option.unavailable === true ? true : undefined}
                aria-label={
                  option.description === undefined
                    ? option.label
                    : `${option.label}, ${option.description}`
                }
                onSelect={(event) => {
                  if (option.unavailable === true) event.preventDefault();
                }}
                className={cn(
                  ROW,
                  HIGHLIGHT,
                  'rounded-sm py-1.5 pr-2 pl-3 select-none',
                  option.unavailable === true ? 'text-muted cursor-not-allowed' : 'cursor-pointer',
                )}
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-base" title={option.label}>
                    {option.label}
                  </span>
                  {option.description === undefined ? null : (
                    <span className="text-meta text-muted truncate">{option.description}</span>
                  )}
                </span>
                <DropdownMenu.ItemIndicator>
                  <Check aria-hidden="true" className="text-ink size-4 shrink-0" />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
          {renderFooter === undefined ? null : (
            <>
              <DropdownMenu.Separator className="bg-line my-1 h-px" />
              <DropdownMenu.Item asChild>
                {renderFooter(
                  cn(
                    ROW,
                    HIGHLIGHT,
                    'rounded-sm px-3 py-1.5 text-base font-semibold underline underline-offset-4',
                  ),
                )}
              </DropdownMenu.Item>
            </>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
