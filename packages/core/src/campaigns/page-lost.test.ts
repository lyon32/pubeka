// EC-META-03 : une Page perdue chez Meta ne sert plus à rien côté serveur : ni nouveau brouillon, ni publication, ni reprise,
// ni modification (409 `conflict`, `meta.reason: page_lost`). La mise en pause reste permise (elle ne passe pas par ce garde).
import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import { ANALYSIS, PAGE, world } from './campaigns.test-helper';
import { createDraft } from './create-draft';
import { publishCampaign } from './publish/publish-campaign';
import { KEY_A, publishWorld, rowOf } from './publish/publish.test-helper';
import { updateCampaign } from './update-campaign';

async function failure(promise: Promise<unknown>): Promise<AppError | null> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  return null;
}

function lose(db: { rows: (table: string) => Record<string, unknown>[] }, active = false): void {
  const page = db.rows('pages').find((p) => p.id === PAGE);
  if (page !== undefined) Object.assign(page, { lost_at: '2026-12-20T00:00:00.000Z', active });
}

describe('EC-META-03 — Page perdue chez Meta', () => {
  it('refuse de créer un brouillon avec une Page perdue (409 page_lost), aucune ligne écrite', async () => {
    const { db, ctx } = world();
    lose(db);
    const error = await failure(
      createDraft(ctx, { analysis_id: ANALYSIS, platform: 'meta', page_id: PAGE }),
    );
    expect(error?.code).toBe('conflict');
    expect(error?.opts.meta).toEqual({ reason: 'page_lost' });
    expect(db.rows('campaigns')).toHaveLength(0);
  });

  it('un brouillon sans Page reste créable (la Page n’est pas obligatoire)', async () => {
    const { db, ctx } = world();
    lose(db);
    const view = await createDraft(ctx, { analysis_id: ANALYSIS, platform: 'meta' });
    expect(view.page_id).toBeNull();
  });

  it('refuse de publier avec une Page perdue (409 page_lost), AVANT toute dépense', async () => {
    const w = publishWorld();
    lose(w.db);
    const error = await failure(
      publishCampaign(
        w.ctx,
        w.campaignId,
        { idempotencyKey: KEY_A, acceptLiability: true },
        w.deps,
      ),
    );
    expect(error?.code).toBe('conflict');
    expect(error?.opts.meta).toEqual({ reason: 'page_lost' });
    expect(w.hooks.events).toEqual([]);
    expect(w.jobs.jobs).toHaveLength(0);
  });

  it('refuse de modifier une campagne publiée dont la Page est perdue : page_lost, pas page_limit_reached', async () => {
    const w = publishWorld();
    Object.assign(rowOf(w.db, w.campaignId), { status: 'active', editable: false });
    lose(w.db);
    const error = await failure(
      updateCampaign(w.ctx, w.campaignId, { name: 'Autre nom', version: 1 }),
    );
    expect(error?.code).toBe('conflict');
    expect(error?.opts.meta).toEqual({ reason: 'page_lost' });
  });
});
