// @vitest-environment happy-dom
// Saisie faite AVANT que React n'active la page (téléphone lent) : elle doit être gardée. Défaut vu sur WebKit : l'e-mail tapé
// pendant le chargement était effacé, puis « Se connecter » ne faisait rien.
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { messagesFor } from '@pubeka/i18n';
import { ForgotPasswordForm } from './forgot-password-form';
import { NewPasswordForm } from './new-password-form';
import { SignInForm } from './sign-in-form';
import { SignUpForm } from './sign-up-form';

let root: Root | null = null;
afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = null;
  document.body.innerHTML = '';
  cleanup();
  vi.unstubAllGlobals();
});

/** Page rendue par le serveur, saisie de la personne, puis activation par React. */
function hydrateAfterTyping(
  node: React.ReactNode,
  typed: Record<string, string>,
  checked = false,
): void {
  const app = (
    <NextIntlClientProvider locale="fr" messages={messagesFor('fr')}>
      {node}
    </NextIntlClientProvider>
  );
  const container = document.createElement('div');
  container.innerHTML = renderToString(app);
  document.body.append(container);
  for (const [label, value] of Object.entries(typed))
    screen.getByLabelText<HTMLInputElement>(label).value = value;
  if (checked) screen.getByRole<HTMLInputElement>('checkbox').checked = true;
  act(() => {
    root = hydrateRoot(container, app);
  });
}

it('connexion : l’e-mail et le mot de passe tapés avant l’activation de la page sont gardés et envoyés', async () => {
  const fetchMock = vi.fn<(url: string, init: { body: string }) => Promise<Response>>(() =>
    Promise.resolve(Response.json({ outcome: 'invalid_credentials' })),
  );
  vi.stubGlobal('fetch', fetchMock);
  hydrateAfterTyping(
    <SignInForm captchaSiteKey={undefined} next="/" initialOutcome={null} idleNotice={false} />,
    { 'E-mail': 'awa@test.cm', 'Mot de passe': 'secret' },
  );
  expect(screen.getByLabelText<HTMLInputElement>('E-mail').value).toBe('awa@test.cm');
  expect(
    screen.getByRole<HTMLButtonElement>('button', {
      name: 'Recevoir un lien de connexion par e-mail',
    }).disabled,
  ).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Se connecter' }));
  await waitFor(() => {
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body ?? '')).toMatchObject({
    email: 'awa@test.cm',
    password: 'secret',
  });
});

it('inscription : e-mail, mot de passe et conditions acceptées avant l’activation sont gardés', () => {
  hydrateAfterTyping(
    <SignUpForm captchaSiteKey={undefined} />,
    { 'E-mail': 'awa@test.cm', 'Mot de passe': 'un-long-secret' },
    true,
  );
  expect(screen.getByLabelText<HTMLInputElement>('E-mail').value).toBe('awa@test.cm');
  expect(screen.getByLabelText<HTMLInputElement>('Mot de passe').value).toBe('un-long-secret');
  expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Créer mon compte' }).disabled).toBe(
    false,
  );
});

it('mot de passe oublié et nouveau mot de passe : la saisie faite avant l’activation est gardée', () => {
  hydrateAfterTyping(<ForgotPasswordForm captchaSiteKey={undefined} />, {
    'E-mail': 'awa@test.cm',
  });
  expect(screen.getByLabelText<HTMLInputElement>('E-mail').value).toBe('awa@test.cm');
  act(() => {
    root?.unmount();
  });
  document.body.innerHTML = '';
  hydrateAfterTyping(<NewPasswordForm />, { 'Mot de passe': 'un-long-secret' });
  expect(screen.getByLabelText<HTMLInputElement>('Mot de passe').value).toBe('un-long-secret');
});
