// S23 : « Créer avec l'IA » dans l'assistant reprend la photo donnée à l'étape Sources de CETTE campagne, sans la redemander.
// Tout est contrôlé AVANT la réservation de crédits ; le chemin de stockage reste côté serveur.
import { AppError } from '@pubeka/contracts';
import { describe, expect, it } from 'vitest';
import { createGeneration } from './create-generation';
import { fakeOpaquePng } from './fake-images';
import { parseStoredRequest } from './generation-schemas';
import { OTHER_WS, setup, standardModel, WS } from './memory-generation.test-helper';

const CAMPAIGN = 'a0000000-0000-4000-8000-0000000000c1';
const PHOTO = `${WS}/sources/photo.png`;
const OWN = `${WS}/mine.png`;

const BODY = {
  capability: 'c2_reference_to_image',
  model_id: 'fal:main',
  level: 'standard',
  count: 3,
  campaign_id: CAMPAIGN,
};

function seeded(over: { ws?: string; path?: string | null; expiresAt?: Date | null } = {}) {
  const s = setup();
  s.db.models.set(
    'fal:main',
    standardModel({
      id: 'fal:main',
      providerCode: 'fal',
      capabilities: ['c2_reference_to_image'],
    }),
  );
  s.db.campaignPhotos.set(CAMPAIGN, {
    ws: over.ws ?? WS,
    path: over.path === undefined ? PHOTO : over.path,
    expiresAt: over.expiresAt ?? null,
  });
  s.storage.sources.set(PHOTO, fakeOpaquePng());
  s.storage.sources.set(OWN, fakeOpaquePng());
  return s;
}

const stored = (s: ReturnType<typeof seeded>, id: string) =>
  parseStoredRequest(s.db.jobs.get(id)?.request)?.request;

describe('S23 : la photo de la campagne reprise par la génération (TR-VIS-PHOTO)', () => {
  it('reprend la photo source de la campagne quand le client n’en envoie pas', async () => {
    const s = seeded();
    const out = await createGeneration(s.member(), s.deps, BODY, 'k1');
    expect(stored(s, out.generationId)?.product_image_path).toBe(PHOTO);
  });

  it('le chemin envoyé par le client l’emporte sur la photo de la campagne', async () => {
    const s = seeded();
    const out = await createGeneration(
      s.member(),
      s.deps,
      { ...BODY, product_image_path: OWN },
      'k2',
    );
    expect(stored(s, out.generationId)?.product_image_path).toBe(OWN);
  });

  it('une campagne d’un autre espace répond not_found, rien n’est réservé', async () => {
    const s = seeded({ ws: OTHER_WS });
    const before = s.db.balance;
    await expect(createGeneration(s.member(), s.deps, BODY, 'k3')).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(s.db.balance).toBe(before);
  });

  it.each([
    ['absente', { path: null }],
    ['expirée', { expiresAt: new Date('2026-10-10T08:00:00Z') }],
  ])('une photo %s : validation_failed avant toute réservation', async (_name, over) => {
    const s = seeded(over);
    const before = s.db.balance;
    const error = await createGeneration(s.member(), s.deps, BODY, 'k4').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'validation_failed' });
    expect(s.db.balance).toBe(before);
  });

  it('un fichier disparu du stockage : validation_failed avant toute réservation', async () => {
    const s = seeded();
    s.storage.sources.delete(PHOTO);
    const before = s.db.balance;
    await expect(createGeneration(s.member(), s.deps, BODY, 'k5')).rejects.toMatchObject({
      code: 'validation_failed',
    });
    expect(s.db.balance).toBe(before);
  });

  it('le même Idempotency-Key ne réserve qu’une fois, même si la photo a expiré entre-temps', async () => {
    const s = seeded();
    const first = await createGeneration(s.member(), s.deps, BODY, 'k6');
    const after = s.db.balance;
    s.db.campaignPhotos.set(CAMPAIGN, { ws: WS, path: null, expiresAt: null });
    const again = await createGeneration(s.member(), s.deps, BODY, 'k6');
    expect(again.generationId).toBe(first.generationId);
    expect(again.created).toBe(false);
    expect(s.db.balance).toBe(after);
  });

  it('une capacité sans photo (c1) ne lit pas la campagne', async () => {
    const s = seeded({ path: null });
    s.db.models.set('fal:main', standardModel({ id: 'fal:main', providerCode: 'fal' }));
    const out = await createGeneration(
      s.member(),
      s.deps,
      { ...BODY, capability: 'c1_text_to_image' },
      'k7',
    );
    expect(stored(s, out.generationId)?.product_image_path).toBeUndefined();
  });
});
