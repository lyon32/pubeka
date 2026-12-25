// Modifier une publicité lancée (S18b, APPFLOW §11.3) : parcours réel contre la pile locale et la FAUSSE Meta. Aucune publicité réelle.
// La campagne est publiée par l'assistant, puis modifiée dans l'onglet Réglages : même campagne et même publicité chez Meta.
import { expect, test } from '@playwright/test';
import { checkScreen, publishThroughWizard, serviceRest } from './published';

interface Row {
  status: string;
  name: string;
  copy: { headline?: string };
  daily_budget_usd_cents: number;
  meta_campaign_id: string;
  ads: { meta_ad_id: string; meta_creative_id: string }[];
}

async function read(id: string): Promise<Row> {
  const rows = (await (
    await serviceRest(
      `campaigns?id=eq.${id}&select=status,name,copy,daily_budget_usd_cents,meta_campaign_id,ads(meta_ad_id,meta_creative_id)`,
    )
  ).json()) as Row[];
  const row = rows[0];
  if (row === undefined) throw new Error('Campagne introuvable en base.');
  return row;
}

for (const theme of ['light', 'dark'] as const) {
  test(`modifier une publicité lancée : confirmation, envoi, même publicité (${theme})`, async ({
    page,
  }, info) => {
    const campaign = await publishThroughWizard(page, theme);
    const before = await read(campaign.id);
    await page.goto(`/campagnes/${campaign.id}?onglet=settings`);
    await page.getByRole('button', { name: 'Modifier', exact: true }).click();
    const form = page.getByRole('form', { name: 'Modifier la publicité' });
    await expect(form).toBeVisible();
    await expect(form.getByRole('button', { name: 'Enregistrer' })).toBeDisabled();

    await form.getByLabel('Budget par jour').fill('0,5');
    await form.getByRole('button', { name: 'Enregistrer' }).click();
    await expect(form.getByText('Le budget minimum est de 1 $ par jour.')).toBeVisible();
    await checkScreen(page, 'reglages-formulaire', info, theme);

    await form.getByLabel('Budget par jour').fill('9');
    await form.getByLabel('Titre').fill('Un titre modifié');
    await form.getByRole('button', { name: 'Enregistrer' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(/Ta dépense prévue augmente/)).toBeVisible();
    await expect(dialog.getByText(/Meta vérifie de nouveau ta pub/)).toBeVisible();
    await checkScreen(page, 'reglages-confirmation', info, theme);
    expect((await read(campaign.id)).daily_budget_usd_cents).toBe(before.daily_budget_usd_cents);

    await dialog.getByRole('button', { name: 'Envoyer à Meta' }).click();
    await expect(page.getByText('Modifications enregistrées chez Meta')).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText('Un titre modifié')).toBeVisible();
    await checkScreen(page, 'reglages-enregistre', info, theme);

    const after = await read(campaign.id);
    expect(after).toMatchObject({
      status: 'in_review',
      daily_budget_usd_cents: 900,
      copy: { headline: 'Un titre modifié' },
      meta_campaign_id: before.meta_campaign_id,
    });
    expect(after.ads).toHaveLength(1);
    expect(after.ads[0]?.meta_ad_id).toBe(before.ads[0]?.meta_ad_id);
    expect(after.ads[0]?.meta_creative_id).not.toBe(before.ads[0]?.meta_creative_id);

    await page.getByRole('tab', { name: 'Historique' }).click();
    await expect(page.getByText('Publicité modifiée : budget, textes')).toBeVisible();
  });
}
