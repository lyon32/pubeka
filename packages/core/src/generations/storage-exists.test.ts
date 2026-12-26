import { AppError } from '@pubeka/contracts';
import type { ServiceClient } from '@pubeka/db';
import { describe, expect, it } from 'vitest';
import { createGenerationStorage } from './supabase-adapters';

// Réponse de `storage.from(b).exists(path)` de @supabase/storage-js 2.x : un objet ABSENT rend { data: false, error } (400 ou 404),
// ce n'est pas une panne. Seule une autre erreur (réseau, 500) en est une.
function serviceWithExists(reply: { data: boolean | null; error: { status: number } | null }) {
  const storage = { from: () => ({ exists: () => Promise.resolve(reply) }) };
  // Faux client réduit à ce que l'adaptateur appelle.
  return { storage } as unknown as ServiceClient;
}

describe("createGenerationStorage.existsVisual (TR-MED-02 : premier détourage d'une photo)", () => {
  it('un détourage absent du cache (400/404) répond false, sans lever', async () => {
    for (const status of [400, 404]) {
      const storage = createGenerationStorage(
        serviceWithExists({ data: false, error: { status } }),
      );
      expect(await storage.existsVisual('w/cutouts/abc.png')).toBe(false);
    }
  });

  it('un objet présent répond true', async () => {
    const storage = createGenerationStorage(serviceWithExists({ data: true, error: null }));
    expect(await storage.existsVisual('w/cutouts/abc.png')).toBe(true);
  });

  it('une vraie panne reste une erreur interne, avec sa cause', async () => {
    const storage = createGenerationStorage(
      serviceWithExists({ data: null, error: { status: 500 } }),
    );
    await expect(storage.existsVisual('w/cutouts/abc.png')).rejects.toSatisfy(
      (e) => e instanceof AppError && e.code === 'internal_error' && e.cause !== undefined,
    );
  });
});
