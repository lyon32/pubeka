import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from './dialog';

afterEach(cleanup);

// Fenêtre pilotée par `open`, sans DialogTrigger (cas de DisconnectDialog) : Radix ne sait pas à qui rendre le focus.
function Controlled() {
  const [open, setOpen] = useState(false);
  const [showOpener, setShowOpener] = useState(true);
  return (
    <>
      {showOpener ? (
        <button
          type="button"
          onClick={() => {
            setOpen(true);
          }}
        >
          ouvrir
        </button>
      ) : null}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent closeLabel="Fermer">
          <DialogTitle>Titre</DialogTitle>
          <button
            type="button"
            onClick={() => {
              setShowOpener(false);
            }}
          >
            retirer le bouton d’ouverture
          </button>
        </DialogContent>
      </Dialog>
    </>
  );
}

describe('TR-ACC-01 : le focus rend le bouton d’ouverture quand la fenêtre se ferme', () => {
  it('fenêtre pilotée par `open`, sans DialogTrigger : Échap rend le focus au bouton qui l’a ouverte', async () => {
    render(<Controlled />);
    const opener = screen.getByRole('button', { name: 'ouvrir' });
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(opener);
    });
  });

  it('avec un DialogTrigger : le focus revient toujours au déclencheur', async () => {
    render(
      <Dialog>
        <DialogTrigger>declencheur</DialogTrigger>
        <DialogContent closeLabel="Fermer">
          <DialogTitle>Titre</DialogTitle>
        </DialogContent>
      </Dialog>,
    );
    const trigger = screen.getByRole('button', { name: 'declencheur' });
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });

  it('le bouton d’ouverture a disparu : le focus va au contenu de la page, pas sur BODY', async () => {
    render(
      <main tabIndex={-1}>
        <Controlled />
      </main>,
    );
    const opener = screen.getByRole('button', { name: 'ouvrir' });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole('button', { name: /retirer/ }));
    expect(screen.queryByRole('button', { name: 'ouvrir' })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('main'));
    });
  });

  it('le bouton d’ouverture se désactive en fermant (action en cours) : le focus va au contenu de la page', async () => {
    function Pending() {
      const [open, setOpen] = useState(false);
      const [busy, setBusy] = useState(false);
      return (
        <main tabIndex={-1}>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setOpen(true);
            }}
          >
            ouvrir
          </button>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent closeLabel="Fermer">
              <DialogTitle>Titre</DialogTitle>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  setBusy(true);
                }}
              >
                confirmer
              </button>
            </DialogContent>
          </Dialog>
        </main>
      );
    }
    render(<Pending />);
    const opener = screen.getByRole('button', { name: 'ouvrir' });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole('button', { name: 'confirmer' }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('main'));
    });
  });
});
