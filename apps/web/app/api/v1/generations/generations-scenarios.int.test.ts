// S23 : les modèles d'essai de `supabase/seed.sql` montrent chaque état d'une génération SANS Trigger.dev ni dépense. Le faux
// fournisseur poste lui-même son webhook signé ; ici la livraison est branchée directement sur la vraie route du webhook (pas de
// serveur), puis la vue de la génération est relue comme le ferait l'écran. Les délais sont ceux du produit (2 s, 4 s, 6 s).
import { fakeMediaProviders, resetFakeMediaProviders } from '@pubeka/core';
import { seedWorkspace, type SeededWorkspace } from '@pubeka/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { POST as webhookRoute } from '../webhooks/[provider]/route';
import {
  balance,
  body,
  cancel,
  create,
  fund,
  jobRow,
  json,
  read,
  svc,
  visualRows,
} from './generations-support';

let s: SeededWorkspace;
beforeAll(async () => {
  resetFakeMediaProviders();
  fakeMediaProviders({
    autoComplete: true,
    deliverFetch: (input, init) => {
      const url = new URL(typeof input === 'string' ? input : '');
      const provider = url.pathname.split('/').pop() ?? '';
      return webhookRoute(new Request(url, init), { params: Promise.resolve({ provider }) });
    },
  });
  s = await seedWorkspace();
  await fund(s.workspace.id, 400);
});
afterAll(() => {
  resetFakeMediaProviders();
});

const COUNT = 3;
const withModel = (model: string) => body({ model_id: model, count: COUNT });

interface View {
  status: string;
  credits_reserved: number;
  credits_refunded: number;
  visuals: { status: string }[];
  fallback_offer: { model_id: string } | null;
}

async function launch(model: string): Promise<string> {
  const res = await create(s, s.owner, withModel(model));
  expect(res.status).toBe(202);
  return String((await json(res)).id);
}

async function view(id: string): Promise<View> {
  return (await json(await read(s, s.owner, id))) as unknown as View;
}

/** Relit la génération (comme l'écran) jusqu'à un état final ; borné par le plus long scénario (6 s) plus une marge. */
async function untilSettled(id: string): Promise<View> {
  const deadline = Date.now() + 15_000;
  let current = await view(id);
  while (['queued', 'running'].includes(current.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    current = await view(id);
  }
  return current;
}

describe('S23 modèles d’essai : chaque état sans Trigger.dev ni dépense', () => {
  it('S23 « Modèle d’essai A » : tout réussit, les visuels arrivent un par un puis la génération est terminée', async () => {
    const before = await balance(s.workspace.id);
    const id = await launch('fal:essai-a');
    // Le premier visuel arrive vers 2 s ; à ce moment les deux autres ne sont pas là : l'affichage se fait un par un.
    const deadline = Date.now() + 5_000;
    while ((await visualRows(id)).length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await visualRows(id)).toHaveLength(1);
    expect(['queued', 'running']).toContain((await view(id)).status);
    const done = await untilSettled(id);
    expect(done).toMatchObject({ status: 'completed', credits_refunded: 0 });
    expect(await visualRows(id)).toHaveLength(COUNT);
    expect(await balance(s.workspace.id)).toBe(before - 2 * COUNT);
  }, 20_000);

  it('S23 « Modèle d’essai B » : un visuel sur trois échoue, la génération est partielle et son crédit est rendu', async () => {
    const before = await balance(s.workspace.id);
    const id = await launch('fal:essai-b');
    const done = await untilSettled(id);
    expect(done).toMatchObject({ status: 'partial', credits_refunded: 2 });
    expect(await visualRows(id)).toHaveLength(COUNT - 1);
    expect(await balance(s.workspace.id)).toBe(before - 2 * (COUNT - 1));
  }, 20_000);

  it('S23 « Modèle d’essai C » : tout est refusé, aucun visuel, tous les crédits rendus', async () => {
    const before = await balance(s.workspace.id);
    const id = await launch('fal:essai-c');
    const done = await untilSettled(id);
    expect(done).toMatchObject({ status: 'nsfw', credits_refunded: 2 * COUNT });
    expect(await visualRows(id)).toHaveLength(0);
    expect(await balance(s.workspace.id)).toBe(before);
  }, 20_000);

  it('S23 « Modèle d’essai D » : un visuel sur trois est refusé, les autres arrivent', async () => {
    const id = await launch('fal:essai-d');
    const done = await untilSettled(id);
    expect(done).toMatchObject({ status: 'partial', credits_refunded: 2 });
    expect(await visualRows(id)).toHaveLength(COUNT - 1);
  }, 20_000);

  it('S23 « Modèle d’essai E » : reste en file, propose le secours après l’attente maximale, puis s’annule avec remboursement', async () => {
    const before = await balance(s.workspace.id);
    const id = await launch('higgsfield:essai-e');
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(await view(id)).toMatchObject({ status: 'queued', fallback_offer: null });
    // Attente maximale de la règle de développement : 10 s (le minimum de la table). On recule l'entrée en file au lieu d'attendre.
    const aged = await svc
      .from('generation_jobs')
      .update({ queued_at: new Date(Date.now() - 11_000).toISOString() })
      .eq('id', id);
    expect(aged.error).toBeNull();
    expect(await view(id)).toMatchObject({
      status: 'queued',
      fallback_offer: { model_id: 'fal:essai-a' },
    });
    expect((await cancel(s, s.owner, id)).status).toBe(200);
    expect(await jobRow(id)).toMatchObject({ status: 'canceled' });
    expect(await balance(s.workspace.id)).toBe(before);
  }, 20_000);
});
