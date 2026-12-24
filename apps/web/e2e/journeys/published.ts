// Aide des parcours qui partent d'une campagne PUBLIÉE (refus S18, modification S18b) : fausse IA et fausse Meta, valeurs d'essai.
import { expect, type Page } from '@playwright/test';
import { axeAnalyze, overflowsHorizontally, reachPreview, serviceRest } from './support';

export { serviceRest };

/** Capture pleine page, sans défilement horizontal ni défaut d'accessibilité (axe). */
export async function checkScreen(
  page: Page,
  name: string,
  info: { project: { name: string } },
  theme: string,
) {
  expect(await overflowsHorizontally(page)).toBe(false);
  await page.screenshot({
    path: `../../test-results/captures/${name}-valeurs-essai-${info.project.name}-${theme}.png`,
    fullPage: true,
  });
  const results = await axeAnalyze(page);
  expect(results.violations.map((v) => `${v.id} : ${v.nodes[0]?.target.join(' ') ?? ''}`)).toEqual(
    [],
  );
}

export interface PublishedCampaign {
  id: string;
  workspaceId: string;
  adId: string | null;
  primaryText: string;
}

/** Publie la campagne par l'assistant (fausse Meta), puis la lit en base. */
export async function publishThroughWizard(
  page: Page,
  theme: 'light' | 'dark',
): Promise<PublishedCampaign> {
  const startedAt = new Date(Date.now() - 5_000).toISOString();
  await reachPreview(page, theme);
  await page.getByRole('button', { name: 'Continuer vers la publication' }).click();
  await page.getByRole('button', { name: 'Publier la campagne' }).click();
  await page.getByRole('button', { name: 'J’ai compris' }).click();
  await expect(page.getByText('Ta campagne est envoyée à Meta')).toBeVisible({ timeout: 60_000 });
  const rows = (await (
    await serviceRest(
      `campaigns?status=eq.in_review&created_at=gte.${startedAt}&order=created_at.desc&limit=1&select=id,workspace_id,copy`,
    )
  ).json()) as { id: string; workspace_id: string; copy: { primary_text?: string } }[];
  const campaign = rows[0];
  if (campaign === undefined) throw new Error('Campagne publiée introuvable en base.');
  const ads = (await (
    await serviceRest(`ads?campaign_id=eq.${campaign.id}&select=id&limit=1`)
  ).json()) as { id: string }[];
  return {
    id: campaign.id,
    workspaceId: campaign.workspace_id,
    adId: ads[0]?.id ?? null,
    primaryText: campaign.copy.primary_text ?? '',
  };
}
