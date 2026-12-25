// S23 : choisir (ou retirer) le visuel d'une campagne par PATCH `visual_id`. La règle (verrou, visuel réservé ou échu) est
// dans la fonction SQL, prouvée sur la vraie base ; ici : le mélange refusé, le rôle, l'espace et la traduction des refus.
import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import { updateCampaign } from './update-campaign';
import { addDraft, OTHER_W, world } from './campaigns.test-helper';

const VISUAL = '00000000-0000-4000-8000-0000000000f1';

async function failure(promise: Promise<unknown>): Promise<AppError | string> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof AppError ? error : `autre:${String(error)}`;
  }
}

function withOutcome(outcome: string, reason: string | null = null) {
  const w = world();
  const id = addDraft(w.db);
  w.db.rpcHandlers.set('use_visual_in_campaign', (args) => {
    if (outcome === 'done') {
      const row = w.db.rows('campaigns').find((r) => r.id === id);
      if (row !== undefined) Object.assign(row, { visual_id: args.p_visual, version: 2 });
    }
    return [{ outcome, reason, released_visual_id: null, version: outcome === 'done' ? 2 : null }];
  });
  return { ...w, id };
}

describe('TR-VIS-CAMP : PATCH visual_id', () => {
  it('choisit le visuel : 200, la campagne le dit, la version avance', async () => {
    const { ctx, db, id } = withOutcome('done');
    const view = await updateCampaign(ctx, id, { version: 1, visual_id: VISUAL });
    expect(view.visual_id).toBe(VISUAL);
    expect(view.version).toBe(2);
    expect(db.rpcCalls[0]).toMatchObject({
      name: 'use_visual_in_campaign',
      args: {
        p_workspace: ctx.workspace.id,
        p_campaign: id,
        p_visual: VISUAL,
        p_expected_version: 1,
      },
    });
  });

  it('même visuel renvoyé deux fois (noop) : 200, rien ne change', async () => {
    const { ctx, id } = withOutcome('noop');
    const view = await updateCampaign(ctx, id, { version: 1, visual_id: VISUAL });
    expect(view.version).toBe(1);
  });

  it('visual_id nul : retour à la photo', async () => {
    const { ctx, db, id } = withOutcome('done');
    await updateCampaign(ctx, id, { version: 1, visual_id: null });
    expect(db.rpcCalls[0]?.args.p_visual).toBeNull();
  });

  it('visual_id mélangé à un autre champ : validation_failed, aucune écriture', async () => {
    const { ctx, db, id } = withOutcome('done');
    const error = await failure(
      updateCampaign(ctx, id, { version: 1, visual_id: VISUAL, name: 'x' }),
    );
    expect(error).toBeInstanceOf(AppError);
    expect(error instanceof AppError && error.code).toBe('validation_failed');
    expect(db.rpcCalls).toHaveLength(0);
  });

  it('visuel supprimé, réservé ou échu : 410 gone avec la raison', async () => {
    for (const reason of ['deleted', 'reserved', 'expired']) {
      const { ctx, id } = withOutcome('gone', reason);
      const error = await failure(updateCampaign(ctx, id, { version: 1, visual_id: VISUAL }));
      expect(error instanceof AppError && [error.code, error.opts.meta?.reason]).toEqual([
        'gone',
        `visual_${reason}`,
      ]);
    }
  });

  it('visuel inconnu ou d’un autre espace : 404', async () => {
    const { ctx, id } = withOutcome('visual_not_found');
    const error = await failure(updateCampaign(ctx, id, { version: 1, visual_id: VISUAL }));
    expect(error instanceof AppError && error.code).toBe('not_found');
  });

  it('campagne non modifiable ou version périmée : le même 409 que le PATCH existant', async () => {
    for (const outcome of ['campaign_not_editable', 'stale_version']) {
      const { ctx, id } = withOutcome(outcome);
      const error = await failure(updateCampaign(ctx, id, { version: 1, visual_id: VISUAL }));
      expect(error instanceof AppError && [error.code, error.opts.meta?.reason]).toEqual([
        'conflict',
        outcome,
      ]);
    }
  });

  it('campagne d’un autre espace : 404 sans appeler la base de choix', async () => {
    const { ctx, db } = world();
    const id = addDraft(db, { workspace_id: OTHER_W });
    const error = await failure(updateCampaign(ctx, id, { version: 1, visual_id: VISUAL }));
    expect(error instanceof AppError && error.code).toBe('not_found');
    expect(db.rpcCalls).toHaveLength(0);
  });

  it('lecteur : 403, aucun appel', async () => {
    const { ctx, db } = world({ role: 'viewer' });
    const id = addDraft(db);
    const error = await failure(updateCampaign(ctx, id, { version: 1, visual_id: VISUAL }));
    expect(error instanceof AppError && error.code).toBe('role_insufficient');
    expect(db.rpcCalls).toHaveLength(0);
  });
});
