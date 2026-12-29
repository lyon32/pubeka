// EC-META-13 : une Page sans droit de publicité (`tasks` de Meta sans ADVERTISE…) ne publie pas : 409 `conflict`, `meta.reason: page_no_ads_right`,
// AVANT toute dépense. Droit inconnu (null) : on ne bloque pas. EC-META-14 : WhatsApp jamais lu n'est pas « non relié ».
// C'est le COMPTE publicitaire qui paie la publicité ; la Page n'en paie jamais : ce garde ne parle que du droit d'utiliser la Page.
import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import { PAGE } from '../campaigns.test-helper';
import { publishCampaign } from './publish-campaign';
import { KEY_A, publishWorld, rowOf } from './publish.test-helper';

async function failure(promise: Promise<unknown>): Promise<AppError | null> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  return null;
}

function setPage(db: { rows: (table: string) => Record<string, unknown>[] }, patch: object): void {
  const page = db.rows('pages').find((p) => p.id === PAGE);
  if (page !== undefined) Object.assign(page, patch);
}

const publish = (w: ReturnType<typeof publishWorld>) =>
  publishCampaign(w.ctx, w.campaignId, { idempotencyKey: KEY_A, acceptLiability: true }, w.deps);

describe('EC-META-13 : droit de publicité de la Page', () => {
  it('une Page active sans droit de publicité : 409 page_no_ads_right, rien n’est dépensé ni envoyé', async () => {
    const w = publishWorld();
    setPage(w.db, { can_advertise: false });
    const error = await failure(publish(w));
    expect(error?.code).toBe('conflict');
    expect(error?.opts.meta).toEqual({ reason: 'page_no_ads_right' });
    expect(w.hooks.events).toEqual([]);
    expect(w.jobs.jobs).toHaveLength(0);
    expect(rowOf(w.db, w.campaignId).status).toBe('draft');
  });

  it('droit inconnu (null) : la publication n’est pas bloquée', async () => {
    const w = publishWorld();
    setPage(w.db, { can_advertise: null });
    await expect(publish(w)).resolves.toBeDefined();
  });

  it('droit présent (true) : la publication part', async () => {
    const w = publishWorld();
    setPage(w.db, { can_advertise: true });
    await expect(publish(w)).resolves.toBeDefined();
  });

  it('une Page perdue passe avant : page_lost, pas page_no_ads_right', async () => {
    const w = publishWorld();
    setPage(w.db, { can_advertise: false, lost_at: '2026-12-20T00:00:00.000Z', active: false });
    const error = await failure(publish(w));
    expect(error?.opts.meta).toEqual({ reason: 'page_lost' });
  });
});

describe('EC-META-14 : WhatsApp d’une Page, lu ou non', () => {
  const whatsapp = (w: ReturnType<typeof publishWorld>) => {
    const row = rowOf(w.db, w.campaignId);
    Object.assign(row, { destination: 'WHATSAPP' });
  };

  it('non relié ET lu : « WhatsApp n’est pas relié à cette Page » (code whatsapp_not_linked)', async () => {
    const w = publishWorld();
    whatsapp(w);
    setPage(w.db, { whatsapp_linked: false, whatsapp_checked_at: '2026-12-29T09:00:00.000Z' });
    const error = await failure(publish(w));
    expect(error?.code).toBe('validation_failed');
    expect(error?.opts.errors).toContainEqual(
      expect.objectContaining({ field: 'destination', code: 'whatsapp_not_linked' }),
    );
  });

  it('jamais lu : on ne dit pas « non relié », on dit qu’on n’a pas pu vérifier (code whatsapp_unverified)', async () => {
    const w = publishWorld();
    whatsapp(w);
    setPage(w.db, { whatsapp_linked: false, whatsapp_checked_at: null });
    const error = await failure(publish(w));
    expect(error?.opts.errors).toContainEqual(
      expect.objectContaining({ field: 'destination', code: 'whatsapp_unverified' }),
    );
    expect(JSON.stringify(error?.opts)).not.toContain('237650198196');
  });

  it('dernière valeur lue « relié » mais relecture impossible depuis : la publication n’est pas bloquée', async () => {
    const w = publishWorld();
    whatsapp(w);
    setPage(w.db, { whatsapp_linked: true, whatsapp_checked_at: '2026-12-01T09:00:00.000Z' });
    await expect(publish(w)).resolves.toBeDefined();
  });
});
