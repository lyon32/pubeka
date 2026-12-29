import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button } from './button';

afterEach(cleanup);

// TR-ACC-01 : un bouton qui a le focus et se désactive pendant une action en attente ne doit pas le perdre (Chrome le rend à BODY).
// Il reste alors focalisable (`aria-disabled`) mais ne fait RIEN ; hors focus, `disabled` natif. jsdom ne retire pas le focus : la
// preuve du focus réel est dans le parcours navigateur ; ici, la forme du DOM et l'absence de double envoi.
describe('Bouton en attente (TR-ACC-01)', () => {
  it('focalisé au moment où il se désactive : aria-disabled et pas d’attribut disabled', () => {
    const { rerender } = render(<Button>Payer</Button>);
    const button = screen.getByRole('button');
    act(() => {
      button.focus();
    });
    rerender(<Button disabled>Payer</Button>);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.hasAttribute('disabled')).toBe(false);
    expect(document.activeElement).toBe(button);
  });

  it('non focalisé : disabled natif, sans aria-disabled', () => {
    render(<Button disabled>Payer</Button>);
    const button = screen.getByRole('button');
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(button.hasAttribute('aria-disabled')).toBe(false);
  });

  it('le focus parti, le bouton redevient disabled natif ; disabled faux : plus rien', () => {
    const { rerender } = render(<Button>Payer</Button>);
    const button = screen.getByRole('button');
    act(() => {
      button.focus();
    });
    rerender(<Button disabled>Payer</Button>);
    act(() => {
      button.blur();
    });
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(button.hasAttribute('aria-disabled')).toBe(false);
    rerender(<Button>Payer</Button>);
    expect(button.hasAttribute('disabled')).toBe(false);
  });

  it('la même apparence que disabled : mêmes classes d’opacité et de survol', () => {
    render(<Button>Payer</Button>);
    const { className } = screen.getByRole('button');
    expect(className).toContain('disabled:opacity-50');
    expect(className).toContain('aria-disabled:opacity-50');
    expect(className).toContain('disabled:pointer-events-none');
    expect(className).toContain('aria-disabled:pointer-events-none');
  });

  it('double clic, Entrée et Espace pendant l’attente : une seule action, aucun envoi du formulaire', () => {
    const action = vi.fn();
    const submitted = vi.fn((event: { preventDefault: () => void }) => {
      event.preventDefault();
    });
    function Screen() {
      const [pending, setPending] = useState(false);
      return (
        <form onSubmit={submitted}>
          <Button
            type="submit"
            disabled={pending}
            onClick={() => {
              action();
              setPending(true);
            }}
          >
            Payer
          </Button>
        </form>
      );
    }
    render(<Screen />);
    const button = screen.getByRole('button');
    act(() => {
      button.focus();
    });
    fireEvent.click(button);
    expect(action).toHaveBeenCalledTimes(1);
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    // Deuxième clic, puis Entrée et Espace (le navigateur les traduit en clic sur un bouton).
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: ' ' });
    fireEvent.click(button);
    expect(action).toHaveBeenCalledTimes(1);
    expect(submitted).toHaveBeenCalledTimes(1);
  });

  it('un clic neutralisé ne remonte pas à l’appelant et son action par défaut est annulée', () => {
    const onClick = vi.fn();
    const { rerender } = render(<Button onClick={onClick}>Payer</Button>);
    const button = screen.getByRole('button');
    act(() => {
      button.focus();
    });
    rerender(
      <Button disabled onClick={onClick}>
        Payer
      </Button>,
    );
    expect(fireEvent.click(button)).toBe(false);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('ref, onFocus et onBlur de l’appelant continuent d’être appelés', () => {
    const onFocus = vi.fn();
    const onBlur = vi.fn();
    const ref = { current: null as HTMLButtonElement | null };
    render(
      <Button ref={ref} onFocus={onFocus} onBlur={onBlur}>
        Payer
      </Button>,
    );
    const button = screen.getByRole('button');
    act(() => {
      button.focus();
    });
    act(() => {
      button.blur();
    });
    expect(onFocus).toHaveBeenCalledTimes(1);
    expect(onBlur).toHaveBeenCalledTimes(1);
    expect(ref.current).toBe(button);
  });

  it('la fenêtre perd le focus (autre application) : blur sans départ du focus, le bouton reste aria-disabled', () => {
    const onBlur = vi.fn();
    const { rerender } = render(<Button onBlur={onBlur}>Payer</Button>);
    const button = screen.getByRole('button');
    act(() => {
      button.focus();
    });
    rerender(
      <Button disabled onBlur={onBlur}>
        Payer
      </Button>,
    );
    // Le navigateur envoie `blur` alors que le bouton reste `document.activeElement`.
    fireEvent.blur(button);
    expect(document.activeElement).toBe(button);
    expect(onBlur).toHaveBeenCalledTimes(1);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.hasAttribute('disabled')).toBe(false);
    // Retour dans la fenêtre : le focus revient, puis un vrai départ du focus rend `disabled` natif.
    fireEvent.focus(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    act(() => {
      button.blur();
    });
    expect(onBlur).toHaveBeenCalledTimes(2);
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(button.hasAttribute('aria-disabled')).toBe(false);
  });

  it('Entrée ou Espace gardé appuyé : la répétition est annulée, le premier appui passe', () => {
    render(<Button>Payer</Button>);
    const button = screen.getByRole('button');
    // fireEvent rend `false` quand `preventDefault` a été appelé : le navigateur ne répète donc pas le clic.
    expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(button, { key: ' ', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(button, { key: 'a', repeat: true })).toBe(true);
  });

  it('le même bouton change de libellé et d’action après l’attente : une Entrée gardée ne lance pas la nouvelle action', () => {
    const retry = vi.fn();
    function Pay() {
      const [phase, setPhase] = useState<'pay' | 'pending' | 'retry'>('pay');
      return (
        <>
          <Button
            disabled={phase === 'pending'}
            onClick={() => {
              if (phase === 'pay') setPhase('pending');
              if (phase === 'retry') retry();
            }}
          >
            {phase === 'retry' ? 'Réessayer' : 'Payer'}
          </Button>
          <button
            type="button"
            onClick={() => {
              setPhase('retry');
            }}
          >
            échec
          </button>
        </>
      );
    }
    render(<Pay />);
    const button = screen.getByRole('button', { name: 'Payer' });
    act(() => {
      button.focus();
    });
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.click(button);
    fireEvent.click(screen.getByRole('button', { name: 'échec' }));
    const again = screen.getByRole('button', { name: 'Réessayer' });
    expect(again).toBe(button);
    // La touche est toujours tenue : la répétition ne doit pas atteindre « Réessayer ».
    expect(fireEvent.keyDown(again, { key: 'Enter', repeat: true })).toBe(false);
  });

  it('asChild : disabled transmis tel quel à l’enfant, onClick de l’enfant appelé hors attente', () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <Button asChild>
        <a href="#x" onClick={onClick}>
          Aller
        </a>
      </Button>,
    );
    const link = screen.getByRole('link');
    act(() => {
      link.focus();
    });
    fireEvent.click(link);
    expect(onClick).toHaveBeenCalledTimes(1);
    rerender(
      <Button asChild disabled>
        <a href="#x" onClick={onClick}>
          Aller
        </a>
      </Button>,
    );
    expect(link.hasAttribute('aria-disabled')).toBe(false);
    expect(link.getAttribute('disabled')).toBe('');
  });
});
