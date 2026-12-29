// @vitest-environment happy-dom
// TR-ACC-01 / WCAG 2.4.3 : quand le bouton que la personne vient d'activer AU CLAVIER disparaît (remplacé, étape changée) et que le focus
// tombe sur BODY, il va au titre du bloc ou de la page, sinon à `main` : jamais à un autre bouton (Entrée tenue ou répétée l'activerait).
// Jamais volé : premier chargement, souris ou doigt, changement de statut sans action, personne déjà ailleurs, pointeur posé depuis.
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

/** Active au clavier : le contrôle a le focus et le clic n'a pas de compteur (`detail` 0). */
function pressEnter(button: HTMLElement): void {
  act(() => {
    button.focus();
  });
  fireEvent.click(button, { detail: 0 });
}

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
      <div>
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
    </Page>
  );
}

describe('rendre le focus après une action au clavier (TR-ACC-01)', () => {
  it('le bouton activé est remplacé : le focus va au titre, jamais au bouton remplaçant', async () => {
    render(<Toggle />);
    pressEnter(screen.getByRole('button', { name: 'Pause' }));
    const title = screen.getByRole('heading', { name: 'Titre' });
    await waitFor(() => {
      expect(document.activeElement).toBe(title);
    });
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Reprendre' }));
    expect(title.getAttribute('tabindex')).toBe('-1');
  });

  it('le bloc a son propre titre : le focus va au titre du bloc', async () => {
    function Block(): ReactNode {
      const [done, setDone] = useState(false);
      return (
        <Page>
          <h1>Page</h1>
          <section>
            <h2>Bloc</h2>
            {done ? null : (
              <button
                type="button"
                onClick={() => {
                  loseFocus();
                  setDone(true);
                }}
              >
                Fermer
              </button>
            )}
          </section>
        </Page>
      );
    }
    render(<Block />);
    pressEnter(screen.getByRole('button', { name: 'Fermer' }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Bloc' }));
    });
  });

  it('même nœud, autre libellé et autre action : jamais rendu au bouton, le focus va au titre', async () => {
    function Same(): ReactNode {
      const [label, setLabel] = useState('Payer');
      return (
        <Page>
          <h1>Titre</h1>
          <button
            type="button"
            onClick={() => {
              loseFocus();
              setLabel('Réessayer');
            }}
          >
            {label}
          </button>
        </Page>
      );
    }
    render(<Same />);
    pressEnter(screen.getByRole('button', { name: 'Payer' }));
    await Promise.resolve();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Réessayer' })).toBeTruthy();
    });
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Réessayer' }));
  });

  it('le contrôle est toujours là, actif, avec le même nom : le focus lui est rendu', async () => {
    function Stay(): ReactNode {
      const [n, setN] = useState(0);
      return (
        <Page>
          <h1>Titre</h1>
          <button
            type="button"
            onClick={() => {
              loseFocus();
              setN(n + 1);
            }}
          >
            Envoyer
          </button>
          {n > 0 ? <p>Envoyé</p> : null}
        </Page>
      );
    }
    render(<Stay />);
    const send = screen.getByRole('button', { name: 'Envoyer' });
    pressEnter(send);
    await waitFor(() => {
      expect(document.activeElement).toBe(send);
    });
  });

  it('l’étape se charge sans titre : le focus attend sur main, puis va au titre dès qu’il paraît', async () => {
    let showTitle: () => void = () => undefined;
    function Loading(): ReactNode {
      const [phase, setPhase] = useState<'a' | 'loading' | 'ready'>('a');
      useEffect(() => {
        showTitle = () => {
          setPhase('ready');
        };
      }, []);
      return (
        <Page>
          {phase === 'ready' ? <h1>Étape suivante</h1> : null}
          {phase === 'a' ? (
            <section>
              <button
                type="button"
                onClick={() => {
                  loseFocus();
                  setPhase('loading');
                }}
              >
                Continuer
              </button>
            </section>
          ) : (
            <p role="presentation">Chargement</p>
          )}
        </Page>
      );
    }
    render(<Loading />);
    pressEnter(screen.getByRole('button', { name: 'Continuer' }));
    act(() => {
      showTitle();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Étape suivante' }));
    });
  });

  it('clic à la souris ou au doigt (focus sur BODY, ou clic compté) : rien ne bouge', async () => {
    render(<Toggle />);
    const pause = screen.getByRole('button', { name: 'Pause' });
    // Safari : un bouton cliqué n'a pas le focus ; `detail` vaut 1.
    fireEvent.click(pause, { detail: 1 });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reprendre' })).toBeTruthy();
    });
    expect(document.activeElement).toBe(document.body);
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
    act(() => {
      syncStatus();
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reprendre' })).toBeTruthy();
    });
    expect(document.activeElement).toBe(document.body);
  });

  it('un pointeur posé après l’activation désarme : une mise à jour tardive ne déplace rien', async () => {
    let syncStatus: () => void = () => undefined;
    render(
      <Toggle
        onReady={(sync) => {
          syncStatus = sync;
        }}
      />,
    );
    // Le clavier retient le bouton, puis la personne prend la souris : plus rien n'est retenu.
    act(() => {
      screen.getByRole('button', { name: 'Pause' }).focus();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }), { detail: 0 });
    fireEvent.pointerDown(document.body);
    act(() => {
      loseFocus();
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
    pressEnter(screen.getByRole('button', { name: 'Suivant' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Champ')).toBeTruthy();
    });
    expect(document.activeElement).toBe(screen.getByLabelText('Champ'));
  });
});
