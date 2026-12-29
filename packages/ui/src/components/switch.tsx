'use client';
import { Switch as SwitchPrimitive } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '../lib/cn';
import { useFocusSafeDisabled } from '../lib/use-focus-safe-disabled';

/** Interrupteur 40×24 (DS §5) ; activé = Obsidienne (clair) / Lime (sombre). Cible tactile 44 px. */
export function Switch({
  className,
  disabled,
  onClick,
  onFocus,
  onBlur,
  onKeyDown,
  ...props
}: ComponentProps<typeof SwitchPrimitive.Root>) {
  // Désactivé pendant une attente : il garde le focus en `aria-disabled` et ne bascule plus (TR-ACC-01).
  const safe = useFocusSafeDisabled<HTMLButtonElement>(disabled, {
    onClick,
    onFocus,
    onBlur,
    onKeyDown,
  });
  return (
    <SwitchPrimitive.Root
      className={cn(
        'group relative inline-flex h-11 w-12 shrink-0 cursor-pointer items-center justify-center rounded-md disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
        className,
      )}
      {...props}
      disabled={safe.disabled}
      aria-disabled={safe['aria-disabled'] ?? props['aria-disabled']}
      onClick={safe.onClick}
      onFocus={safe.onFocus}
      onBlur={safe.onBlur}
      onKeyDown={safe.onKeyDown}
    >
      <span
        aria-hidden="true"
        className="rounded-pill border-field-line bg-line group-data-[state=checked]:border-focus group-data-[state=checked]:bg-focus flex h-6 w-10 items-center border p-0.5 transition-colors motion-reduce:transition-none"
      >
        <SwitchPrimitive.Thumb className="rounded-pill bg-bg block size-4.5 transition-transform data-[state=checked]:translate-x-4 motion-reduce:transition-none" />
      </span>
    </SwitchPrimitive.Root>
  );
}
