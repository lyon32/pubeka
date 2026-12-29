// Assistant de campagne, étape Publier : erreurs de publication simulées côté navigateur (APPFLOW §8.6), fausse IA et fausse Meta.
import { test, expect } from '@playwright/test';
import { reachPreview } from './support';
import { checkScreen, simulatePublish } from './publication-kit';

const ERRORS: {
  name: string;
  capture: string;
  status: number;
  body: Record<string, unknown>;
  text: string | RegExp;
}[] = [
  {
    name: 'aucun moyen de paiement',
    capture: 'publier-erreur-moyen-de-paiement',
    status: 424,
    body: { code: 'meta_payment_method_missing' },
    text: 'Ton compte publicitaire n’a pas de moyen de paiement.',
  },
  {
    name: 'jeton expiré',
    capture: 'publier-erreur-jeton-expire',
    status: 424,
    body: { code: 'meta_token_expired' },
    text: 'Reconnecte ton compte Meta.',
  },
  {
    name: 'quota atteint',
    capture: 'publier-erreur-quota',
    status: 402,
    body: {
      code: 'campaign_quota_reached',
      meta: { upgrade_to: 'business', campaigns_used: 5, campaigns_limit: 5 },
    },
    text: 'Tu as publié tes 5 campagnes de ce mois',
  },
  {
    name: 'Page hors formule',
    capture: 'publier-erreur-page-hors-formule',
    status: 402,
    body: { code: 'page_limit_reached', meta: { upgrade_to: 'pro' } },
    text: 'Cette Page n’est pas active dans ta formule.',
  },
  {
    name: 'champs à corriger',
    capture: 'publier-erreur-champs',
    status: 400,
    body: {
      code: 'validation_failed',
      errors: [
        {
          field: 'copy.headline',
          code: 'required',
          message: 'Le titre de la pub est obligatoire.',
        },
      ],
    },
    text: 'Le titre de la pub est obligatoire.',
  },
  {
    name: 'taux de change changé',
    capture: 'publier-erreur-taux-change',
    status: 409,
    body: {
      code: 'conflict',
      meta: {
        reason: 'fx_changed',
        new_total: { amount_minor: 17400, currency: 'XAF', usd_cents: 2900 },
      },
    },
    text: 'Le taux de change a bougé.',
  },
  {
    name: 'erreur connue de Meta',
    capture: 'publier-erreur-meta-connue',
    status: 502,
    body: {
      code: 'meta_error',
      meta: {
        title: 'Publicité incompatible avec la destination choisie',
        message: 'Choisis une destination de messagerie ou passe en destination « Site Web ».',
      },
    },
    text: 'Publicité incompatible avec la destination choisie',
  },
  {
    name: 'erreur inconnue',
    capture: 'publier-erreur-inconnue',
    status: 500,
    body: { code: 'internal_error' },
    text: 'La publication a échoué.',
  },
];

for (const theme of ['light', 'dark'] as const) {
  for (const error of ERRORS) {
    test(`erreur de publication « ${error.name} » : message clair, brouillon, aucun code technique (${theme})`, async ({
      page,
    }, info) => {
      await simulatePublish(page, { status: error.status, body: error.body });
      await reachPreview(page, theme);
      await page.getByRole('button', { name: 'Continuer vers la publication' }).click();
      await page.getByRole('button', { name: 'Publier la campagne' }).click();
      await page.getByRole('button', { name: 'J’ai compris' }).click();
      const alert = page.getByRole('alert').filter({ hasText: error.text });
      await expect(alert).toBeVisible({ timeout: 20_000 });
      await expect(alert).not.toContainText(/meta_|_error|req_E2E|HTTP|erreur [45]\d\d/);
      await checkScreen(page, error.capture, info, theme);
    });
  }
}
