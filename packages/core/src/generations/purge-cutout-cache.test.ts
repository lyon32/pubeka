// Ménage du cache de détourage (S22, TR-DON-02) : jamais un détourage dont une génération en cours a besoin.
import { describe, expect, it } from 'vitest';
import { fakeCutoutPng } from './fake-images';
import { create, seedDesign } from './generation-flow.test-helper';
import { setup, WS } from './memory-generation.test-helper';
import { purgeExpiredVisuals } from './purge-expired-visuals';

const CACHE = `${WS}/cutouts/${'c'.repeat(64)}.png`;
const OTHER = `${WS}/cutouts/${'d'.repeat(64)}.png`;

async function withOldCache() {
  const s = setup();
  const created = await create(s, { count: 1 });
  await s.storage.putVisual(CACHE, fakeCutoutPng());
  await s.storage.putVisual(OTHER, fakeCutoutPng());
  return { s, created };
}

describe('S22 ménage du cache de détourage : jamais sous une génération en cours', () => {
  it('TR-DON-02 une génération en attente ou en cours garde son détourage après 7 jours, un cache inutile part', async () => {
    const { s, created } = await withOldCache();
    seedDesign(s, created.generationId, 1, CACHE);
    s.clock.advance({ days: 8 });
    await purgeExpiredVisuals(s.service, s.deps);
    expect(s.storage.files.has(CACHE)).toBe(true);
    expect(s.storage.files.has(OTHER)).toBe(false);
    // Même chose une fois la génération « running ».
    const job = s.db.jobs.get(created.generationId);
    if (job === undefined) throw new Error('génération absente');
    job.status = 'running';
    await purgeExpiredVisuals(s.service, s.deps);
    expect(s.storage.files.has(CACHE)).toBe(true);
  });

  it('TR-DON-02 le design pas encore écrit (photo envoyée au détourage) protège le cache de l’espace', async () => {
    const { s, created } = await withOldCache();
    const job = s.db.jobs.get(created.generationId);
    if (job === undefined) throw new Error('génération absente');
    job.request = { ...(job.request as object), product_image_path: `${WS}/photos/p.png` };
    s.db.designs.delete(created.generationId);
    s.clock.advance({ days: 8 });
    await purgeExpiredVisuals(s.service, s.deps);
    expect(s.storage.files.has(CACHE)).toBe(true);
    expect(s.storage.files.has(OTHER)).toBe(true);
  });

  it('TR-DON-02 une génération terminée ne protège plus rien : le cache part après 7 jours', async () => {
    const { s, created } = await withOldCache();
    seedDesign(s, created.generationId, 1, CACHE);
    await s.db.abandonGeneration(created.generationId, WS, 'generation_failed');
    s.clock.advance({ days: 8 });
    await purgeExpiredVisuals(s.service, s.deps);
    expect(s.storage.files.has(CACHE)).toBe(false);
    expect(s.storage.files.has(OTHER)).toBe(false);
  });

  it('TR-DON-02 si la lecture des générations en cours échoue, rien n’est supprimé dans cet espace', async () => {
    const { s, created } = await withOldCache();
    seedDesign(s, created.generationId, 1, CACHE);
    s.db.activeCutoutRefs = () => Promise.reject(new Error('base en panne'));
    s.clock.advance({ days: 8 });
    await purgeExpiredVisuals(s.service, s.deps);
    expect(s.storage.files.has(CACHE)).toBe(true);
    expect(s.storage.files.has(OTHER)).toBe(true);
  });
});
