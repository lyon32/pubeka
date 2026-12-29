// @vitest-environment happy-dom
// TR-ACC-01 / WCAG 2.4.3 : quand le bouton que la personne vient d'activer disparaît (remplacé, étape changée) et que le focus tombe sur
// BODY, il va au contrôle qui le remplace, sinon au titre du bloc ou de la page, sinon à `main`. Jamais volé : premier chargement,
// changement de statut sans action de la personne, personne déjà ailleurs.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { useFocusRescue } from './focus-rescue';

afterEach(cleanup);

function Page({ children }: { children: ReactNode }): ReactNode {
  const ref = useFocusRescue();
  return (
    <main ref={ref} tabIndex={-1}>
      {children}
    </main>
  );
}

/** Le focus tombe sur BODY quand l'élément focalisé disparaît (Chrome) ; happy-dom ne le fait pas seul. */
const loseFocus = (): void => {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
};

function Toggle({
  initial = 'a',
  onReady,
}: {
  initial?: 'a' | 'b';
  onReady?: (sync: () => void) => void;
}): ReactNode {
  const [step, setStep] = useState(initial);
  useEffect(() => {
    onReady?.(() => {
      setStep('b');
    });
  }, [onReady]);
  return (
    <Page>
      <h1>Titre</h1>
      <div data-testid="bloc">
        {step === 'a' ? (
          <button
            key="pause"
            type="button"
            onClick={() => {
              loseFocus();
              setStep('b');
            }}
          >
            Pause
          </button>
        ) : (
          <button key="resume" type="button">
            Reprendre
          </button>
        )}
      </div>
      <button
        type="button"
        onClick={() => {
          loseFocus();
          setStep('b');
        }}
      >
        Autre
      </button>
    </Page>
  );
}

describe('rendre le focus après une action (TR-ACC-01)', () => {
  it('le bouton activé est remplacé : le focus va au contrôle qui le remplace', async () => {
    render(<Toggle />);
    const pause = screen.getByRole('button', { name: 'Pause' });
    act(() => {
      pause.focus();
    });
    fireEvent.click(pause);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reprendre' }));
    });
  });

  it('le bloc n’a plus de contrôle : le focus va au titre de la page, rendu focalisable', async () => {
    function Gone(): ReactNode {
      const [done, setDone] = useState(false);
      return (
        <Page>
          <h1>Titre de l’étape</h1>
          {done ? null : (
            <section>
              <button
                type="button"
                onClick={() => {
                  loseFocus();
                  setDone(true);
                }}
              >
                Fermer
              </button>
            </section>
          )}
        </Page>
      );
    }
    render(<Gone />);
    const close = screen.getByRole('button', { name: 'Fermer' });
    act(() => {
      close.focus();
    });
    fireEvent.click(close);
    const title = screen.getByRole('heading', { name: 'Titre de l’étape' });
    await waitFor(() => {
      expect(document.activeElement).toBe(title);
    });
    expect(title.getAttribute('tabindex')).toBe('-1');
  });

  it('statut changé sans action de la personne : le focus n’est pas volé', async () => {
    let syncStatus: () => void = () => undefined;
    render(
      <Toggle
        onReady={(sync) => {
          syncStatus = sync;
        }}
      />,
    );
    // Aucun clic : le statut change tout seul (synchronisation), la personne n'a rien activé.
    act(() => {
      syncStatus();
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reprendre' })).toBeTruthy();
    });
    expect(document.activeElement).toBe(document.body);
  });

  it('premier chargement : le focus n’est pas déplacé', async () => {
    render(<Toggle initial="b" />);
    await Promise.resolve();
    expect(document.activeElement).toBe(document.body);
  });

  it('le remplaçant est désactivé pendant l’action : le focus l’attend, puis va sur lui', async () => {
    let finish: () => void = () => undefined;
    function Waiting(): ReactNode {
      const [phase, setPhase] = useState<'a' | 'b' | 'c'>('a');
      useEffect(() => {
        finish = () => {
          setPhase('c');
        };
      }, []);
      return (
        <Page>
          <h1>Titre</h1>
          <div>
            {phase === 'a' ? (
              <button
                key="pause"
                type="button"
                onClick={() => {
                  loseFocus();
                  setPhase('b');
                }}
              >
                Pause
              </button>
            ) : (
              <button key="resume" type="button" disabled={phase === 'b'}>
                Reprendre
              </button>
            )}
          </div>
        </Page>
      );
    }
    render(<Waiting />);
    const pause = screen.getByRole('button', { name: 'Pause' });
    act(() => {
      pause.focus();
    });
    fireEvent.click(pause);
    // L'action n'est pas finie : « Reprendre » est là mais désactivé, le focus attend.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reprendre' })).toBeTruthy();
    });
    expect(document.activeElement).toBe(document.body);
    act(() => {
      finish();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reprendre' }));
    });
    expect(screen.getByRole('heading', { name: 'Titre' }).hasAttribute('tabindex')).toBe(false);
  });

  it('la personne est déjà ailleurs : le focus n’est pas volé', async () => {
    function WithField(): ReactNode {
      const [step, setStep] = useState('a');
      return (
        <Page>
          <h1>Titre</h1>
          {step === 'a' ? (
            <button
              type="button"
              onClick={() => {
                setStep('b');
              }}
            >
              Suivant
            </button>
          ) : (
            <input aria-label="Champ" autoFocus />
          )}
        </Page>
      );
    }
    render(<WithField />);
    const next = screen.getByRole('button', { name: 'Suivant' });
    act(() => {
      next.focus();
    });
    fireEvent.click(next);
    await waitFor(() => {
      expect(screen.getByLabelText('Champ')).toBeTruthy();
    });
    expect(document.activeElement).toBe(screen.getByLabelText('Champ'));
  });
});
