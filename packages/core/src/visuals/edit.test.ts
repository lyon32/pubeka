import { AppError } from '@pubeka/contracts';
import type * as Media from '@pubeka/media';
import { renderVisual } from '@pubeka/media';
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { collectResult } from '../generations/collect-result';
import { deliver, submitAll } from '../generations/generation-flow.test-helper';
import { OTHER_WS, WS } from '../generations/memory-generation.test-helper';
import { launchGeneration } from '../generations/tasks';
import { classifyEdit } from './classify-edit';
import { applyLayerEdit } from './edit';
import { createVisualFormat } from './formats';
import { startSceneEdit } from './scene-edit';
import { deliveredVisual, warmRenderer } from './visual-flow.test-helper';
import { readLayers, readRenderPaths, readVisualSpec } from './visual-spec';

// Le vrai rendu par défaut ; un test qui ne vérifie que la LOGIQUE le remplace par un rendu factice (`fakeRender`).
vi.mock('@pubeka/media', async (original) => {
  const real = await original<typeof Media>();
  return { ...real, renderVisual: vi.fn(real.renderVisual) };
});

// Le premier rendu du processus paie l'initialisation de Satori et de sharp : on la fait ici, hors du délai des tests.
beforeAll(warmRenderer);

/** Rendu factice : le « fichier » contient le format et les calques reçus, donc on peut lire quel texte il porte. */
const fakeRender: typeof renderVisual = ({ format, layers }) =>
  Promise.resolve({
    png: new TextEncoder().encode(JSON.stringify({ format, layers })),
    overflow: [],
    width: 1,
    height: 1,
  });

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof AppError ? e.code : 'autre';
  }
};

const SET_CONTACT = [{ role: 'contact', op: 'set_text', value: '+237 6 99 00 11 22' }];

describe('TR-MED-03 modifier un calque : gratuit, sans fournisseur, sans IA', () => {
  it('TR-MED-03 changer le numéro : 0 appel fournisseur, 0 appel IA, 0 crédit, scène identique octet pour octet', async () => {
    const { s, visual, design, ctx, scenePath } = await deliveredVisual();
    const scene = s.storage.files.get(scenePath);
    const sentBefore = s.fal.received().length + s.higgsfield.received().length;
    const balance = s.db.balance;
    const spent = s.db.spentUsd.fal;

    const out = await applyLayerEdit(ctx, design.deps, visual.id, SET_CONTACT);

    expect(out.saved).toBe(true);
    expect(out.visual.rev).toBe(1);
    expect(s.fal.received().length + s.higgsfield.received().length).toBe(sentBefore);
    expect(design.gateway.calls).toHaveLength(0);
    expect(s.db.balance).toBe(balance);
    expect(s.db.spentUsd.fal).toBe(spent);
    expect(s.db.usageLog).toEqual([]);
    expect(s.storage.files.get(scenePath)).toBe(scene);
    const layers = readLayers(s.db.visuals[0]?.layers);
    expect(layers.find((l) => l.role === 'contact')).toMatchObject({ text: '+237 6 99 00 11 22' });
    expect(layers.find((l) => l.role === 'price')).toMatchObject({ text: '25 000 F' });
  });

  it('TR-MED-03 le fichier enregistré est le rendu exact des nouveaux calques (vrai rendu)', async () => {
    const { s, visual, design, ctx, scenePath } = await deliveredVisual();
    await applyLayerEdit(ctx, design.deps, visual.id, SET_CONTACT);
    const after = readRenderPaths(s.db.visuals[0]?.renderPaths);
    const expected = await renderVisual({
      scene: s.storage.files.get(scenePath) ?? new Uint8Array(),
      cutout: s.storage.files.get(after.cutout ?? '') ?? null,
      placement: { x: 0.5, y: 0.55, scale: 0.8, shadow: 'soft' },
      layoutId: 'hero_bottom_band',
      format: '4:5',
      layers: readLayers(s.db.visuals[0]?.layers),
      brand: { primaryHex: '#1B4D3E', accentHex: '#E8A33D' },
    });
    expect(
      Buffer.from(s.storage.files.get(after['4:5'] ?? '') ?? []).equals(Buffer.from(expected.png)),
    ).toBe(true);
  });

  it('TR-MED-03 aucun format ne garde l’ancien texte : les 4 formats déjà créés sont tous refaits', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    vi.mocked(renderVisual).mockImplementation(fakeRender);
    onTestFinished(() => void vi.mocked(renderVisual).mockReset());
    for (const format of ['9:16', '1:1', '1.91:1'] as const)
      await createVisualFormat(ctx, design.deps, visual.id, format);
    const before = readRenderPaths(s.db.visuals[0]?.renderPaths);
    const keys = ['1.91:1', '1:1', '4:5', '9:16', 'cutout'];
    expect(Object.keys(before).sort()).toEqual(keys);

    await applyLayerEdit(ctx, design.deps, visual.id, SET_CONTACT);

    const after = readRenderPaths(s.db.visuals[0]?.renderPaths);
    expect(Object.keys(after).sort()).toEqual(keys);
    expect(after.cutout).toBe(before.cutout);
    const spec = readVisualSpec(s.db.visuals[0]?.spec);
    expect(spec.version === 1 && spec.rev).toBeGreaterThanOrEqual(1);
    for (const format of ['4:5', '9:16', '1:1', '1.91:1'] as const) {
      // L'ancien fichier est supprimé ; le nouveau est celui de CE format, avec les nouveaux calques seulement.
      expect(s.storage.files.has(before[format] ?? '')).toBe(false);
      const file = Buffer.from(s.storage.files.get(after[format] ?? '') ?? []).toString();
      expect(JSON.parse(file)).toEqual({ format, layers: readLayers(s.db.visuals[0]?.layers) });
      expect(file).toContain('+237 6 99 00 11 22');
      expect(file).not.toContain('+237 6 12 34 56 78');
    }
  });

  it('TR-MED-03 instruction libre : classification sans appel image, sans crédit', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const balance = s.db.balance;
    const out = await classifyEdit(
      ctx,
      design.deps,
      visual.id,
      'change le numéro en +237 6 99 00 11 22',
    );
    expect(out).toMatchObject({
      type: 'layer_edit',
      patch: [{ role: 'contact', op: 'set_text', value: '+237 6 99 00 11 22' }],
    });
    const scene = await classifyEdit(ctx, design.deps, visual.id, 'fond plus sombre');
    expect(scene.type).toBe('scene_edit');
    const vague = await classifyEdit(ctx, design.deps, visual.id, 'améliore-le');
    expect(vague).toMatchObject({ type: 'ambiguous', flags: ['AMBIGUOUS_EDIT'] });
    expect(design.gateway.calls).toHaveLength(3);
    expect(s.fal.received()).toHaveLength(1);
    expect(s.db.balance).toBe(balance);
    // Rien n'est modifié par une classification.
    expect(readLayers(s.db.visuals[0]?.layers).find((l) => l.role === 'contact')).toMatchObject({
      text: '+237 6 12 34 56 78',
    });
  });

  it('couleur, retrait et nouveau logo : chemin structuré, le logo doit appartenir à l’espace', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const ok = await applyLayerEdit(ctx, design.deps, visual.id, [
      { role: 'price', op: 'set_color', value: '#FFFFFF' },
      { role: 'contact', op: 'remove' },
    ]);
    expect(ok.saved).toBe(true);
    const layers = readLayers(s.db.visuals[0]?.layers);
    expect(layers.map((l) => l.role)).toEqual(['headline', 'price']);

    const own = `${WS}/logo/nouveau.png`;
    const other = `${OTHER_WS}/logo/autre.png`;
    s.storage.brand.set(own, (await import('../generations/fake-images')).fakeScenePng());
    s.storage.brand.set(other, (await import('../generations/fake-images')).fakeScenePng());
    expect(
      await code(
        applyLayerEdit(ctx, design.deps, visual.id, [
          { role: 'logo', op: 'set_logo', value: other },
        ]),
      ),
    ).toBe('validation_failed');
    s.storage.brand.set(`${WS}/logo/svg.png`, new TextEncoder().encode('<svg onload="x()"/>'));
    expect(
      await code(
        applyLayerEdit(ctx, design.deps, visual.id, [
          { role: 'logo', op: 'set_logo', value: `${WS}/logo/svg.png` },
        ]),
      ),
    ).toBe('validation_failed');
    const logo = await applyLayerEdit(ctx, design.deps, visual.id, [
      { role: 'logo', op: 'set_logo', value: own },
    ]);
    expect(logo.saved).toBe(true);
    expect(readLayers(s.db.visuals[0]?.layers).at(-1)).toEqual({ role: 'logo', path: own });
  });

  it('EC-CRED-13 modification qui déborde : rien n’est enregistré, overflow renvoyé', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const files = [...s.storage.files.keys()].sort();
    const before = JSON.stringify(s.db.visuals[0]);
    const out = await applyLayerEdit(ctx, design.deps, visual.id, [
      { role: 'headline', op: 'set_text', value: 'Supercalifragilistic'.repeat(6) },
    ]);
    expect(out.saved).toBe(false);
    expect(out.overflow).toMatchObject([{ role: 'headline', reason: 'too_long' }]);
    expect(JSON.stringify(s.db.visuals[0])).toBe(before);
    expect([...s.storage.files.keys()].sort()).toEqual(files);
    // Un caractère absent de Sora est signalé de la même façon, jamais dessiné en carré.
    const glyph = await applyLayerEdit(ctx, design.deps, visual.id, [
      { role: 'price', op: 'set_text', value: 'Prix ɛ 500' },
    ]);
    expect(glyph.saved).toBe(false);
    expect(glyph.overflow).toMatchObject([{ role: 'price', reason: 'missing_glyph' }]);
  });

  it('S22 spec périmé (rev) : conflict, le nouveau fichier est supprimé et l’ancien rendu reste', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const files = [...s.storage.files.keys()].sort();
    // Une autre modification est passée entre la lecture et l'écriture : la base refuse la version attendue.
    vi.spyOn(s.db, 'updateVisualRender').mockResolvedValueOnce(false);
    expect(await code(applyLayerEdit(ctx, design.deps, visual.id, SET_CONTACT))).toBe('conflict');
    expect([...s.storage.files.keys()].sort()).toEqual(files);
  });

  it('S22 fichiers expirés : gone', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    s.clock.advance({ days: 8 });
    expect(await code(applyLayerEdit(ctx, design.deps, visual.id, SET_CONTACT))).toBe('gone');
    const deleted = await deliveredVisual();
    deleted.s.db.visuals[0]!.deleted = true;
    expect(
      await code(applyLayerEdit(deleted.ctx, deleted.design.deps, deleted.visual.id, SET_CONTACT)),
    ).toBe('gone');
    expect(s.db.visuals).toHaveLength(1);
  });

  it('S22 visuel v0 : modification refusée (legacy_visual)', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    s.db.visuals[0]!.spec = { version: 0, source: 'generation', answers: [] };
    const error = await applyLayerEdit(ctx, design.deps, visual.id, SET_CONTACT).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('conflict');
    expect((error as AppError).opts.meta).toMatchObject({ reason: 'legacy_visual' });
    expect(await code(createVisualFormat(ctx, design.deps, visual.id, '9:16'))).toBe('conflict');
  });

  it('droits : lecteur refusé, autre espace = not_found, espace en lecture seule refusé, patch invalide = 400', async () => {
    const { s, visual, design } = await deliveredVisual();
    expect(
      await code(applyLayerEdit(s.member('viewer'), design.deps, visual.id, SET_CONTACT)),
    ).toBe('role_insufficient');
    expect(
      await code(applyLayerEdit(s.member('editor'), design.deps, visual.id, SET_CONTACT)),
    ).toBeNull();
    expect(
      await code(
        applyLayerEdit(s.member('owner', 'read_only'), design.deps, visual.id, SET_CONTACT),
      ),
    ).toBe('workspace_read_only');
    const other = {
      ...s.member(),
      workspace: { id: OTHER_WS, role: 'owner' as const, access: 'active' as const },
    };
    expect(await code(applyLayerEdit(other, design.deps, visual.id, SET_CONTACT))).toBe(
      'not_found',
    );
    expect(await code(createVisualFormat(other, design.deps, visual.id, '1:1'))).toBe('not_found');
    expect(
      await code(
        applyLayerEdit(s.member(), design.deps, visual.id, [
          { role: 'contact', op: 'set_text', value: '' },
        ]),
      ),
    ).toBe('validation_failed');
    expect(await code(applyLayerEdit(s.member(), design.deps, visual.id, 'n’importe quoi'))).toBe(
      'validation_failed',
    );
    expect(
      await code(classifyEdit(s.member('viewer'), design.deps, visual.id, 'fond plus sombre')),
    ).toBe('role_insufficient');
  });
});

describe('S22 chemins propres à chaque écriture (concurrence)', () => {
  const referenced = (s: Awaited<ReturnType<typeof deliveredVisual>>['s']) =>
    Object.entries(readRenderPaths(s.db.visuals[0]?.renderPaths)).filter(([k]) => k !== 'cutout');

  it('deux modifications simultanées de la même version : le fichier référencé existe et porte le texte gagnant', async () => {
    const { s, visual, design, ctx, scenePath } = await deliveredVisual();
    const edit = (value: string) =>
      applyLayerEdit(ctx, design.deps, visual.id, [{ role: 'contact', op: 'set_text', value }]);
    const results = await Promise.allSettled([
      edit('+237 6 11 11 11 11'),
      edit('+237 6 22 22 22 22'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const layers = readLayers(s.db.visuals[0]?.layers);
    const expected = await renderVisual({
      scene: s.storage.files.get(scenePath) ?? new Uint8Array(),
      cutout:
        s.storage.files.get(readRenderPaths(s.db.visuals[0]?.renderPaths).cutout ?? '') ?? null,
      placement: { x: 0.5, y: 0.55, scale: 0.8, shadow: 'soft' },
      layoutId: 'hero_bottom_band',
      format: '4:5',
      layers,
      brand: { primaryHex: '#1B4D3E', accentHex: '#E8A33D' },
    });
    const path = referenced(s)[0]?.[1];
    expect(
      Buffer.from(s.storage.files.get(path ?? '') ?? []).equals(Buffer.from(expected.png)),
    ).toBe(true);
  });

  it('deux créations simultanées du même format : le fichier référencé existe', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    await Promise.allSettled([
      createVisualFormat(ctx, design.deps, visual.id, '9:16'),
      createVisualFormat(ctx, design.deps, visual.id, '9:16'),
    ]);
    for (const [, path] of referenced(s)) expect(s.storage.files.has(path)).toBe(true);
  });

  it('une modification qui déborde pendant qu’une autre réussit : le fichier de la réussite reste', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    await Promise.allSettled([
      applyLayerEdit(ctx, design.deps, visual.id, SET_CONTACT),
      applyLayerEdit(ctx, design.deps, visual.id, [
        { role: 'headline', op: 'set_text', value: 'Supercalifragilistic'.repeat(6) },
      ]),
    ]);
    for (const [, path] of referenced(s)) expect(s.storage.files.has(path)).toBe(true);
    expect(readLayers(s.db.visuals[0]?.layers).find((l) => l.role === 'contact')).toMatchObject({
      text: '+237 6 99 00 11 22',
    });
  });
});

describe('version du visuel (garde de concurrence)', () => {
  it('deux écritures de la même version : la première passe, la seconde est refusée', async () => {
    const { s, visual } = await deliveredVisual();
    const update = { spec: { version: 1 }, layers: [], renderPaths: {} };
    expect(await s.db.updateVisualRender(visual.id, WS, 0, update)).toBe(true);
    expect(await s.db.updateVisualRender(visual.id, WS, 0, update)).toBe(false);
    expect(s.db.visuals[0]?.spec.rev).toBe(1);
  });
});

describe('S23 course modification ↔ ménage (visuel réservé = expiré)', () => {
  const claim = (s: Awaited<ReturnType<typeof deliveredVisual>>['s']) => {
    const v = s.db.visuals[0];
    if (v !== undefined) v.leaseUntil = '2026-12-25T12:00:00.000Z';
  };

  it('S23 un visuel déjà réservé : calque, format, scène et classement répondent gone', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    claim(s);
    expect(await code(applyLayerEdit(ctx, design.deps, visual.id, SET_CONTACT))).toBe('gone');
    expect(await code(createVisualFormat(ctx, design.deps, visual.id, '9:16'))).toBe('gone');
    const scene = startSceneEdit(ctx, s.deps, visual.id, {
      instruction: 'fond plus sombre',
      model_id: 'fal:edit',
      level: 'standard',
      idempotencyKey: 'gone-1',
    });
    expect(await code(scene)).toBe('gone');
    expect(await code(classifyEdit(ctx, design.deps, visual.id, 'change le prix'))).toBe('gone');
  });

  it('S23 la réservation arrive PENDANT le rendu du calque : gone, rien d’enregistré, aucun fichier orphelin', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const before = new Set(s.storage.files.keys());
    const record = JSON.stringify(s.db.visuals[0]);
    const put = s.storage.putVisual.bind(s.storage);
    s.storage.putVisual = async (path: string, bytes: Uint8Array) => {
      await put(path, bytes);
      claim(s);
    };
    expect(await code(applyLayerEdit(ctx, design.deps, visual.id, SET_CONTACT))).toBe('gone');
    expect(JSON.stringify({ ...s.db.visuals[0], leaseUntil: null })).toBe(
      JSON.stringify({ ...JSON.parse(record), leaseUntil: null }),
    );
    expect(new Set(s.storage.files.keys())).toEqual(before);
  });

  it('S23 la réservation arrive PENDANT la création d’un format : gone, rien d’enregistré, aucun fichier orphelin', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const before = new Set(s.storage.files.keys());
    const put = s.storage.putVisual.bind(s.storage);
    s.storage.putVisual = async (path: string, bytes: Uint8Array) => {
      await put(path, bytes);
      claim(s);
    };
    expect(await code(createVisualFormat(ctx, design.deps, visual.id, '9:16'))).toBe('gone');
    expect(Object.keys(readRenderPaths(s.db.visuals[0]?.renderPaths))).not.toContain('9:16');
    expect(new Set(s.storage.files.keys())).toEqual(before);
  });
});

describe('TR-MED-04 autres formats', () => {
  it('TR-MED-04 format 9:16 créé sans crédit et sans appel fournisseur', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const balance = s.db.balance;
    const sent = s.fal.received().length;
    const out = await createVisualFormat(ctx, design.deps, visual.id, '9:16');
    expect(out.method).toBe('crop');
    expect(s.db.balance).toBe(balance);
    expect(s.fal.received()).toHaveLength(sent);
    expect(design.gateway.calls).toHaveLength(0);
    const png = s.storage.files.get(out.path);
    const view = new DataView((png ?? new Uint8Array(24)).buffer, png?.byteOffset ?? 0);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([1080, 1920]);
    // Idempotent : le même format demandé deux fois ne crée rien de plus.
    const files = s.storage.files.size;
    expect((await createVisualFormat(ctx, design.deps, visual.id, '9:16')).path).toBe(out.path);
    expect(s.storage.files.size).toBe(files);
  });
});

describe('S22 modification de scène', () => {
  it('S22 modification de scène : passe par createGeneration, crédits réservés, scène seule envoyée en référence', async () => {
    const { s, visual, design, ctx, scenePath } = await deliveredVisual();
    const balance = s.db.balance;
    const created = await startSceneEdit(ctx, s.deps, visual.id, {
      instruction: 'fond plus sombre',
      model_id: 'fal:edit',
      level: 'standard',
      idempotencyKey: 'edit-1',
    });
    expect(created).toMatchObject({ created: true, designed: false });
    expect(s.db.balance).toBe(balance - 3);
    expect(s.db.jobs.get(created.generationId)?.request).toMatchObject({
      capability: 'c3_edit',
      edit_of_visual_id: visual.id,
      instruction: 'fond plus sombre',
      format: '4:5',
    });
    // Pas de media.design : l'envoi part directement.
    const launched = await launchGeneration(design.deps.jobs, created, WS);
    expect(launched.queued).toBe(1);
    expect(design.enqueued.map((e) => e.taskId)).toEqual(['media.submit']);
    await submitAll(s, created);
    const sent = s.fal.received().at(-1);
    expect(sent?.input.prompt).toBe('fond plus sombre');
    expect(JSON.stringify(sent?.input)).toContain(scenePath);
    expect(JSON.stringify(sent?.input)).not.toContain('cutout');
    expect(design.gateway.calls).toHaveLength(0);
    // La même clé n'envoie ni ne réserve rien de plus.
    const again = await startSceneEdit(ctx, s.deps, visual.id, {
      instruction: 'fond plus sombre',
      model_id: 'fal:edit',
      level: 'standard',
      idempotencyKey: 'edit-1',
    });
    expect(again.created).toBe(false);
    expect(s.db.balance).toBe(balance - 3);
  });

  it('S22 modification de scène : produit et calques du nouveau visuel identiques à la source', async () => {
    const { s, visual, ctx } = await deliveredVisual();
    const created = await startSceneEdit(ctx, s.deps, visual.id, {
      instruction: 'fond plus sombre',
      model_id: 'fal:edit',
      level: 'standard',
      idempotencyKey: 'edit-2',
    });
    await submitAll(s, created);
    const ref = created.attempts[0];
    if (ref === undefined) throw new Error('tentative absente');
    await deliver(s, ref);
    expect(await collectResult(s.service, s.deps, ref)).toMatchObject({ kind: 'delivered' });
    const next = s.db.visuals.find((v) => v.id !== visual.id);
    if (next === undefined) throw new Error('nouveau visuel absent');
    const source = readVisualSpec(visual.spec);
    const edited = readVisualSpec(next.spec);
    expect(edited).toMatchObject({
      version: 1,
      source: 'scene_edit',
      edit_of: visual.id,
      rev: 0,
    });
    if (source.version !== 1 || edited.version !== 1) throw new Error('spec v1 attendu');
    expect(edited.layout_id).toBe(source.layout_id);
    expect(edited.product.placement).toEqual(source.product.placement);
    expect(edited.brand).toEqual(source.brand);
    expect(next.layers).toEqual(visual.layers);
    // Le détourage est recopié (propre au nouveau visuel), octet pour octet.
    const own = readRenderPaths(next.renderPaths).cutout ?? '';
    expect(own).not.toBe(readRenderPaths(visual.renderPaths).cutout);
    expect(
      Buffer.from(s.storage.files.get(own) ?? []).equals(
        Buffer.from(s.storage.files.get(readRenderPaths(visual.renderPaths).cutout ?? '') ?? []),
      ),
    ).toBe(true);
  });

  it('droits et validité : lecteur refusé, autre espace = not_found, v0 refusé, consigne trop courte', async () => {
    const { s, visual } = await deliveredVisual();
    const body = {
      instruction: 'fond plus sombre',
      model_id: 'fal:edit',
      level: 'standard' as const,
      idempotencyKey: 'k',
    };
    expect(await code(startSceneEdit(s.member('viewer'), s.deps, visual.id, body))).toBe(
      'role_insufficient',
    );
    const other = {
      ...s.member(),
      workspace: { id: OTHER_WS, role: 'owner' as const, access: 'active' as const },
    };
    expect(await code(startSceneEdit(other, s.deps, visual.id, body))).toBe('not_found');
    expect(
      await code(startSceneEdit(s.member(), s.deps, visual.id, { ...body, instruction: 'a' })),
    ).toBe('validation_failed');
    s.db.visuals[0]!.spec = { version: 0 };
    expect(await code(startSceneEdit(s.member(), s.deps, visual.id, body))).toBe('conflict');
  });
});
