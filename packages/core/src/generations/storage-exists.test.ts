import { AppError } from '@pubeka/contracts';
import type { ServiceClient } from '@pubeka/db';
import { describe, expect, it } from 'vitest';
import { createGenerationStorage } from './supabase-adapters';

// Un détourage est PAYÉ : « absent » doit être certain. `exists()` (HEAD, sans corps) rend 400 pour un objet absent comme pour une
// requête refusée ; la LISTE du dossier, elle, distingue les deux : vide = absent, erreur = panne.
interface Reply {
  data: { id: string | null; name: string }[] | null;
  error: { status: number } | null;
}
function serviceWithList(reply: Reply) {
  const calls: unknown[][] = [];
  const list = (...args: unknown[]) => {
    calls.push(args);
    return Promise.resolve(reply);
  };
  // Faux client réduit à ce que l'adaptateur appelle.
  const svc = { storage: { from: () => ({ list }) } } as unknown as ServiceClient;
  return { storage: createGenerationStorage(svc), calls };
}

describe("createGenerationStorage.existsVisual (TR-MED-02 : premier détourage d'une photo)", () => {
  it('un détourage absent du cache répond false, sans lever', async () => {
    const { storage, calls } = serviceWithList({ data: [], error: null });
    expect(await storage.existsVisual('w/cutouts/abc.png')).toBe(false);
    expect(calls).toEqual([['w/cutouts', { search: 'abc.png', limit: 100 }]]);
  });

  it('un objet présent répond true ; un nom seulement ressemblant ou un dossier, false', async () => {
    const present = serviceWithList({ data: [{ id: '1', name: 'abc.png' }], error: null });
    expect(await present.storage.existsVisual('w/cutouts/abc.png')).toBe(true);
    const near = serviceWithList({
      data: [
        { id: '1', name: 'xabc.png' },
        { id: null, name: 'abc.png' },
      ],
      error: null,
    });
    expect(await near.storage.existsVisual('w/cutouts/abc.png')).toBe(false);
  });

  it.each([400, 403, 404, 500])(
    'une erreur %i du stockage n’est JAMAIS prise pour « absent » (sinon le détourage serait repayé)',
    async (status) => {
      const { storage } = serviceWithList({ data: null, error: { status } });
      await expect(storage.existsVisual('w/cutouts/abc.png')).rejects.toSatisfy(
        (e) => e instanceof AppError && e.code === 'internal_error' && e.cause !== undefined,
      );
    },
  );
});
