// Un parcours qui ne teste pas la connexion ne dépend pas d'Internet : l'ouverture de session (`openSession`) n'envoie aucune
// requête du navigateur vers Cloudflare (Turnstile) et n'appelle pas son siteverify depuis Supabase Auth (admin + /verify, sans
// CAPTCHA). Le navigateur se voit couper Cloudflare, sans toucher au réseau du poste.
import { expect, test } from '@playwright/test';
import { createConfirmedUser, openSession } from './support';

test('une session ouverte sans l’écran de connexion ne touche jamais challenges.cloudflare.com', async ({
  page,
}) => {
  const cloudflare: string[] = [];
  await page.route(/^https:\/\/challenges\.cloudflare\.com\//, async (route) => {
    cloudflare.push(route.request().url());
    await route.abort('internetdisconnected');
  });
  page.on('request', (request) => {
    if (request.url().includes('cloudflare.com')) cloudflare.push(request.url());
  });
  const user = await createConfirmedUser('Awa');
  await openSession(page, user);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Awa');
  expect(cloudflare).toEqual([]);
});
