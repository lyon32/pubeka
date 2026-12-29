'use client';
import { X } from 'lucide-react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { type ComponentProps, useRef } from 'react';
import { cn } from '../lib/cn';

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export type DialogContentProps = ComponentProps<typeof DialogPrimitive.Content> & {
  /** Nom accessible du bouton de fermeture (texte traduit fourni par l'appelant). */
  closeLabel: string;
};

/** Modale : seule surface avec une ombre (DS §4). */
export function DialogContent({
  className,
  children,
  closeLabel,
  onOpenAutoFocus,
  onCloseAutoFocus,
  ...props
}: DialogContentProps) {
  // Radix ne rend le focus qu'à un `DialogTrigger`. Une fenêtre pilotée par `open` n'en a pas : le focus tombait sur BODY. On retient donc
  // l'élément qui l'avait à l'ouverture (Radix n'a encore rien déplacé à ce moment) et on le lui rend, sauf si l'écran a déjà choisi.
  const opener = useRef<HTMLElement | null>(null);
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="bg-obsidienne/60 fixed inset-0 z-50" />
      <DialogPrimitive.Content
        className={cn(
          'border-line bg-panel text-ink shadow-float fixed inset-x-4 top-1/2 z-50 mx-auto max-w-md -translate-y-1/2 rounded-lg border p-6',
          className,
        )}
        onOpenAutoFocus={(event) => {
          const active = document.activeElement;
          opener.current =
            active instanceof HTMLElement && active !== document.body ? active : null;
          onOpenAutoFocus?.(event);
        }}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event);
          const target = opener.current;
          opener.current = null;
          // Sans élément retenu (ouverture automatique, ou Safari qui ne focalise pas un bouton cliqué), Radix reste maître : il rend le
          // focus à son Trigger. Sinon on le rend au bouton d'ouverture, et s'il a disparu ou se désactive (action en cours), au contenu
          // de la page (`main` focalisable) : jamais à BODY.
          if (event.defaultPrevented || target === null) return;
          event.preventDefault();
          if (target.isConnected) target.focus();
          if (document.activeElement === target) return;
          document.querySelector<HTMLElement>('main[tabindex]')?.focus();
        }}
        {...props}
      >
        {children}
        <DialogPrimitive.Close
          aria-label={closeLabel}
          className="text-muted hover:text-ink absolute top-2 right-2 inline-flex size-11 items-center justify-center rounded-md"
        >
          <X aria-hidden="true" className="size-5" />
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function DialogTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title className={cn('pr-10 text-lg font-bold', className)} {...props} />;
}

export function DialogDescription({
  className,
  ...props
}: ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description className={cn('text-muted mt-2 text-sm', className)} {...props} />
  );
}
