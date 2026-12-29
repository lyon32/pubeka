'use client';
import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '../lib/cn';
import { useFocusSafeDisabled } from '../lib/use-focus-safe-disabled';

// DS §5 : principal (Lime, un seul par écran), secondaire (inversé), discret (bordure).
// Hauteur 44 px sur téléphone, 48 px au-delà ; cible tactile ≥ 44 px (TR-ACC-03).
export const buttonVariants = cva(
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-md px-5 py-2 text-center text-base font-bold transition-colors motion-reduce:transition-none disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&_svg]:size-5 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        primary: 'bg-accent text-on-accent hover:bg-accent-hover',
        secondary: 'bg-ink text-bg hover:opacity-90',
        quiet: 'border border-field-line bg-transparent text-ink hover:bg-panel',
      },
      size: {
        md: 'sm:min-h-12',
        sm: 'px-4 text-sm',
        icon: 'size-11 px-0 py-0',
      },
    },
    defaultVariants: { variant: 'primary', size: 'md' },
  },
);

export type ButtonProps = ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & { asChild?: boolean };

/**
 * Un bouton focalisé qui se désactive pendant une action en attente reste focalisable en `aria-disabled` et ne fait rien (clic, Entrée,
 * Espace, envoi du formulaire) : voir `useFocusSafeDisabled`. `asChild` (lien, ou bouton d'un parent comme DialogClose) : l'enfant garde
 * ses propres gestionnaires, que Slot appelle avant les nôtres ; on n'y neutralise rien et `disabled` est transmis tel quel.
 */
export function Button({
  className,
  variant,
  size,
  asChild = false,
  disabled,
  onClick,
  onFocus,
  onBlur,
  onKeyDown,
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot.Root : 'button';
  const safe = useFocusSafeDisabled<HTMLButtonElement>(disabled, {
    onClick,
    onFocus,
    onBlur,
    onKeyDown,
  });
  return (
    <Comp
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
      {...(asChild
        ? { disabled, 'aria-disabled': props['aria-disabled'], onClick, onFocus, onBlur, onKeyDown }
        : {
            disabled: safe.disabled,
            'aria-disabled': safe['aria-disabled'] ?? props['aria-disabled'],
            onClick: safe.onClick,
            onFocus: safe.onFocus,
            onBlur: safe.onBlur,
            onKeyDown: safe.onKeyDown,
          })}
    />
  );
}
