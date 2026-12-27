import { AppError } from '@pubeka/contracts';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { OTHER_WS } from '../generations/memory-generation.test-helper';
import { createVisualFormat } from './formats';
import { editVisual, visualEditRequestSchema } from './edit-visual';
import { getVisualView } from './visual-library';
import { deliveredVisual, warmRenderer } from './visual-flow.test-helper';

// Le premier rendu du processus paie l'initialisation de Satori et de sharp : on la fait ici, hors du délai des tests.
beforeAll(warmRenderer);

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof AppError ? e.code : 'autre';
  }
};
const parse = (body: unknown) => visualEditRequestSchema.parse(body);
const SET_CONTACT = { layers: [{ role: 'contact', op: 'set_text', value: '+237 6 99 00 11 22' }] };
const KEY = 'edit-key-1';
/** Le faux stockage met le chemin dans l'adresse signée : on ne regarde que le reste de la réponse. */
const withoutUrls = (value: unknown) =>
  JSON.stringify(value).replaceAll(/https:\/\/signed\.test\/[^"]+/g, '');

describe('S23 modifier un visuel : orchestration des trois formes', () => {
  it('TR-MED-03 {layers} : 200 type layers, 0 crédit, 0 appel IA, 0 appel fournisseur, aucun chemin de stockage', async () => {
    const { s, visual, design, ctx, scenePath } = await deliveredVisual();
    const balance = s.db.balance;
    const sent = s.fal.received().length;
    const out = await editVisual(ctx, design.deps, visual.id, parse(SET_CONTACT), KEY);
    expect(out.status).toBe(200);
    if (out.status !== 200 || out.body.type !== 'layers') throw new Error('forme inattendue');
    expect(out.body).toMatchObject({ saved: true, overflow: [], visual: { rev: 1 } });
    expect(out.body.visual.layers).toContainEqual({ role: 'contact', text: '+237 6 99 00 11 22' });
    expect(s.db.balance).toBe(balance);
    expect(s.fal.received()).toHaveLength(sent);
    expect(design.gateway.calls).toHaveLength(0);
    const json = withoutUrls(out.body);
    expect(json).not.toContain(scenePath);
    expect(json).not.toContain('cutout');
    expect(json).not.toContain('renderPaths');
  });

  it('EC-CRED-13 {layers} qui déborde : saved false, overflow en snake_case, rien d’enregistré', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const before = JSON.stringify(s.db.visuals[0]);
    const out = await editVisual(
      ctx,
      design.deps,
      visual.id,
      parse({
        layers: [{ role: 'headline', op: 'set_text', value: 'Supercalifragilistic'.repeat(6) }],
      }),
      KEY,
    );
    if (out.status !== 200 || out.body.type !== 'layers') throw new Error('forme inattendue');
    expect(out.body.saved).toBe(false);
    expect(out.body.overflow[0]).toMatchObject({ role: 'headline', reason: 'too_long' });
    expect(out.body.overflow[0]?.min_font_px).toBeGreaterThan(0);
    expect(out.body.visual.rev).toBe(0);
    expect(JSON.stringify(s.db.visuals[0])).toBe(before);
  });

  it('TR-MED-03 {instruction} calque : appliqué, 0 crédit, un seul appel IA (texte)', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const balance = s.db.balance;
    const out = await editVisual(
      ctx,
      design.deps,
      visual.id,
      parse({ instruction: 'change le numéro en +237 6 99 00 11 22' }),
      KEY,
    );
    expect(out).toMatchObject({ status: 200, body: { type: 'layers', saved: true } });
    expect(design.gateway.calls).toHaveLength(1);
    expect(s.db.balance).toBe(balance);
  });

  it('S23 {instruction} scène sans confirmation : type scene, AUCUN crédit réservé, aucune génération, aucun envoi', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const balance = s.db.balance;
    const jobs = s.db.jobs.size;
    const sent = s.fal.received().length;
    const out = await editVisual(
      ctx,
      design.deps,
      visual.id,
      parse({ instruction: 'fond plus sombre' }),
      KEY,
    );
    expect(out).toMatchObject({ status: 200, body: { type: 'scene' } });
    expect(s.db.balance).toBe(balance);
    expect(s.db.jobs.size).toBe(jobs);
    expect(s.fal.received()).toHaveLength(sent);
  });

  it('S23 {instruction} vague : une question, rien de modifié', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const balance = s.db.balance;
    const out = await editVisual(
      ctx,
      design.deps,
      visual.id,
      parse({ instruction: 'améliore-le' }),
      KEY,
    );
    expect(out.status).toBe(200);
    if (out.status === 200) expect(out.body.type).toBe('question');
    expect(s.db.balance).toBe(balance);
  });

  it('S23 {instruction, scene} : 202, crédits réservés une seule fois, SANS reclasser (0 appel IA), même clé = même génération', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const balance = s.db.balance;
    const body = parse({
      instruction: 'fond plus sombre',
      scene: { model_id: 'fal:edit', level: 'standard' },
    });
    const first = await editVisual(ctx, design.deps, visual.id, body, KEY);
    const again = await editVisual(ctx, design.deps, visual.id, body, KEY);
    expect(first.status).toBe(202);
    expect(again.status).toBe(202);
    if (first.status !== 202 || again.status !== 202) throw new Error('202 attendu');
    expect(again.created.generationId).toBe(first.created.generationId);
    expect(s.db.balance).toBe(balance - 3);
    expect(design.gateway.calls).toHaveLength(0);
  });

  it('S23 les trois formes : autre espace = not_found, lecteur = role_insufficient, avant tout appel IA ou crédit', async () => {
    const { s, visual, design } = await deliveredVisual();
    const other = { ...s.member(), workspace: { ...s.member().workspace, id: OTHER_WS } };
    const bodies = [
      SET_CONTACT,
      { instruction: 'fond plus sombre' },
      { instruction: 'fond plus sombre', scene: { model_id: 'fal:edit', level: 'standard' } },
    ].map(parse);
    for (const body of bodies) {
      expect(await code(editVisual(other, design.deps, visual.id, body, KEY))).toBe('not_found');
      expect(await code(editVisual(s.member('viewer'), design.deps, visual.id, body, KEY))).toBe(
        'role_insufficient',
      );
    }
    expect(design.gateway.calls).toHaveLength(0);
    expect(s.db.jobs.size).toBe(1);
  });

  it('S23 corps invalide : deux formes mélangées, calque inconnu, instruction trop courte', () => {
    const bad = [
      { layers: SET_CONTACT.layers, instruction: 'fond plus sombre' },
      { layers: [{ role: 'contact', op: 'delete' }] },
      { layers: [] },
      { instruction: 'a' },
      { instruction: 'fond', scene: { model_id: 'x', level: 'ultra' } },
      {},
    ];
    for (const body of bad) expect(visualEditRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe('S23 détail d’un visuel', () => {
  it('download_urls présentes, aucun chemin de stockage, autre espace = not_found', async () => {
    const { s, visual, design, ctx, scenePath } = await deliveredVisual();
    const view = await getVisualView(ctx, design.deps, visual.id);
    expect(Object.keys(view.download_urls ?? {})).toContain('4:5');
    expect(withoutUrls(view)).not.toContain(scenePath);
    const other = { ...s.member(), workspace: { ...s.member().workspace, id: OTHER_WS } };
    expect(await code(getVisualView(other, design.deps, visual.id))).toBe('not_found');
  });

  it('TR-VIS-CAMP visuel utilisé à échéance passée : modifiable (le ménage ne le prend jamais) ; réservé : gone', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const row = s.db.visuals[0];
    if (row === undefined) throw new Error('visuel absent');
    row.usedInCampaign = true;
    row.filesExpireAt = '2020-01-01T00:00:00.000Z';
    const out = await editVisual(ctx, design.deps, visual.id, parse(SET_CONTACT), KEY);
    expect(out.status).toBe(200);
    expect(await getVisualView(ctx, design.deps, visual.id)).toMatchObject({
      status: 'ready',
      files_expire_at: null,
    });
    row.leaseUntil = '2026-12-26T00:00:00.000Z';
    const again = editVisual(ctx, design.deps, visual.id, parse(SET_CONTACT), 'k2');
    expect(await code(again)).toBe('gone');
  });

  it('TR-VIS-CAMP visuel d’une publicité PUBLIÉE : modifier les textes répond 409 visual_published, rien n’est écrit ; un autre format reste permis', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    s.db.publishedVisualIds.add(visual.id);
    const before = JSON.stringify(s.db.visuals[0]);
    const refused = await code(editVisual(ctx, design.deps, visual.id, parse(SET_CONTACT), KEY));
    expect(refused).toBe('conflict');
    expect(JSON.stringify(s.db.visuals[0])).toBe(before);
    const error = await editVisual(ctx, design.deps, visual.id, parse(SET_CONTACT), KEY).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ opts: { meta: { reason: 'visual_published' } } });
    expect(await createVisualFormat(ctx, design.deps, visual.id, '9:16')).toBeDefined();
  });

  it('TR-VIS-CAMP la publication arrive PENDANT le rendu : contrôle au moment de l’écriture, rien n’est écrit, les nouveaux fichiers sont retirés', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const put = design.deps.storage.putVisual.bind(design.deps.storage);
    vi.spyOn(design.deps.storage, 'putVisual').mockImplementation(async (...args) => {
      s.db.publishedVisualIds.add(visual.id);
      await put(...args);
    });
    const before = JSON.stringify(s.db.visuals[0]);
    const error = await editVisual(ctx, design.deps, visual.id, parse(SET_CONTACT), KEY).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      code: 'conflict',
      opts: { meta: { reason: 'visual_published' } },
    });
    expect(JSON.stringify(s.db.visuals[0])).toBe(before);
  });

  it('S23 un autre format sur un visuel publié passe par la base : même refus quand elle réécrit un rendu existant', async () => {
    const { s, visual } = await deliveredVisual();
    s.db.publishedVisualIds.add(visual.id);
    const row = s.db.visuals[0];
    if (row === undefined) throw new Error('visuel absent');
    const paths = { ...row.renderPaths };
    row.layers = [];
    const rev = 0;
    const spec = { version: 1, rev };
    expect(
      await s.db.updateVisualRender(visual.id, row.ws, rev, {
        spec,
        layers: [],
        renderPaths: { ...paths, '1:1': 'x' },
      }),
    ).toBe(true);
    await expect(
      s.db.updateVisualRender(visual.id, row.ws, rev, {
        spec,
        layers: [{ role: 'headline', text: 'autre' }],
        renderPaths: paths,
      }),
    ).rejects.toMatchObject({ code: 'conflict', opts: { meta: { reason: 'visual_published' } } });
  });

  it('S23 fichiers réservés par le ménage : gone (410)', async () => {
    const { s, visual, design, ctx } = await deliveredVisual();
    const row = s.db.visuals[0];
    if (row === undefined) throw new Error('visuel absent');
    row.leaseUntil = '2026-12-26T00:00:00.000Z';
    expect(await code(getVisualView(ctx, design.deps, visual.id))).toBe('gone');
  });
});
