// Assistant de campagne, étapes Aperçu et Publier (APPFLOW §8.5 et §8.6) : parcours P2 réel contre la pile locale, la FAUSSE IA et la
// FAUSSE Meta (PUBEKA_FAKE_PROVIDERS) : AUCUNE publicité réelle n'est créée. Sans défilement horizontal (TR-PLT-01), accessible (axe),
// clair et sombre. Les erreurs qu'on ne peut pas provoquer avec la fausse Meta sont simulées côté navigateur (réponses du serveur).
import { test, expect } from '@playwright/test';
import { reachPreview } from './support';
import { checkScreen } from './publication-kit';

for (const theme of ['light', 'dark'] as const) {
  test(`P2 : aperçu des cinq emplacements, récapitulatif, clause, publication, succès (${theme})`, async ({
    page,
  }, info) => {
    await reachPreview(page, theme);

    // Aperçu : les cinq emplacements, un onglet à la fois ; jamais de TVA ; lien d'attribution sous le montant converti.
    await expect(page.getByRole('tab')).toHaveCount(5);
    await expect(page.getByText(/Aperçu construit par Pubeka/)).toBeVisible();
    await expect(page.getByText(/TVA/)).toHaveCount(0);
    await expect(page.getByRole('link', { name: /Exchange Rate API/ }).first()).toBeVisible();
    await checkScreen(page, 'apercu-fil-facebook', info, theme);
    for (const [name, capture] of [
      ['Fil Instagram', 'apercu-fil-instagram'],
      ['Stories', 'apercu-stories'],
      ['Reels', 'apercu-reels'],
      ['Messenger', 'apercu-messenger'],
    ] as const) {
      await page.getByRole('tab', { name }).click();
      await expect(page.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
      if (name === 'Stories') {
        // « Créer le format 9:16 » : un état seulement, rien ne se construit ici.
        await expect(page.getByRole('button', { name: 'Créer le format 9:16' })).toBeDisabled();
      }
      await checkScreen(page, capture, info, theme);
    }

    // Publier : vérification finale, puis la clause de responsabilité (première publication).
    await page.getByRole('button', { name: 'Continuer vers la publication' }).click();
    await expect(
      page.getByRole('heading', { level: 1, name: 'Publier ta campagne' }),
    ).toBeVisible();
    await expect(page.getByText(/fonds disponibles/).first()).toBeVisible();
    await checkScreen(page, 'publier-verification', info, theme);
    await page.getByRole('button', { name: 'Publier la campagne' }).click();
    await expect(page.getByText('Avant ta première publication')).toBeVisible();
    await checkScreen(page, 'publier-clause', info, theme);
    await page.getByRole('button', { name: 'J’ai compris' }).click();

    // La fausse Meta accepte : la campagne arrive chez Meta, l'écran de succès s'affiche avec le montant converti et son lien.
    await expect(page.getByText('Ta campagne est envoyée à Meta')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole('link', { name: 'Voir ma campagne' })).toBeVisible();
    await expect(page.getByText(/TVA/)).toHaveCount(0);
    await checkScreen(page, 'publier-succes', info, theme);

    // Un rechargement retrouve le succès (tout est sur le serveur) et ne republie rien.
    await page.reload();
    await expect(page.getByText('Ta campagne est envoyée à Meta')).toBeVisible();
  });

  test(`sans moyen de paiement : le guide du moyen de paiement (fonds disponibles, carte, Keecash), brouillon gardé (${theme})`, async ({
    page,
  }, info) => {
    await reachPreview(page, theme, { payment: false });
    await page.getByRole('button', { name: 'Continuer vers la publication' }).click();
    await expect(page.getByText('Absent : Meta ne diffusera pas ta pub.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Publier la campagne' })).toBeDisabled();
    await checkScreen(page, 'publier-sans-moyen-de-paiement', info, theme);
    await page.getByRole('button', { name: 'Voir le guide' }).first().click();
    const guide = page.getByRole('dialog');
    await expect(guide.getByText(/carte bancaire/).first()).toBeVisible();
    await expect(guide.getByText(/Keecash/).first()).toBeVisible();
    await checkScreen(page, 'publier-guide-fonds-meta', info, theme);
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`monnaie du compte refusée par Meta (franc CFA) : compte « à régler », bouton inactif, guide avec les sources officielles (${theme})`, async ({
    page,
  }, info) => {
    await reachPreview(page, theme, { currency: 'XAF' });
    await page.getByRole('button', { name: 'Continuer vers la publication' }).click();
    await expect(
      page.getByText('La monnaie XAF n’est pas acceptée par Meta pour un compte publicitaire.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Publier la campagne' })).toBeDisabled();
    await checkScreen(page, 'publier-monnaie-refusee', info, theme);
    await page.getByRole('button', { name: 'Voir le guide' }).first().click();
    const guide = page.getByRole('dialog');
    await expect(guide.getByText('Utiliser une monnaie acceptée par Meta')).toBeVisible();
    await expect(
      guide.getByRole('link', { name: /liste officielle des monnaies/ }),
    ).toHaveAttribute('href', 'https://developers.facebook.com/docs/marketing-api/currencies');
    await checkScreen(page, 'publier-guide-monnaie', info, theme);
  });
}
