// Tests de la migration 0027 (S22) : design écrit une fois, coût du détourage, livraison avec calques, mise à jour gardée — PGlite.
// PGlite n'a qu'UNE connexion : ces tests prouvent les droits, les gardes et l'ordre des écritures. La garde de version est
// UNE seule instruction SQL (update ... where rev = attendu) : sous deux connexions, la seconde réévalue la condition et obtient 0 ligne.
// Usage : node supabase/tests/design.test.mjs <dossier contenant node_modules/@electric-sql/pglite>
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(resolve(process.argv[2] ?? here), 'package.json'));
const { PGlite } = require('@electric-sql/pglite');
const migDir = join(here, '..', 'migrations');
const migrations = readdirSync(migDir).filter((f) => f.endsWith('.sql') && !f.includes('storage')).sort();

const db = new PGlite();
await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema auth; grant usage on schema auth to anon, authenticated, service_role;
  create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  grant execute on function auth.uid(), auth.jwt() to anon, authenticated, service_role;
  grant usage on schema public to anon, authenticated, service_role;
  create publication supabase_realtime;
`);
for (const f of migrations) await db.exec(readFileSync(join(migDir, f), 'utf8'));

let pass = 0, fail = 0;
const results = [];
async function check(name, fn) {
  try { const ok = await fn(); ok ? pass++ : fail++; results.push(`${ok ? '✓' : '✗'} ${name}`); }
  catch (e) { fail++; results.push(`✗ ${name} — exception inattendue : ${e.message}`); }
}
const q = async (sql, p = []) => (await db.query(sql, p)).rows;
const one = async (sql, p = []) => (await q(sql, p))[0];
const svc = (sql, p = []) =>
  db.transaction(async (tx) => { await tx.exec('set local role service_role'); return (await tx.query(sql, p)).rows; });
async function as(role, sub, fn) {
  return db.transaction(async (tx) => {
    await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [sub]);
    await tx.exec(`set local role ${role}`);
    return fn(tx);
  });
}
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6;
const denied = (e) => /permission denied/i.test(e.message);

// --- Données de base ---------------------------------------------------------------------------------------------------
let userN = 0;
async function space() {
  const owner = randomUUID(), editor = randomUUID(), viewer = randomUUID();
  userN += 3;
  await db.query(`insert into auth.users (id,email) values ($1,$4),($2,$5),($3,$6)`,
    [owner, editor, viewer, `o${userN}@test.cm`, `e${userN}@test.cm`, `v${userN}@test.cm`]);
  const ws = (await one(`select id from public.workspaces where owner_id=$1`, [owner])).id;
  await db.query(`insert into public.workspace_members (workspace_id,profile_id,role,invited_by) values ($1,$2,'editor',$4),($1,$3,'viewer',$4)`,
    [ws, editor, viewer, owner]);
  return { ws, owner, editor, viewer };
}
await db.exec(`
  insert into public.media_models (id, provider_code, endpoint, capabilities, display_name) values
    ('fal:img-a','fal','fal-ai/a','{c1_text_to_image}','A');
  update public.media_models set status = 'active';
  insert into public.model_quality_levels (model_id, level, provider_params, unit, cost_usd, min_margin, min_credits, credits) values
    ('fal:img-a','standard','{}','image',0.01,0.3,1,1);
  update public.media_providers set monthly_budget_usd = 1000;
`);
const fund = (sp, n) =>
  db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount) values ($1,'purchased','purchase',$2)`, [sp.ws, n]);
const balance = async (sp) => Number((await one(`select coalesce(sum(amount),0)::int b from public.credit_ledger where workspace_id=$1`, [sp.ws])).b);
const ledgerCount = async () => Number((await one(`select count(*)::int n from public.credit_ledger`)).n);
const attemptCount = async () => Number((await one(`select count(*)::int n from private.provider_requests`)).n);
async function create(sp) {
  const rows = await svc(
    `select * from public.create_generation($1,$2,$3,'c1_text_to_image','fal:img-a','standard',1,1,$4::jsonb,$5::jsonb,null,null)`,
    [sp.ws, sp.owner, randomUUID(), JSON.stringify([{ slot: 0, expected_count: 1 }]), JSON.stringify({ answers: [] })]);
  return rows[0];
}
const job = (id) => one(`select * from public.generation_jobs where id=$1`, [id]);
const attempts = (id) => q(`select * from private.provider_requests where generation_job_id=$1 order by slot`, [id]);
const visualsOf = (id) => q(`select * from public.visuals where generation_job_id=$1 order by slot`, [id]);
const usage = () => one(`select coalesce(sum(spent_usd),0) s, coalesce(sum(requests),0)::int r, coalesce(sum(failures),0)::int f from public.provider_usage where provider_code='fal'`);
const claimAndSend = async (id) => {
  for (const a of await attempts(id)) {
    await svc(`select public.claim_attempt($1)`, [a.id]);
    await svc(`select public.mark_attempt_sent($1,$2)`, [a.id, `req-${randomUUID()}`]);
  }
};
const finish = (attemptId, outcome, cost, visuals = []) =>
  svc(`select * from public.finish_attempt($1,$2,$3,$4::jsonb)`, [attemptId, outcome, cost, JSON.stringify(visuals)]).then((r) => r[0]);
const vis = (sp, jobId, slot, extra = {}) => ({
  slot, kind: 'image', spec: { version: 1, rev: 0 }, scene_path: `${sp.ws}/${jobId}/${slot}.png`,
  files_expire_at: new Date(Date.now() + 7 * 86400000).toISOString(), ...extra,
});
/** Une génération livrée. */
async function delivered(sp, extra = {}) {
  await fund(sp, 5);
  const g = await create(sp);
  await claimAndSend(g.job_id);
  const [a] = await attempts(g.job_id);
  await finish(a.id, 'delivered', 0.01, [vis(sp, g.job_id, 0, extra)]);
  return { g, visual: (await visualsOf(g.job_id))[0], attempt: a };
}
const store = (jobId, ws, design) => svc(`select public.store_job_design($1,$2,$3::jsonb) d`, [jobId, ws, JSON.stringify(design)]).then((r) => r[0].d);
const update = (v, ws, rev, spec, layers, paths) =>
  svc(`select public.update_visual_render($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb) n`,
    [v, ws, rev, JSON.stringify(spec), JSON.stringify(layers), JSON.stringify(paths)]).then((r) => Number(r[0].n));
const DESIGN = { version: 1, prompt_version: 2, visuals: [{ concept: 'a' }], cutout_path: null, flags: [] };
const invalid = (e) => /invalide/i.test(e.message);
const missing = (e) => /introuvable/i.test(e.message);

// --- 1. Droits ------------------------------------------------------------------------------------------------------------
const NEW_FNS = ['store_job_design', 'record_provider_usage', 'update_visual_render'];
await check('S22 refus : les nouvelles fonctions (public et private) ne sont exécutables ni par anon ni par authenticated, mais par service_role', async () => {
  const rows = await q(`select n.nspname s, p.proname f, has_function_privilege('anon', p.oid, 'execute') a,
      has_function_privilege('authenticated', p.oid, 'execute') u, has_function_privilege('service_role', p.oid, 'execute') sr
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public','private') and p.proname = any($1)`, [[...NEW_FNS, 'workspace_path_ok']]);
  const pub = rows.filter((r) => r.s === 'public').length === NEW_FNS.length;
  const priv = rows.filter((r) => r.s === 'private').length === NEW_FNS.length + 1;
  return pub && priv && rows.every((r) => !r.a && !r.u && r.sr);
});
await check('S22 refus : un membre connecté (propriétaire) ne peut appeler aucun enrobage public (permission denied)', async () => {
  const sp = await space();
  const calls = [
    [`select public.store_job_design($1,$2,'{}'::jsonb)`, [randomUUID(), sp.ws]],
    [`select public.record_provider_usage('fal',1,false)`, []],
    [`select public.update_visual_render($1,$2,0,'{}'::jsonb,'[]'::jsonb,'{}'::jsonb)`, [randomUUID(), sp.ws]],
  ];
  for (const [sql, p] of calls) {
    const ok = await as('authenticated', sp.owner, (tx) => tx.query(sql, p)).then(() => false, denied);
    if (!ok) return false;
  }
  return true;
});
await check('S22 refus : un membre ne peut ni écrire design (génération) ni layers / render_paths (visuel) (permission denied)', async () => {
  const sp = await space();
  const { g, visual } = await delivered(sp);
  const w1 = await as('authenticated', sp.editor, (tx) => tx.query(`update public.generation_jobs set design='{}' where id=$1`, [g.job_id])).then(() => false, denied);
  const w2 = await as('authenticated', sp.editor, (tx) => tx.query(`update public.visuals set layers='[]' where id=$1`, [visual.id])).then(() => false, denied);
  const w3 = await as('authenticated', sp.owner, (tx) => tx.query(`update public.visuals set render_paths='{"4:5":"x"}' where id=$1`, [visual.id])).then(() => false, denied);
  return w1 && w2 && w3;
});
await check('S22 accès permis : un membre lit design de son espace comme request ; un autre espace ne le voit pas (accès refusé)', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 5);
  const g = await create(sp);
  await store(g.job_id, sp.ws, DESIGN);
  const mine = await as('authenticated', sp.viewer, (tx) => tx.query(`select design, request from public.generation_jobs where id=$1`, [g.job_id]));
  const theirs = await as('authenticated', other.owner, (tx) => tx.query(`select design from public.generation_jobs where id=$1`, [g.job_id]));
  return mine.rows.length === 1 && mine.rows[0].design.version === 1 && theirs.rows.length === 0;
});

// --- 2. design : écriture unique -------------------------------------------------------------------------------------------
await check('S22 design écrit une seule fois : la deuxième écriture rend le premier', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp);
  const before = (await job(g.job_id)).design;
  const first = await store(g.job_id, sp.ws, DESIGN);
  const second = await store(g.job_id, sp.ws, { ...DESIGN, prompt_version: 99, flags: ['AUTRE'] });
  const stored = (await job(g.job_id)).design;
  return before === null && first.prompt_version === 2 && second.prompt_version === 2 && second.flags.length === 0
    && stored.prompt_version === 2 && stored.flags.length === 0;
});
await check('S22 design : un job d’un autre espace est refusé (introuvable), rien n’est écrit', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 5);
  const g = await create(sp);
  const refusedOther = await store(g.job_id, other.ws, DESIGN).then(() => false, missing);
  return refusedOther && (await job(g.job_id)).design === null;
});
await check('S22 design : un job déjà terminé est refusé (conflit 23505) et reste sans design ; un design déjà écrit reste rendu', async () => {
  const sp = await space();
  await fund(sp, 10);
  const done = await create(sp);
  await svc(`select * from public.cancel_generation($1,$2)`, [done.job_id, sp.ws]);
  const refusedDone = await store(done.job_id, sp.ws, DESIGN).then(() => false, (e) => e.code === '23505');
  const noWrite = (await job(done.job_id)).design === null;
  const g = await create(sp);
  await store(g.job_id, sp.ws, DESIGN);
  await svc(`select * from public.cancel_generation($1,$2)`, [g.job_id, sp.ws]);
  const replay = await store(g.job_id, sp.ws, { ...DESIGN, prompt_version: 7 });
  return refusedDone && noWrite && replay.prompt_version === 2;
});
await check('S22 design : même un appel direct à la table ne remplace pas un design déjà écrit (filet 23505)', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp);
  await store(g.job_id, sp.ws, DESIGN);
  const blocked = await db.query(`update public.generation_jobs set design='{"version":1,"x":1}' where id=$1`, [g.job_id]).then(() => false, (e) => e.code === '23505');
  const same = await db.query(`update public.generation_jobs set design=design where id=$1`, [g.job_id]).then(() => true, () => false);
  return blocked && same && (await job(g.job_id)).design.prompt_version === 2;
});
await check('S22 design : 6 visuels de taille maximale acceptés, au-delà de 40 000 octets refusé', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp);
  const visual = { concept: 'é'.repeat(300), scene_prompt: 'é'.repeat(1200), negative_prompt: 'é'.repeat(600),
    layers: Array.from({ length: 5 }, (_, i) => ({ role: 'r' + i, text: 'é'.repeat(120) })) };
  const max = { version: 1, prompt_version: 2, visuals: Array.from({ length: 6 }, () => visual), cutout_path: null, flags: [] };
  const size = Buffer.byteLength(JSON.stringify(max));
  const accepted = await store(g.job_id, sp.ws, max).then((d) => d.visuals.length === 6, () => false);
  const h = await create(sp);
  const tooBig = await store(h.job_id, sp.ws, { version: 1, pad: 'x'.repeat(40001) }).then(() => false, invalid);
  const column = await db.query(`update public.generation_jobs set design=$2::jsonb where id=$1`, [h.job_id, JSON.stringify({ pad: 'x'.repeat(40001) })]).then(() => false, (e) => e.code === '23514');
  return size > 20000 && size < 40000 && accepted && tooBig && column && (await job(h.job_id)).design === null;
});
await check('S22 design : un job inconnu, une valeur nulle, un tableau ou plus de 40 000 octets sont refusés', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp);
  const unknown = await store(randomUUID(), sp.ws, DESIGN).then(() => false, missing);
  const nul = await svc(`select public.store_job_design($1,$2,null)`, [g.job_id, sp.ws]).then(() => false, invalid);
  const arr = await svc(`select public.store_job_design($1,$2,'[]'::jsonb)`, [g.job_id, sp.ws]).then(() => false, invalid);
  const big = await store(g.job_id, sp.ws, { version: 1, pad: 'x'.repeat(40001) }).then(() => false, invalid);
  return unknown && nul && arr && big && (await job(g.job_id)).design === null;
});

// --- 3. coût du détourage ---------------------------------------------------------------------------------------------------
await check('S22 coût du détourage compté sans crédit ni ligne de registre', async () => {
  const sp = await space();
  await fund(sp, 5);
  const u0 = await usage(), l0 = await ledgerCount(), b0 = await balance(sp), a0 = await attemptCount();
  await svc(`select public.record_provider_usage('fal', 0.0375, false)`);
  await svc(`select public.record_provider_usage('fal', 0.0125, true)`);
  const u1 = await usage();
  return near(u1.s - u0.s, 0.05) && u1.r - u0.r === 2 && u1.f - u0.f === 1
    && (await ledgerCount()) === l0 && (await balance(sp)) === b0 && (await attemptCount()) === a0;
});
await check('S22 coût du détourage : coût négatif, nul (null), fournisseur inconnu refusés ; rien n’est compté', async () => {
  const u0 = await usage();
  const neg = await svc(`select public.record_provider_usage('fal', -0.01, false)`).then(() => false, invalid);
  const nul = await svc(`select public.record_provider_usage('fal', null, false)`).then(() => false, invalid);
  const nulFailed = await svc(`select public.record_provider_usage('fal', 0.01, null)`).then(() => false, invalid);
  const unknown = await svc(`select public.record_provider_usage('inconnu', 0.01, false)`).then(() => false, (e) => /inconnu/i.test(e.message));
  const u1 = await usage();
  return neg && nul && nulFailed && unknown && near(u0.s, u1.s) && u0.r === u1.r;
});
await check('S22 coût du détourage : un coût nul est accepté et un budget atteint refuse ensuite une génération', async () => {
  const sp = await space();
  await fund(sp, 5);
  const zero = await svc(`select public.record_provider_usage('fal', 0, false)`).then(() => true, () => false);
  await db.exec(`update public.media_providers set monthly_budget_usd = 0.5 where code='fal'`);
  await svc(`select public.record_provider_usage('fal', 100, true)`);
  const g = await create(sp);
  await db.exec(`update public.media_providers set monthly_budget_usd = 1000 where code='fal'`);
  return zero && g.outcome === 'budget' && g.job_id === null;
});

// --- 4. finish_attempt : calques et rendus dans le même insert ----------------------------------------------------------------
const LAYERS = [{ role: 'headline', text: 'Promo' }, { role: 'price', text: '5 000 FCFA' }];
await check('S22 finish_attempt enregistre layers et render_paths dans le même insert', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp);
  await claimAndSend(g.job_id);
  const [a] = await attempts(g.job_id);
  const r = await finish(a.id, 'delivered', 0.01, [vis(sp, g.job_id, 0, { layers: LAYERS, render_paths: { '4:5': `${sp.ws}/${g.job_id}/0.4x5.png` } })]);
  const [v] = await visualsOf(g.job_id);
  return r.outcome === 'done' && v.layers.length === 2 && v.layers[1].text === '5 000 FCFA'
    && v.render_paths['4:5'] === `${sp.ws}/${g.job_id}/0.4x5.png` && v.scene_path === `${sp.ws}/${g.job_id}/0.png`;
});
await check('S22 finish_attempt sans layers ni render_paths : comportement d’avant (tableau et objet vides)', async () => {
  const sp = await space();
  const { visual, g } = await delivered(sp);
  const j = await job(g.job_id);
  return JSON.stringify(visual.layers) === '[]' && JSON.stringify(visual.render_paths) === '{}' && j.status === 'running';
});
await check('S22 finish_attempt rejoué : un seul visuel, calques intacts (noop)', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp);
  await claimAndSend(g.job_id);
  const [a] = await attempts(g.job_id);
  const v = vis(sp, g.job_id, 0, { layers: LAYERS, render_paths: { '4:5': `${sp.ws}/${g.job_id}/0.4x5.png` } });
  const r1 = await finish(a.id, 'delivered', 0.01, [v]);
  const r2 = await finish(a.id, 'delivered', 0.01, [{ ...v, layers: [] }]);
  const vs = await visualsOf(g.job_id);
  return r1.outcome === 'done' && r2.outcome === 'noop' && vs.length === 1 && vs[0].layers.length === 2;
});
await check('S22 refus : finish_attempt rejette un chemin de rendu hors de l’espace, remonté, avec antislash, vide ou non texte ; rien n’est écrit', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 5);
  const g = await create(sp);
  await claimAndSend(g.job_id);
  const [a] = await attempts(g.job_id);
  const ws = sp.ws;
  const bad = [
    { '4:5': `${other.ws}/${g.job_id}/0.png` },
    { '4:5': `${ws}/../${other.ws}/x.png` },
    { '4:5': `${ws}/a\\b.png` },
    { '4:5': `${ws}//x.png` },
    { '4:5': `${ws}/./x.png` },
    { '4:5': '' },
    { '4:5': 42 },
    { '4:5': null },
    { '4:5': `${ws}/ok.png`, '9:16': `${other.ws}/no.png` },
  ];
  for (const render_paths of bad) {
    const ok = await finish(a.id, 'delivered', 0.01, [vis(sp, g.job_id, 0, { render_paths })]).then(() => false, invalid);
    if (!ok) return false;
  }
  const shapes = [{ render_paths: ['x'] }, { render_paths: null }, { layers: { a: 1 } }, { layers: null }, { layers: 'x' }, { render_paths: 'x' },
    { layers: [{ t: 'x'.repeat(20001) }] }];
  for (const extra of shapes) {
    const ok = await finish(a.id, 'delivered', 0.01, [vis(sp, g.job_id, 0, extra)]).then(() => false, invalid);
    if (!ok) return false;
  }
  return (await visualsOf(g.job_id)).length === 0 && (await attempts(g.job_id))[0].state === 'sent';
});
await check('S22 refus : finish_attempt garde la règle du chemin de la scène (autre espace, remontée, absent)', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 5);
  const g = await create(sp);
  await claimAndSend(g.job_id);
  const [a] = await attempts(g.job_id);
  const r1 = await finish(a.id, 'delivered', 0.01, [vis(sp, g.job_id, 0, { scene_path: `${other.ws}/x.png` })]).then(() => false, invalid);
  const r2 = await finish(a.id, 'delivered', 0.01, [vis(sp, g.job_id, 0, { scene_path: `${sp.ws}/../x.png` })]).then(() => false, invalid);
  const r3 = await finish(a.id, 'delivered', 0.01, [vis(sp, g.job_id, 0, { scene_path: null })]).then(() => false, invalid);
  return r1 && r2 && r3 && (await visualsOf(g.job_id)).length === 0;
});
await check('S22 finish_attempt : un échec avec visuel reste refusé ; le coût d’un échec est compté une seule fois', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp);
  await claimAndSend(g.job_id);
  const [a] = await attempts(g.job_id);
  const u0 = await usage();
  const refusedFailed = await finish(a.id, 'failed', 0.02, [vis(sp, g.job_id, 0)]).then(() => false, (e) => /aucun visuel/i.test(e.message));
  const ok = await finish(a.id, 'failed', 0.02);
  const again = await finish(a.id, 'failed', 0.02);
  const u1 = await usage();
  return refusedFailed && ok.outcome === 'done' && again.outcome === 'noop' && near(u1.s - u0.s, 0.02) && u1.r - u0.r === 1 && u1.f - u0.f === 1;
});

// --- 5. Ménage : les rendus sont rendus au code ----------------------------------------------------------------------------
await check('S22 ménage : claim_expired_visuals rend les fichiers de render_paths (TR-DON-02), puis ils sont confirmés supprimés', async () => {
  const sp = await space();
  const paths = { '4:5': `${sp.ws}/p/4x5.png`, '9:16': `${sp.ws}/p/9x16.png` };
  const { visual } = await delivered(sp, { render_paths: paths, files_expire_at: new Date(Date.now() - 1000).toISOString() });
  const rows = await svc(`select * from public.claim_expired_visuals(now())`);
  const mine = rows.find((r) => r.visual_id === visual.id);
  const confirmed = await svc(`select public.confirm_visuals_deleted($1::uuid[]) n`, [[visual.id]]);
  return Boolean(mine) && mine.render_paths['4:5'] === paths['4:5'] && mine.render_paths['9:16'] === paths['9:16']
    && Number(confirmed[0].n) === 1;
});

// --- 6. update_visual_render : mise à jour atomique gardée ---------------------------------------------------------------------
await check('S22 update_visual_render : met à jour spec, calques et rendus, la version monte de 1, une seule ligne', async () => {
  const sp = await space();
  const { visual } = await delivered(sp);
  const paths = { '4:5': `${sp.ws}/r/0.4x5.png` };
  const n = await update(visual.id, sp.ws, 0, { version: 1, rev: 0, concept: 'c' }, LAYERS, paths);
  const v = await one(`select * from public.visuals where id=$1`, [visual.id]);
  return n === 1 && v.spec.rev === 1 && v.spec.concept === 'c' && v.layers.length === 2 && v.render_paths['4:5'] === paths['4:5']
    && v.scene_path === visual.scene_path;
});
await check('S22 spec périmé : la mise à jour avec une ancienne version rend 0 ligne et ne change rien', async () => {
  const sp = await space();
  const { visual } = await delivered(sp);
  const first = await update(visual.id, sp.ws, 0, { version: 1, concept: 'A' }, LAYERS, {});
  const stale = await update(visual.id, sp.ws, 0, { version: 1, concept: 'B' }, [], {});
  const v = await one(`select * from public.visuals where id=$1`, [visual.id]);
  const next = await update(visual.id, sp.ws, 1, { version: 1, concept: 'C' }, [], {});
  const v2 = await one(`select * from public.visuals where id=$1`, [visual.id]);
  return first === 1 && stale === 0 && v.spec.concept === 'A' && v.spec.rev === 1 && v.layers.length === 2
    && next === 1 && v2.spec.concept === 'C' && v2.spec.rev === 2;
});
await check('S22 refus : update_visual_render sur un visuel d’un autre espace rend 0 ligne et ne change rien', async () => {
  const sp = await space(), other = await space();
  const { visual } = await delivered(sp);
  const n = await update(visual.id, other.ws, 0, { version: 1, concept: 'pirate' }, LAYERS, {});
  const v = await one(`select * from public.visuals where id=$1`, [visual.id]);
  return n === 0 && v.spec.concept === undefined && v.layers.length === 0 && v.spec.rev === 0;
});
await check('S22 refus : update_visual_render sur un visuel inconnu, aux fichiers supprimés ou en cours de ménage rend 0 ligne', async () => {
  const sp = await space();
  const unknown = await update(randomUUID(), sp.ws, 0, { version: 1 }, [], {});
  const a = await delivered(sp);
  await db.query(`update public.visuals set files_deleted_at = now() where id=$1`, [a.visual.id]);
  const deleted = await update(a.visual.id, sp.ws, 0, { version: 1 }, LAYERS, {});
  const b = await delivered(sp);
  await db.query(`update public.visuals set files_purge_claimed_at = now() where id=$1`, [b.visual.id]);
  const claimed = await update(b.visual.id, sp.ws, 0, { version: 1 }, LAYERS, {});
  const vb = await one(`select * from public.visuals where id=$1`, [b.visual.id]);
  return unknown === 0 && deleted === 0 && claimed === 0 && vb.layers.length === 0 && vb.spec.rev === 0;
});
await check('S22 refus : update_visual_render sur un visuel v0 de S21 (sans version de spec) rend 0 ligne', async () => {
  const sp = await space();
  const { visual } = await delivered(sp, { spec: { version: 0, source: 'generation' } });
  const n = await update(visual.id, sp.ws, 0, { version: 1 }, LAYERS, {});
  return n === 0 && (await one(`select layers from public.visuals where id=$1`, [visual.id])).layers.length === 0;
});
await check('S22 refus : update_visual_render rejette un chemin de rendu hors de l’espace et les formes invalides (22023), rien n’est écrit', async () => {
  const sp = await space(), other = await space();
  const { visual } = await delivered(sp);
  const calls = [
    [{ version: 1 }, [], { '4:5': `${other.ws}/x.png` }],
    [{ version: 1 }, [], { '4:5': `${sp.ws}/../x.png` }],
    [{ version: 1 }, [], { '4:5': 7 }],
    [{ version: 1 }, [], ['x']],
    [{ version: 1 }, { a: 1 }, {}],
    [{ version: 1 }, [{ t: 'x'.repeat(20001) }], {}],
    [[1], [], {}],
  ];
  for (const [spec, layers, paths] of calls) {
    const ok = await update(visual.id, sp.ws, 0, spec, layers, paths).then(() => false, invalid);
    if (!ok) return false;
  }
  const nullRev = await svc(`select public.update_visual_render($1,$2,null,'{}'::jsonb,'[]'::jsonb,'{}'::jsonb)`, [visual.id, sp.ws]).then(() => false, invalid);
  const v = await one(`select * from public.visuals where id=$1`, [visual.id]);
  return nullRev && v.spec.rev === 0 && v.layers.length === 0;
});
await check('S22 update_visual_render : deux écritures de la même version se suivent, la seconde rend 0 ligne', async () => {
  const sp = await space();
  const { visual } = await delivered(sp);
  const out = [];
  for (const concept of ['premier', 'second']) out.push(await update(visual.id, sp.ws, 0, { version: 1, concept }, [], {}));
  const v = await one(`select spec from public.visuals where id=$1`, [visual.id]);
  return out[0] === 1 && out[1] === 0 && v.spec.concept === 'premier' && v.spec.rev === 1;
});


// --- Migration 0028 : une seule réservation de détourage payante par (espace, photo) -------------------------------------------
// PGlite n'a qu'UNE connexion : la course entre deux connexions n'est pas rejouable ici. Elle repose sur la clé primaire
// (espace, photo) et `insert ... on conflict do nothing` : une seule des deux instructions insère, l'autre lit la ligne du gagnant.
const SHA = 'a'.repeat(64);
const SHA2 = 'b'.repeat(64);
const T0 = '2026-10-10T09:00:00Z';
const at = (minutes) => new Date(new Date(T0).getTime() + minutes * 60000).toISOString();
const claim = (ws, sha, jobId, now = T0) => svc(`select public.claim_cutout($1,$2,$3,$4) c`, [ws, sha, jobId, now]).then((r) => r[0].c);
const newJob = async (sp) => { await fund(sp, 5); return (await create(sp)).job_id; };
const claimRow = (ws, sha) => one(`select * from private.cutout_claims where workspace_id=$1 and photo_sha=$2`, [ws, sha]);

await check('S22 0028 droits : anon, authenticated et un membre ne voient ni la table ni les fonctions de réservation', async () => {
  const sp = await space();
  const j = await newJob(sp);
  const calls = [
    [`select public.claim_cutout($1,$2,$3,now())`, [sp.ws, SHA, j]],
    [`select public.mark_cutout_sent($1,$2,$3,'fal','r','e',now())`, [sp.ws, SHA, j]],
    [`select public.mark_cutout_uncertain($1,$2,$3,now())`, [sp.ws, SHA, j]],
    [`select public.release_cutout($1,$2,$3)`, [sp.ws, SHA, j]],
    [`select public.fail_cutout($1,$2,now())`, [sp.ws, SHA]],
    [`select public.complete_cutout($1,$2)`, [sp.ws, SHA]],
    [`select private.claim_cutout($1,$2,$3,now())`, [sp.ws, SHA, j]],
    [`select * from private.cutout_claims`, []],
  ];
  for (const role of ['anon', 'authenticated']) {
    for (const [sql, p] of calls) {
      const out = await as(role, sp.owner, (tx) => tx.query(sql, p)).then(() => false, denied);
      if (!out) return false;
    }
  }
  const rls = await one(`select relrowsecurity r from pg_class where oid = 'private.cutout_claims'::regclass`);
  const fn = await svc(`select public.complete_cutout($1,$2) ok`, [sp.ws, SHA]);
  return rls.r === true && fn[0].ok === false;
});
await check('S22 0028 : la première génération gagne, une autre perd tant que rien n’est enregistré, un rejeu se reconnaît', async () => {
  const sp = await space();
  const [a, b] = [await newJob(sp), await newJob(sp)];
  const first = await claim(sp.ws, SHA, a);
  const other = await claim(sp.ws, SHA, b, at(1));
  const replay = await claim(sp.ws, SHA, a, at(1));
  const another = await claim(sp.ws, SHA2, b);
  return first.outcome === 'won' && other.outcome === 'lost' && other.state === 'reserved' && other.own === false
    && replay.own === true && replay.state === 'reserved' && another.outcome === 'won';
});
await check('S22 0028 : la réservation est propre à l’espace (même photo, autre espace = autre réservation)', async () => {
  const sp1 = await space(), sp2 = await space();
  const [a, b] = [await newJob(sp1), await newJob(sp2)];
  return (await claim(sp1.ws, SHA, a)).outcome === 'won' && (await claim(sp2.ws, SHA, b)).outcome === 'won';
});
await check('S22 0028 : une génération d’un autre espace ou inconnue est refusée, une empreinte invalide aussi', async () => {
  const sp1 = await space(), sp2 = await space();
  const foreign = await newJob(sp2);
  const notFound = (e) => e.code === 'P0002';
  const invalid = (e) => e.code === '22023';
  const a = await claim(sp1.ws, SHA, foreign).then(() => false, notFound);
  const b = await claim(sp1.ws, SHA, randomUUID()).then(() => false, notFound);
  const c = await claim(sp1.ws, 'xyz', foreign).then(() => false, invalid);
  return a && b && c && (await claimRow(sp1.ws, SHA)) === undefined;
});
await check('S22 0028 envoi accepté : seul le détenteur enregistre l’identifiant, tous les autres relisent CETTE requête', async () => {
  const sp = await space();
  const [a, b] = [await newJob(sp), await newJob(sp)];
  await claim(sp.ws, SHA, a);
  const mark = (jobId) => svc(`select public.mark_cutout_sent($1,$2,$3,'fal','req-1','fal-ai/bria',$4) ok`, [sp.ws, SHA, jobId, at(0)]).then((r) => r[0].ok);
  const stranger = await mark(b);
  const holder = await mark(a);
  const again = await mark(a);
  const lost = await claim(sp.ws, SHA, b, at(5));
  const own = await claim(sp.ws, SHA, a, at(5));
  return stranger === false && holder === true && again === false
    && lost.outcome === 'lost' && lost.state === 'sent' && lost.request_id === 'req-1' && lost.provider === 'fal' && lost.endpoint === 'fal-ai/bria'
    && own.own === true && own.state === 'sent';
});
await check('S22 0028 la table refuse un envoi « sent » sans identifiant', async () => {
  const sp = await space();
  const a = await newJob(sp);
  await claim(sp.ws, SHA, a);
  return db.query(`update private.cutout_claims set state='sent' where workspace_id=$1`, [sp.ws]).then(() => false, (e) => /cutout_claims_sent_has_request/.test(e.message));
});
await check('S22 0028 refus certain : seul le détenteur libère, la photo redevient libre', async () => {
  const sp = await space();
  const [a, b] = [await newJob(sp), await newJob(sp)];
  await claim(sp.ws, SHA, a);
  const rel = (jobId) => svc(`select public.release_cutout($1,$2,$3) ok`, [sp.ws, SHA, jobId]).then((r) => r[0].ok);
  const stranger = await rel(b);
  const holder = await rel(a);
  return stranger === false && holder === true && (await claim(sp.ws, SHA, b, at(1))).outcome === 'won';
});
await check('S22 0028 une libération ne touche jamais un envoi déjà accepté', async () => {
  const sp = await space();
  const a = await newJob(sp);
  await claim(sp.ws, SHA, a);
  await svc(`select public.mark_cutout_sent($1,$2,$3,'fal','req-1','e',$4)`, [sp.ws, SHA, a, at(0)]);
  const rel = await svc(`select public.release_cutout($1,$2,$3) ok`, [sp.ws, SHA, a]);
  return rel[0].ok === false && (await claimRow(sp.ws, SHA)).state === 'sent';
});
await check('S22 0028 EC-META-05 envoi incertain : jamais renvoyé par la même génération, une autre ne reprend qu’après 1 heure', async () => {
  const sp = await space();
  const [a, b] = [await newJob(sp), await newJob(sp)];
  await claim(sp.ws, SHA, a);
  const marked = await svc(`select public.mark_cutout_uncertain($1,$2,$3,$4) ok`, [sp.ws, SHA, a, at(0)]);
  const ownEarly = await claim(sp.ws, SHA, a, at(1));
  const ownLate = await claim(sp.ws, SHA, a, at(600));
  const otherEarly = await claim(sp.ws, SHA, b, at(59));
  const otherLate = await claim(sp.ws, SHA, b, at(61));
  const row = await claimRow(sp.ws, SHA);
  return marked[0].ok && ownEarly.state === 'uncertain' && ownLate.outcome === 'lost' && ownLate.own === true
    && otherEarly.outcome === 'lost' && otherLate.outcome === 'won' && row.job_id === b && row.state === 'reserved' && row.request_id === null;
});
await check('S22 0028 tâche tuée avant l’enregistrement : réservée, jamais renvoyée par la même génération, reprise par une autre après 1 heure', async () => {
  const sp = await space();
  const [a, b] = [await newJob(sp), await newJob(sp)];
  await claim(sp.ws, SHA, a);
  const ownLate = await claim(sp.ws, SHA, a, at(600));
  const otherEarly = await claim(sp.ws, SHA, b, at(30));
  const otherLate = await claim(sp.ws, SHA, b, at(61));
  return ownLate.outcome === 'lost' && ownLate.own === true && otherEarly.outcome === 'lost' && otherLate.outcome === 'won';
});
await check('S22 0028 requête envoyée : relue avant 1 heure, la même génération ne renvoie jamais, une autre reprend après 1 heure', async () => {
  const sp = await space();
  const [a, b] = [await newJob(sp), await newJob(sp)];
  await claim(sp.ws, SHA, a);
  await svc(`select public.mark_cutout_sent($1,$2,$3,'fal','req-1','e',$4)`, [sp.ws, SHA, a, at(0)]);
  const early = await claim(sp.ws, SHA, b, at(59));
  const ownLate = await claim(sp.ws, SHA, a, at(25 * 60));
  const late = await claim(sp.ws, SHA, b, at(61));
  return early.outcome === 'lost' && early.request_id === 'req-1' && ownLate.outcome === 'lost' && ownLate.own === true && late.outcome === 'won';
});
await check('S22 0028 échec certain après l’envoi : les générations déjà créées échouent, une créée APRÈS peut réessayer', async () => {
  const sp = await space();
  const [a, b] = [await newJob(sp), await newJob(sp)];
  await claim(sp.ws, SHA, a);
  await svc(`select public.mark_cutout_sent($1,$2,$3,'fal','req-1','e',$4)`, [sp.ws, SHA, a, at(0)]);
  const failedNow = await svc(`select public.fail_cutout($1,$2,$3) ok`, [sp.ws, SHA, at(10)]);
  const failedTwice = await svc(`select public.fail_cutout($1,$2,$3) ok`, [sp.ws, SHA, at(11)]);
  await db.query(`update public.generation_jobs set queued_at=$2 where id=$1`, [b, at(5)]);
  const waiting = await claim(sp.ws, SHA, b, at(12));
  const c = await newJob(sp);
  await db.query(`update public.generation_jobs set queued_at=$2 where id=$1`, [c, at(20)]);
  const later = await claim(sp.ws, SHA, c, at(21));
  return failedNow[0].ok === true && failedTwice[0].ok === false && waiting.outcome === 'lost' && waiting.state === 'failed'
    && later.outcome === 'won';
});
await check('S22 0028 détourage réussi : la réservation est supprimée, la photo se redemande sans blocage', async () => {
  const sp = await space();
  const [a, b] = [await newJob(sp), await newJob(sp)];
  await claim(sp.ws, SHA, a);
  const done = await svc(`select public.complete_cutout($1,$2) ok`, [sp.ws, SHA]);
  return done[0].ok === true && (await claimRow(sp.ws, SHA)) === undefined && (await claim(sp.ws, SHA, b, at(1))).outcome === 'won';
});
await check('S22 0028 les réservations partent avec l’espace (suppression en cascade)', async () => {
  const sp = await space();
  const a = await newJob(sp);
  await claim(sp.ws, SHA, a);
  await db.query(`delete from public.generation_jobs where id=$1`, [a]);
  return (await claimRow(sp.ws, SHA)) === undefined;
});

console.log(results.join('\n'));
console.log(`\n${pass} réussis, ${fail} échoués`);
process.exit(fail === 0 ? 0 : 1);
