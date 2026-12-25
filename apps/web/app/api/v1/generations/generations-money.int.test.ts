// Argent et fichiers des générations, contre la pile Supabase locale : bascule (EC-CRED-09), budget du fournisseur au même instant
// (EC-CRED-11), ménage des fichiers après 7 jours (TR-DON-02). Fournisseurs FAUX ; aucun réseau, aucune dépense réelle.
import { randomUUID } from 'node:crypto';
import { purgeExpiredVisuals } from './money-support';
import { offerFallback, providerBudgetState } from '@pubeka/db';
import { describeRoute, na, seedWorkspace, type SeededWorkspace } from '@pubeka/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  attemptsOf,
  balance,
  body,
  create,
  created,
  dropModels,
  fallback,
  FALLBACK_CAPABILITY,
  finish,
  fund,
  jobRow,
  json,
  MODEL_FAL,
  MODEL_HF,
  seedModels,
  svc,
  visualRows,
} from './generations-support';

let s: SeededWorkspace;
let savedRule: {
  capability: string;
  primary_model_id: string;
  fallback_model_id: string | null;
  max_wait_seconds: number;
  active: boolean;
} | null = null;

beforeAll(async () => {
  await seedModels();
  // La règle de la capacité de secours est partagée : on la retient et on la rend telle quelle à la fin.
  const existing = await svc
    .from('routing_rules')
    .select('*')
    .eq('capability', FALLBACK_CAPABILITY)
    .maybeSingle();
  savedRule = existing.data;
  await svc.from('routing_rules').delete().eq('capability', FALLBACK_CAPABILITY);
  const rule = await svc.from('routing_rules').insert({
    capability: FALLBACK_CAPABILITY,
    primary_model_id: MODEL_FAL,
    fallback_model_id: MODEL_HF,
    max_wait_seconds: 60,
    active: true,
  });
  expect(rule.error).toBeNull();
  s = await seedWorkspace();
  await fund(s.workspace.id, 400);
});
afterAll(async () => {
  await svc.from('routing_rules').delete().eq('capability', FALLBACK_CAPABILITY);
  if (savedRule !== null) await svc.from('routing_rules').insert(savedRule);
  await dropModels();
});

const edit = (over: Record<string, unknown> = {}) =>
  body({ capability: FALLBACK_CAPABILITY, ...over });
const problem = async (res: Response) => (await json(res)) as unknown as { code: string };

describeRoute('acceptFallback', {
  success: async () => {
    const before = await balance(s.workspace.id);
    const id = await created(s, edit({ count: 2 }));
    expect(await offerFallback(svc, id)).toBe(true); // la reprise l'a proposée (attente > 60 s)
    const res = await fallback(s, s.owner, id);
    expect(res.status).toBe(202);
    expect(await jobRow(id)).toMatchObject({ model_id: MODEL_HF, fallback_accepted: true });
    // Une libération, une réservation au prix du secours (même grille ici : 4 × 2), aucune double retenue.
    expect(await balance(s.workspace.id)).toBe(before - 8);
    const states = (await attemptsOf(s, id)).map((a) => [a.role, a.state]);
    expect(states.filter(([r]) => r === 'origin').every(([, st]) => st === 'superseded')).toBe(
      true,
    );
    expect(states.filter(([r]) => r === 'fallback')).toHaveLength(2);
    expect(states.filter(([r]) => r === 'fallback').every(([, st]) => st === 'sent')).toBe(true);
  },
  unauthenticated: async () => {
    const id = await created(s, edit());
    expect((await fallback(s, { headers: {} }, id)).status).toBe(401);
  },
  otherWorkspace: async () => {
    const id = await created(s, edit());
    expect((await fallback(s, s.stranger, id)).status).toBe(404);
  },
  forbiddenRole: async () => {
    const id = await created(s, edit());
    expect((await fallback(s, s.viewer, id)).status).toBe(403);
  },
  invalidBody: na('route sans corps ; la clé d’idempotence manquante est testée ci-dessous'),
  extra: {
    'EC-CRED-09 bascule jamais proposée : 409 conflict, rien n’est touché': async () => {
      const before = await balance(s.workspace.id);
      const id = await created(s, edit());
      const res = await fallback(s, s.owner, id);
      expect(res.status).toBe(409);
      expect((await problem(res)).code).toBe('conflict');
      expect((await jobRow(id))?.model_id).toBe(MODEL_FAL);
      expect(await balance(s.workspace.id)).toBe(before - 4);
    },
    'Idempotency-Key absente ou mal formée : 400': async () => {
      const id = await created(s, edit());
      expect((await fallback(s, s.owner, id, null)).status).toBe(400);
      expect((await fallback(s, s.owner, id, 'x')).status).toBe(400);
    },
    'EC-CRED-09 la même clé deux fois : une seule bascule, une seule réservation': async () => {
      const before = await balance(s.workspace.id);
      const id = await created(s, edit());
      await offerFallback(svc, id);
      const key = randomUUID();
      const [a, b] = await Promise.all([
        fallback(s, s.owner, id, key),
        fallback(s, s.owner, id, key),
      ]);
      expect([a.status, b.status].every((x) => x === 202 || x === 409)).toBe(true);
      expect(await balance(s.workspace.id)).toBe(before - 4);
      expect((await attemptsOf(s, id)).filter((x) => x.role === 'fallback')).toHaveLength(1);
    },
    'EC-CRED-09 le résultat d’origine arrive après la bascule : ignoré, coût compté, un seul visuel (celui du secours)':
      async () => {
        const id = await created(s, edit());
        await offerFallback(svc, id);
        expect((await fallback(s, s.owner, id)).status).toBe(202);
        const attempts = await attemptsOf(s, id);
        const origin = attempts.find((a) => a.role === 'origin');
        const backup = attempts.find((a) => a.role === 'fallback');
        expect((await finish(origin?.id ?? '', 'ok', 'fal')).status).toBe(200); // tardif : ignoré
        expect(await visualRows(id)).toHaveLength(0);
        expect((await attemptsOf(s, id)).find((a) => a.id === origin?.id)?.costUsd).toBeCloseTo(
          0.01,
          6,
        );
        expect((await finish(backup?.id ?? '', 'ok', 'higgsfield')).status).toBe(200);
        expect(await visualRows(id)).toHaveLength(1);
        expect(await jobRow(id)).toMatchObject({ status: 'completed' });
      },
    'EC-CRED-09 solde insuffisant pour le secours : 402, rien n’est rendu, l’origine continue':
      async () => {
        const tight = await seedWorkspace();
        await fund(tight.workspace.id, 4);
        const id = await created(tight, edit());
        // Le secours coûte plus cher : on passe sa grille à 9 crédits, le solde (0 + 4 rendus) ne suffit pas.
        await svc.from('model_quality_levels').update({ credits: 9 }).eq('model_id', MODEL_HF);
        try {
          await offerFallback(svc, id);
          const res = await fallback(tight, tight.owner, id);
          expect(res.status).toBe(402);
          expect(await balance(tight.workspace.id)).toBe(0);
          expect((await jobRow(id))?.model_id).toBe(MODEL_FAL);
        } finally {
          await svc.from('model_quality_levels').update({ credits: 4 }).eq('model_id', MODEL_HF);
        }
      },
  },
});

describe('EC-CRED-11 budget du fournisseur au même instant (routes, vraie base)', () => {
  it('deux demandes qui ne tiennent pas ensemble : une seule passe, l’autre ne réserve rien', async () => {
    const a = await seedWorkspace();
    const b = await seedWorkspace();
    await fund(a.workspace.id, 10);
    await fund(b.workspace.id, 10);
    const state = (await providerBudgetState(svc)).find((p) => p.providerCode === 'fal');
    const original = state?.monthlyBudgetUsd ?? 15;
    const committed = (state?.spentUsd ?? 0) + (state?.committedUsd ?? 0);
    // Place pour UNE demande seulement (0,01 $ chacune) : le budget est rendu tel quel à la fin.
    await svc
      .from('media_providers')
      .update({ monthly_budget_usd: committed + 0.015 })
      .eq('code', 'fal');
    try {
      const results = await Promise.all([create(a, a.owner), create(b, b.owner)]);
      expect(results.map((r) => r.status).sort()).toEqual([202, 503]);
      const refused = results.find((r) => r.status === 503);
      if (refused === undefined) throw new Error('aucun refus');
      expect((await problem(refused)).code).toBe('provider_unavailable');
      const losers = [a, b];
      const spent = await Promise.all(losers.map((w) => balance(w.workspace.id)));
      expect(spent.sort((x, y) => x - y)).toEqual([6, 10]);
    } finally {
      await svc.from('media_providers').update({ monthly_budget_usd: original }).eq('code', 'fal');
    }
  });
});

describe('TR-DON-02 ménage des fichiers après 7 jours (vrai stockage)', () => {
  it('un visuel expiré et inutilisé : son fichier est vraiment supprimé ; un visuel utilisé est gardé', async () => {
    const id = await created(s, body({ count: 2 }));
    for (const a of await attemptsOf(s, id)) expect((await finish(a.id)).status).toBe(200);
    const [old, used] = await visualRows(id);
    const path = old?.scene_path ?? '';
    const keep = used?.scene_path ?? '';
    expect((await s.owner.db.storage.from('visuals').download(path)).error).toBeNull();
    const past = new Date(Date.now() - 86_400_000).toISOString();
    await svc.from('visuals').update({ files_expire_at: past }).eq('generation_job_id', id);
    await svc
      .from('visuals')
      .update({ used_in_campaign: true })
      .eq('id', used?.id ?? '');
    const report = await purgeExpiredVisuals();
    expect(report.failed).toBe(0);
    expect(report.purged).toBeGreaterThanOrEqual(1);
    expect((await svc.storage.from('visuals').download(path)).error).not.toBeNull();
    expect((await svc.storage.from('visuals').download(keep)).error).toBeNull();
    const row = await svc
      .from('visuals')
      .select('files_deleted_at')
      .eq('id', old?.id ?? '')
      .single();
    expect(row.data?.files_deleted_at).not.toBeNull();
  });
});
