// Tests de la migration 0025 (S21) : générations, tentatives d'envoi, crédits atomiques, budget fournisseur — PGlite.
// PGlite n'a qu'UNE connexion : ces tests prouvent l'arithmétique, les droits et l'ordre des transitions.
// La vraie concurrence (deux requêtes au même instant) est prouvée par apps/web/server/db/generations-concurrency.int.test.ts.
// Usage : node supabase/tests/generations.test.mjs <dossier contenant node_modules/@electric-sql/pglite>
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

async function bootstrap(until = '9999') {
  const d = new PGlite();
  await d.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    create schema auth; grant usage on schema auth to anon, authenticated, service_role;
    create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
    grant execute on function auth.uid(), auth.jwt() to anon, authenticated, service_role;
    grant usage on schema public to anon, authenticated, service_role;
    create publication supabase_realtime;
  `);
  for (const f of migrations) {
    if (f.slice(0, 4) >= until) break;
    await d.exec(readFileSync(join(migDir, f), 'utf8'));
  }
  return d;
}
const db = await bootstrap();

let pass = 0, fail = 0;
const results = [];
async function check(name, fn) {
  try { const ok = await fn(); ok ? pass++ : fail++; results.push(`${ok ? '✓' : '✗'} ${name}`); }
  catch (e) { fail++; results.push(`✗ ${name} — exception inattendue : ${e.message}`); }
}
const q = async (sql, p = []) => (await db.query(sql, p)).rows;
const one = async (sql, p = []) => (await q(sql, p))[0];
/** Appel comme le serveur : rôle service_role, une transaction. */
const svc = (sql, p = []) =>
  db.transaction(async (tx) => { await tx.exec('set local role service_role'); return (await tx.query(sql, p)).rows; });
async function as(role, sub, fn) {
  return db.transaction(async (tx) => {
    await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [sub]);
    await tx.exec(`set local role ${role}`);
    return fn(tx);
  });
}
const refused = (pattern) => [() => false, (e) => pattern.test(e.message)];
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6;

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
    ('fal:img-a','fal','fal-ai/a','{c1_text_to_image}','A'), ('fal:img-c','fal','fal-ai/c','{c1_text_to_image}','C'),
    ('higgsfield:img-b','higgsfield','b','{c1_text_to_image}','B'), ('fal:vid-d','fal','fal-ai/d','{c5_image_to_video}','D');
  update public.media_models set status = 'active';
  insert into public.model_quality_levels (model_id, level, provider_params, unit, cost_usd, min_margin, min_credits, credits) values
    ('fal:img-a','standard','{}','image',0.01,0.3,1,1), ('fal:img-c','standard','{}','image',0.01,0.3,1,1),
    ('higgsfield:img-b','standard','{}','image',0.01,0.3,1,1), ('fal:vid-d','standard','{}','second',0.1,0.3,1,1);
  update public.media_providers set monthly_budget_usd = 1000;
`);
const fund = (sp, n, bucket = 'purchased') =>
  db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount) values ($1,$2::public.credit_bucket,'purchase',$3)`, [sp.ws, bucket, n]);
const balance = async (sp) => Number((await one(`select coalesce(sum(amount),0)::int b from public.credit_ledger where workspace_id=$1`, [sp.ws])).b);
const ledgerOf = (key) => q(`select kind::text k, bucket::text b, amount from public.credit_ledger where generation_job_id=$1 order by id`, [key]);
const kinds = async (key) => (await ledgerOf(key)).map((r) => r.k);

const attemptsJson = (count, { per = 1 } = {}) =>
  JSON.stringify(Array.from({ length: Math.ceil(count / per) }, (_, i) => ({ slot: i * per, expected_count: Math.min(per, count - i * per) })));
/** Le coût d'une image vient de model_quality_levels : la base calcule seule l'estimation. */
const setCost = (model, usd) => db.query(`update public.model_quality_levels set cost_usd=$2 where model_id=$1 and level='standard'`, [model, usd]);
async function create(sp, o = {}) {
  const count = o.count ?? 3;
  if (o.est !== undefined) await setCost(o.model ?? 'fal:img-a', o.est);
  const rows = await svc(
    `select * from public.create_generation($1,$2,$3,'c1_text_to_image',$4,'standard',$5,$6,$7::jsonb,$10::jsonb,$8,$9)`,
    [sp.ws, o.creator ?? sp.owner, o.key ?? randomUUID(), o.model ?? 'fal:img-a', count, o.credits ?? count,
      o.attempts ?? attemptsJson(count, { per: o.per ?? 1 }), o.page ?? null, o.duration ?? null, JSON.stringify(o.request ?? { answers: [] })]);
  return rows[0];
}
const job = (id) => one(`select * from public.generation_jobs where id=$1`, [id]);
const attempts = (id) => q(`select * from private.provider_requests where generation_job_id=$1 order by slot, created_at`, [id]);
const states = async (id) => (await attempts(id)).map((a) => a.state);
const visualsOf = (id) => q(`select * from public.visuals where generation_job_id=$1 order by slot`, [id]);
const usage = async (provider = 'fal') =>
  (await one(`select coalesce(sum(spent_usd),0) s, coalesce(sum(requests),0)::int r, coalesce(sum(failures),0)::int f from public.provider_usage where provider_code=$1`, [provider]));
const vis = (sp, jobId, slot, o = {}) => ({
  slot, kind: 'image', spec: { version: 0, source: 'generation' }, scene_path: o.path ?? `${sp.ws}/${jobId}/${slot}.png`,
  files_expire_at: o.expires ?? new Date(Date.now() + 7 * 86400000).toISOString(),
});
const claimAndSend = async (id) => {
  for (const a of await attempts(id)) {
    if (a.state !== 'prepared') continue;
    await svc(`select public.claim_attempt($1)`, [a.id]);
    await svc(`select public.mark_attempt_sent($1,$2)`, [a.id, `req-${randomUUID()}`]);
  }
};
const finish = (attemptId, outcome, cost, visuals = []) =>
  svc(`select * from public.finish_attempt($1,$2,$3,$4::jsonb)`, [attemptId, outcome, cost, JSON.stringify(visuals)]).then((r) => r[0]);
const finalize = (id, err = null) => svc(`select * from public.finalize_generation($1,$2)`, [id, err]).then((r) => r[0]);

// --- 1. Droits : serveur seulement ---------------------------------------------------------------------------------------
const NEW_FNS = ['create_generation', 'claim_attempt', 'mark_attempt_sent', 'mark_attempt_ambiguous', 'mark_attempt_rejected',
  'mark_generation_running', 'store_attempt_result', 'finish_attempt', 'record_collect_try', 'finalize_generation', 'cancel_generation',
  'abandon_generation', 'accept_fallback', 'offer_fallback', 'attempts_of_job', 'stuck_attempts', 'overdue_generations',
  'waiting_generations', 'provider_budget_state', 'claim_expired_visuals', 'confirm_visuals_deleted',
  'find_attempt_by_id', 'find_attempt_by_request', 'set_queue_position'];
const INTERNAL_FNS = ['estimate_attempts', 'insert_attempts', 'add_provider_usage', 'settle_generation'];
await check('refus : aucune des nouvelles fonctions (public et private) n’est exécutable par anon ou authenticated, toutes le sont par service_role', async () => {
  const rows = await q(`select n.nspname s, p.proname f,
      has_function_privilege('anon', p.oid, 'execute') a, has_function_privilege('authenticated', p.oid, 'execute') u,
      has_function_privilege('service_role', p.oid, 'execute') sr
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public','private') and p.proname = any($1)`, [[...NEW_FNS, ...INTERNAL_FNS]]);
  const publicSeen = rows.filter((r) => r.s === 'public').length === NEW_FNS.length;
  const privateSeen = rows.filter((r) => r.s === 'private').length === NEW_FNS.length + INTERNAL_FNS.length;
  return publicSeen && privateSeen && rows.every((r) => !r.a && !r.u && r.sr);
});
await check('refus : un membre connecté ne peut pas appeler l’enrobage public (permission denied)', async () => {
  const sp = await space();
  return as('authenticated', sp.owner, (tx) => tx.query(`select * from public.cancel_generation($1,$2)`, [randomUUID(), sp.ws])).then(...refused(/permission denied/i));
});
await check('refus : un membre connecté ne peut pas appeler la fonction private', async () => {
  const sp = await space();
  return as('authenticated', sp.owner, (tx) => tx.query(`select * from private.finalize_generation($1)`, [randomUUID()])).then(...refused(/permission denied/i));
});
await check('refus : private.provider_requests est illisible pour un membre (permission denied)', async () => {
  const sp = await space();
  return as('authenticated', sp.owner, (tx) => tx.query(`select * from private.provider_requests`)).then(...refused(/permission denied/i));
});
await check('refus : un membre ne peut pas créer une génération en écrivant la table (permission denied)', async () => {
  const sp = await space();
  return as('authenticated', sp.owner, (tx) => tx.query(
    `insert into public.generation_jobs (workspace_id,capability,model_id,level,credits_reserved,ledger_key) values ($1,'x','fal:img-a','standard',0,$2)`,
    [sp.ws, randomUUID()])).then(...refused(/permission denied/i));
});
await check('refus : un membre ne peut pas écrire le créneau d’un visuel (seul « chosen » est modifiable)', async () => {
  const sp = await space();
  const g = await create(sp);
  const vid = (await one(`insert into public.visuals (workspace_id,generation_job_id,slot,kind,spec) values ($1,$2,0,'image','{}') returning id`, [sp.ws, g.job_id])).id;
  return as('authenticated', sp.editor, (tx) => tx.query(`update public.visuals set slot=2 where id=$1`, [vid])).then(...refused(/permission denied/i));
});
await check('accès permis : un membre lit les générations de son espace, un autre espace n’en voit aucune', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const mine = await as('authenticated', sp.viewer, (tx) => tx.query(`select id from public.generation_jobs where id=$1`, [g.job_id]));
  const theirs = await as('authenticated', other.owner, (tx) => tx.query(`select id from public.generation_jobs where id=$1`, [g.job_id]));
  return mine.rows.length === 1 && theirs.rows.length === 0;
});
await check('accès permis : un membre lit les visuels de son espace, un autre espace n’en voit aucun', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  await db.query(`insert into public.visuals (workspace_id,generation_job_id,slot,kind,spec) values ($1,$2,0,'image','{}')`, [sp.ws, g.job_id]);
  const mine = await as('authenticated', sp.editor, (tx) => tx.query(`select id from public.visuals where generation_job_id=$1`, [g.job_id]));
  const theirs = await as('authenticated', other.owner, (tx) => tx.query(`select id from public.visuals where generation_job_id=$1`, [g.job_id]));
  return mine.rows.length === 1 && theirs.rows.length === 0;
});

// --- 2. Création : crédits, budget, idempotence --------------------------------------------------------------------------
await check('EC-CRED-02 solde = coût : accepté, solde 0', async () => {
  const sp = await space();
  await fund(sp, 3);
  const g = await create(sp, { count: 3, credits: 3 });
  return g.outcome === 'created' && (await balance(sp)) === 0 && (await job(g.job_id)).credits_reserved === 3;
});
await check('EC-CRED-01 deuxième réservation refusée, rien écrit (ni génération, ni tentative, ni ligne de registre)', async () => {
  const sp = await space();
  await fund(sp, 3);
  const first = await create(sp, { count: 3, credits: 3 });
  const before = (await q(`select count(*)::int n from public.credit_ledger where workspace_id=$1`, [sp.ws]))[0].n;
  const second = await create(sp, { count: 3, credits: 3 });
  const jobs = (await one(`select count(*)::int n from public.generation_jobs where workspace_id=$1`, [sp.ws])).n;
  const after = (await q(`select count(*)::int n from public.credit_ledger where workspace_id=$1`, [sp.ws]))[0].n;
  const atts = (await one(`select count(*)::int n from private.provider_requests p join public.generation_jobs g on g.id=p.generation_job_id where g.workspace_id=$1`, [sp.ws])).n;
  return first.outcome === 'created' && second.outcome === 'insufficient' && second.job_id === null
    && jobs === 1 && after === before && atts === 3 && (await balance(sp)) === 0;
});
await check('EC-CRED-01 une même clé d’idempotence rend la génération existante, sans seconde réservation', async () => {
  const sp = await space();
  await fund(sp, 10);
  const key = randomUUID();
  const a = await create(sp, { key, count: 2, credits: 2 });
  const b = await create(sp, { key, count: 2, credits: 2 });
  return a.outcome === 'created' && b.outcome === 'existing' && a.job_id === b.job_id && (await balance(sp)) === 8;
});
await check('une clé d’idempotence d’un autre espace ne retrouve pas la génération (créée à part)', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 5); await fund(other, 5);
  const key = randomUUID();
  const a = await create(sp, { key, count: 1, credits: 1 });
  const b = await create(other, { key, count: 1, credits: 1 });
  return a.outcome === 'created' && b.outcome === 'created' && a.job_id !== b.job_id;
});
await check('refus : un lecteur (viewer) ne peut pas lancer une génération (42501), rien n’est réservé', async () => {
  const sp = await space();
  await fund(sp, 5);
  const ok = await create(sp, { creator: sp.viewer }).then(() => false, (e) => /Seul un propriétaire ou un éditeur/.test(e.message));
  return ok && (await balance(sp)) === 5;
});
await check('refus : un utilisateur d’un autre espace ne peut pas lancer une génération dans celui-ci', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 5);
  return create(sp, { creator: other.owner }).then(...refused(/Seul un propriétaire ou un éditeur/));
});
await check('refus : une page d’un autre espace est refusée (P0002) ; une page de l’espace est acceptée', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 5);
  const foreign = (await one(`insert into public.pages (workspace_id, meta_page_id) values ($1,'1234567890') returning id`, [other.ws])).id;
  const own = (await one(`insert into public.pages (workspace_id, meta_page_id) values ($1,'1234567891') returning id`, [sp.ws])).id;
  const bad = await create(sp, { page: foreign, count: 1, credits: 1 }).then(() => false, (e) => /Page introuvable/.test(e.message));
  const good = await create(sp, { page: own, count: 1, credits: 1 });
  return bad && good.outcome === 'created' && (await job(good.job_id)).page_id === own && (await balance(sp)) === 4;
});
await check('refus : tentatives qui ne couvrent pas les visuels (créneau manquant) = 22023', async () => {
  const sp = await space();
  await fund(sp, 5);
  return create(sp, { count: 3, credits: 3, attempts: JSON.stringify([{ slot: 0 }, { slot: 2 }]) }).then(...refused(/couvrent pas/));
});
await check('refus : crédits hors limites (0 ou plus de 500) = 22023, rien n’est écrit', async () => {
  const sp = await space();
  await fund(sp, 5);
  const zero = await create(sp, { count: 1, credits: 0 }).then(() => false, (e) => /invalide/.test(e.message));
  return zero && (await one(`select count(*)::int n from public.generation_jobs where workspace_id=$1`, [sp.ws])).n === 0;
});
await check('EC-CRED-05 la ligne d’envoi existe AVANT l’envoi : état prepared, request_id nul, identifiant de tentative connu', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 2, credits: 2 });
  const atts = await attempts(g.job_id);
  return atts.length === 2 && atts.every((a) => a.state === 'prepared' && a.request_id === null && a.role === 'origin' && a.sending_at === null);
});
await check('une génération réelle démarre en queued, started_at vide, ledger_key = id', async () => {
  const sp = await space();
  await fund(sp, 5);
  const j = await job((await create(sp, { count: 1, credits: 1 })).job_id);
  return j.status === 'queued' && j.started_at === null && j.ledger_key === j.id && j.fallback_accepted === false;
});

// --- 3. Budget fournisseur avec engagements ------------------------------------------------------------------------------
async function setBudget(provider, headroom) {
  const st = await one(`select spent_usd s, committed_usd c from public.provider_budget_state() where provider_code=$1`, [provider]);
  await db.query(`update public.media_providers set monthly_budget_usd=$2 where code=$1`, [provider, Number(st.s) + Number(st.c) + headroom]);
}
const resetBudget = async () => { await db.query(`update public.media_providers set monthly_budget_usd=1000`); await setCost('fal:img-a', 0.01); await setCost('higgsfield:img-b', 0.01); };
await check('EC-CRED-11 budget atteint : refus, et l’estimation d’une création précédente (engagée) est comptée', async () => {
  const sp = await space();
  await fund(sp, 20);
  try {
    await setBudget('fal', 1.0);
    const a = await create(sp, { count: 1, credits: 1, est: 0.6 });             // engage 0,60 $
    const b = await create(sp, { count: 1, credits: 1, est: 0.5 });             // 0,60 + 0,50 > 1,00 : refus
    const c = await create(sp, { count: 1, credits: 1, est: 0.4 });             // 0,60 + 0,40 = 1,00 : accepté (≤ budget)
    const balanceAfter = await balance(sp);
    return a.outcome === 'created' && b.outcome === 'budget' && b.job_id === null && c.outcome === 'created' && balanceAfter === 18;
  } finally { await resetBudget(); }
});
await check('EC-CRED-11 le dépensé du mois compte aussi (provider_usage), pas seulement l’engagé', async () => {
  const sp = await space();
  await fund(sp, 20);
  try {
    await setBudget('fal', 1.0);
    await db.query(`insert into public.provider_usage (provider_code, month, spent_usd) values ('fal', (date_trunc('month', now() at time zone 'utc'))::date, 0.9)
                    on conflict (provider_code, month) do update set spent_usd = public.provider_usage.spent_usd + 0.9`);
    const over = await create(sp, { count: 1, credits: 1, est: 0.2 });
    return over.outcome === 'budget' && (await balance(sp)) === 20;
  } finally { await resetBudget(); await db.query(`update public.provider_usage set spent_usd = 0`); }
});
await check('EC-CRED-11 une tentative terminée libère son engagement', async () => {
  const sp = await space();
  await fund(sp, 20);
  try {
    await setBudget('fal', 1.0);
    const a = await create(sp, { count: 1, credits: 1, est: 0.9 });
    const refusedNow = await create(sp, { count: 1, credits: 1, est: 0.5 });
    await svc(`select * from public.cancel_generation($1,$2)`, [a.job_id, sp.ws]);
    const afterCancel = await create(sp, { count: 1, credits: 1, est: 0.5 });
    return refusedNow.outcome === 'budget' && afterCancel.outcome === 'created';
  } finally { await resetBudget(); }
});
await check('un fournisseur en pause refuse la création (unavailable), rien n’est réservé', async () => {
  const sp = await space();
  await fund(sp, 5);
  await db.query(`update public.media_providers set status='paused' where code='higgsfield'`);
  try {
    const g = await create(sp, { model: 'higgsfield:img-b', count: 1, credits: 1 });
    return g.outcome === 'unavailable' && (await balance(sp)) === 5;
  } finally { await db.query(`update public.media_providers set status='active' where code='higgsfield'`); }
});
await check('provider_budget_state : solde absent = null (jamais « bas »), solde renseigné et engagements lus', async () => {
  const sp = await space();
  await fund(sp, 5);
  await create(sp, { count: 1, credits: 1, est: 0.25, model: 'higgsfield:img-b' });
  const before = await one(`select * from public.provider_budget_state() where provider_code='higgsfield'`);
  await db.query(`insert into private.provider_balances (provider_code, balance_usd, checked_at) values ('higgsfield', 4.5, now())
                  on conflict (provider_code) do update set balance_usd=4.5, checked_at=now()`);
  const after = await one(`select * from public.provider_budget_state() where provider_code='higgsfield'`);
  const fal = await one(`select * from public.provider_budget_state() where provider_code='fal'`);
  return before.balance_usd === null && near(after.balance_usd, 4.5) && after.balance_checked_at !== null && Number(after.committed_usd) >= 0.25 && fal.balance_usd === null;
});

// --- 4. Cycle d'une tentative --------------------------------------------------------------------------------------------
await check('claim_attempt : une seule fois, le job reste queued et started_at vide (le fournisseur n’a pas commencé)', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  const r1 = (await svc(`select public.claim_attempt($1) c`, [a.id]))[0].c;
  const r2 = (await svc(`select public.claim_attempt($1) c`, [a.id]))[0].c;
  const j = await job(g.job_id);
  return r1 === true && r2 === false && (await states(g.job_id))[0] === 'sending' && j.status === 'queued' && j.started_at === null;
});
await check('mark_attempt_sent : rattache le request_id (sent), même couple = sans effet', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]);
  const r1 = (await svc(`select public.mark_attempt_sent($1,'r-1') r`, [a.id]))[0].r;
  const r2 = (await svc(`select public.mark_attempt_sent($1,'r-1') r`, [a.id]))[0].r;
  return r1 === 'sent' && r2 === 'noop' && (await states(g.job_id))[0] === 'sent';
});
await check('TR-MED-10 le même request_id sur une autre génération est refusé (23505), rien ne change', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g1 = await create(sp, { count: 1, credits: 1 }), g2 = await create(sp, { count: 1, credits: 1 });
  const [a1] = await attempts(g1.job_id), [a2] = await attempts(g2.job_id);
  await svc(`select public.claim_attempt($1)`, [a1.id]); await svc(`select public.claim_attempt($1)`, [a2.id]);
  await svc(`select public.mark_attempt_sent($1,'dup-1')`, [a1.id]);
  const refusedDup = await svc(`select public.mark_attempt_sent($1,'dup-1')`, [a2.id]).then(() => false, (e) => /unique|duplicate|23505/i.test(e.message));
  return refusedDup && (await attempts(g2.job_id))[0].request_id === null && (await states(g2.job_id))[0] === 'sending';
});
await check('TR-MED-10 une tentative qui a déjà un request_id refuse un autre request_id (23505)', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]);
  await svc(`select public.mark_attempt_sent($1,'one')`, [a.id]);
  return svc(`select public.mark_attempt_sent($1,'two')`, [a.id]).then(...refused(/autre identifiant/));
});
await check('refus : marquer envoyée une tentative jamais envoyée (prepared) est refusé', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  return svc(`select public.mark_attempt_sent($1,'x')`, [a.id]).then(...refused(/pas encore envoyée/));
});
await check('TR-MED-10 aucune relance d’un envoi ambigu : sending → ambiguous, claim_attempt refuse à jamais', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]);
  const amb = (await svc(`select public.mark_attempt_ambiguous($1) r`, [a.id]))[0].r;
  const again = (await svc(`select public.claim_attempt($1) r`, [a.id]))[0].r;
  return amb === true && again === false && (await states(g.job_id))[0] === 'ambiguous';
});
await check('tentative ambiguë qui aboutit tard : le webhook rattache le request_id puis la livraison réussit, crédits consommés', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]);
  await svc(`select public.mark_attempt_ambiguous($1)`, [a.id]);
  const att = (await svc(`select public.mark_attempt_sent($1,'late-1') r`, [a.id]))[0].r;
  const stored = (await svc(`select public.store_attempt_result($1,'{"status":"completed"}'::jsonb) r`, [a.id]))[0].r;
  const fin = await finish(a.id, 'delivered', 0.003, [vis(sp, g.job_id, 0)]);
  const f = await finalize(g.job_id);
  return att === 'sent' && stored === 'stored' && fin.outcome === 'done' && f.job_status === 'completed' && (await balance(sp)) === 4 && (await kinds(g.job_id)).join() === 'reserve,consume';
});
await check('un résultat qui arrive avant la réponse d’envoi : le request_id se rattache ensuite sans changer l’état', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]);
  await svc(`select public.store_attempt_result($1,'{"status":"completed"}'::jsonb)`, [a.id]);
  const r = (await svc(`select public.mark_attempt_sent($1,'early-1') r`, [a.id]))[0].r;
  const amb = (await svc(`select public.mark_attempt_ambiguous($1) r`, [a.id]))[0].r;
  const x = (await attempts(g.job_id))[0];
  return r === 'attached' && amb === false && x.state === 'result_received' && x.request_id === 'early-1';
});
await check('refus certain du fournisseur (4xx) : tentative rejected, estimation libérée, génération en échec et crédits rendus', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]);
  const rej = (await svc(`select public.mark_attempt_rejected($1) r`, [a.id]))[0].r;
  const f = await finalize(g.job_id, 'provider_rejected');
  const j = await job(g.job_id);
  return rej === true && f.outcome === 'finalized' && j.status === 'failed' && j.error === 'provider_rejected' && (await balance(sp)) === 5;
});
await check('mark_generation_running : le job passe à running quand le fournisseur a commencé, started_at posé une fois', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]);
  await svc(`select public.mark_attempt_sent($1,'run-1')`, [a.id]);
  const t1 = '2026-12-24T10:00:00Z', t2 = '2026-12-24T10:05:00Z';
  const r1 = (await svc(`select public.mark_generation_running($1,$2::timestamptz) r`, [a.id, t1]))[0].r;
  const r2 = (await svc(`select public.mark_generation_running($1,$2::timestamptz) r`, [a.id, t2]))[0].r;
  const j = await job(g.job_id);
  return r1 === true && r2 === false && j.status === 'running' && new Date(j.started_at).toISOString() === new Date(t1).toISOString();
});
await check('mark_generation_running : refusé pour une tentative remplacée par la bascule (le job ne bouge pas)', async () => {
  const sp = await space();
  await fund(sp, 30);
  await db.query(`insert into public.routing_rules (capability, primary_model_id, fallback_model_id) values ('c1_text_to_image','fal:img-a','higgsfield:img-b') on conflict do nothing`);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]);
  await svc(`select public.mark_attempt_sent($1,'sup-1')`, [a.id]);
  await svc(`select public.offer_fallback($1)`, [g.job_id]);
  await svc(`select * from public.accept_fallback($1,$2,'higgsfield:img-b',2,$3::jsonb)`, [g.job_id, sp.ws, attemptsJson(1)]);
  const r = (await svc(`select public.mark_generation_running($1) r`, [a.id]))[0].r;
  return r === false && (await job(g.job_id)).status === 'queued';
});
await check('record_collect_try compte les essais de collecte (EC-CRED-07)', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  const n1 = (await svc(`select public.record_collect_try($1) n`, [a.id]))[0].n;
  const n2 = (await svc(`select public.record_collect_try($1) n`, [a.id]))[0].n;
  return n1 === 1 && n2 === 2;
});

// --- 5. Livraison atomique, résultat reçu deux fois ----------------------------------------------------------------------
await check('TR-MED-10 / EC-CRED-06 résultat reçu deux fois : un seul visuel, un seul coût, deuxième appel = noop', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]); await svc(`select public.mark_attempt_sent($1,'twice-1')`, [a.id]);
  const s1 = (await svc(`select public.store_attempt_result($1,'{"a":1}'::jsonb) r`, [a.id]))[0].r;
  const s2 = (await svc(`select public.store_attempt_result($1,'{"a":1}'::jsonb) r`, [a.id]))[0].r;
  const u0 = await usage();
  const f1 = await finish(a.id, 'delivered', 0.04, [vis(sp, g.job_id, 0)]);
  const f2 = await finish(a.id, 'delivered', 0.04, [vis(sp, g.job_id, 0)]);
  const u1 = await usage();
  return s1 === 'stored' && s2 === 'noop' && f1.outcome === 'done' && f2.outcome === 'noop' && (await visualsOf(g.job_id)).length === 1
    && near(Number(u1.s) - Number(u0.s), 0.04) && u1.r - u0.r === 1;
});
await check('TR-DON-04 la livraison insère le visuel ET termine la tentative ensemble (état done, issue delivered, coût enregistré)', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]); await svc(`select public.mark_attempt_sent($1,'del-1')`, [a.id]);
  const r = await finish(a.id, 'delivered', 0.05, [vis(sp, g.job_id, 0)]);
  const x = (await attempts(g.job_id))[0];
  const v = (await visualsOf(g.job_id))[0];
  const j = await job(g.job_id);
  return r.outcome === 'done' && r.remaining === 0 && r.delivered === 1 && x.state === 'done' && x.outcome === 'delivered' && near(x.cost_usd, 0.05)
    && v.workspace_id === sp.ws && v.slot === 0 && v.scene_path.startsWith(`${sp.ws}/`) && j.status === 'running' && j.started_at !== null;
});
await check('refus : un visuel dont le chemin sort de l’espace est refusé, tentative inchangée', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]); await svc(`select public.mark_attempt_sent($1,'path-1')`, [a.id]);
  const bad = await finish(a.id, 'delivered', 0.01, [vis(sp, g.job_id, 0, { path: `${other.ws}/x/0.png` })]).then(() => false, (e) => /Visuel invalide/.test(e.message));
  return bad && (await states(g.job_id))[0] === 'sent' && (await visualsOf(g.job_id)).length === 0;
});
await check('refus : créneau hors de la tentative, livraison sans visuel, visuel dans un échec', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 3, credits: 3, per: 1 });
  const atts = await attempts(g.job_id);
  for (const a of atts) { await svc(`select public.claim_attempt($1)`, [a.id]); await svc(`select public.mark_attempt_sent($1,$2)`, [a.id, `slot-${a.slot}-${randomUUID()}`]); }
  const wrongSlot = await finish(atts[0].id, 'delivered', 0.01, [vis(sp, g.job_id, 2)]).then(() => false, (e) => /Visuel invalide/.test(e.message));
  const none = await finish(atts[0].id, 'delivered', 0.01, []).then(() => false, (e) => /Nombre de visuels/.test(e.message));
  const failedWithVisual = await finish(atts[0].id, 'failed', 0, [vis(sp, g.job_id, 0)]).then(() => false, (e) => /Aucun visuel/.test(e.message));
  const badOutcome = await finish(atts[0].id, 'bizarre', 0).then(() => false, (e) => /Issue invalide/.test(e.message));
  const negative = await finish(atts[0].id, 'failed', -1).then(() => false, (e) => /Coût invalide/.test(e.message));
  return wrongSlot && none && failedWithVisual && badOutcome && negative && (await visualsOf(g.job_id)).length === 0;
});
await check('EC-CRED-06 un visuel en double sur le même créneau est refusé par la base (unicité job + créneau)', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  await db.query(`insert into public.visuals (workspace_id,generation_job_id,slot,kind,spec) values ($1,$2,0,'image','{}')`, [sp.ws, g.job_id]);
  return db.query(`insert into public.visuals (workspace_id,generation_job_id,slot,kind,spec) values ($1,$2,0,'image','{}')`, [sp.ws, g.job_id]).then(...refused(/duplicate|unique/i));
});
await check('une tentative de 2 visuels livre 2 créneaux d’un coup (modèle à plusieurs images par requête)', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 4, credits: 4, per: 2 });
  const atts = await attempts(g.job_id);
  for (const a of atts) { await svc(`select public.claim_attempt($1)`, [a.id]); await svc(`select public.mark_attempt_sent($1,$2)`, [a.id, `m-${randomUUID()}`]); }
  const r1 = await finish(atts[0].id, 'delivered', 0.02, [vis(sp, g.job_id, 0), vis(sp, g.job_id, 1)]);
  const r2 = await finish(atts[1].id, 'delivered', 0.02, [vis(sp, g.job_id, 2), vis(sp, g.job_id, 3)]);
  const f = await finalize(g.job_id);
  return atts.length === 2 && r1.remaining === 1 && r2.remaining === 0 && r2.delivered === 4 && f.job_status === 'completed';
});

// --- 6. Fin de génération : décompte par la base --------------------------------------------------------------------------
await check('tout livré : consommation seule, rien de rendu, statut completed', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 3, credits: 3 });
  await claimAndSend(g.job_id);
  for (const a of await attempts(g.job_id)) await finish(a.id, 'delivered', 0.01, [vis(sp, g.job_id, a.slot)]);
  const f = await finalize(g.job_id);
  const j = await job(g.job_id);
  return f.outcome === 'finalized' && f.job_status === 'completed' && f.credits_released === 0 && j.status === 'completed' && j.finished_at !== null
    && (await kinds(g.job_id)).join() === 'reserve,consume' && (await balance(sp)) === 7 && near(j.cost_usd_actual, 0.03);
});
await check('EC-CRED-03 libération partielle puis consommation : 2 livrés sur 3 = partial, 1 crédit rendu', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 3, credits: 3 });
  await claimAndSend(g.job_id);
  const [a0, a1, a2] = await attempts(g.job_id);
  await finish(a0.id, 'delivered', 0.01, [vis(sp, g.job_id, 0)]);
  await finish(a1.id, 'delivered', 0.01, [vis(sp, g.job_id, 1)]);
  await finish(a2.id, 'failed', 0);
  const f = await finalize(g.job_id, 'one_failed');
  const j = await job(g.job_id);
  return f.job_status === 'partial' && f.credits_released === 1 && j.error === 'one_failed'
    && (await kinds(g.job_id)).join() === 'reserve,release,consume' && (await balance(sp)) === 8;
});
await check('EC-CRED-04 NSFW : tout est rendu, aucune consommation, statut nsfw, aucun texte du fournisseur', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 2, credits: 2 });
  await claimAndSend(g.job_id);
  for (const a of await attempts(g.job_id)) await finish(a.id, 'nsfw', 0);
  const f = await finalize(g.job_id);
  const j = await job(g.job_id);
  return f.job_status === 'nsfw' && j.status === 'nsfw' && j.error === null && (await kinds(g.job_id)).join() === 'reserve,release' && (await balance(sp)) === 10;
});
await check('rien livré (échecs) : libération totale, aucune consommation, statut failed', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 3, credits: 3 });
  await claimAndSend(g.job_id);
  for (const a of await attempts(g.job_id)) await finish(a.id, 'failed', 0);
  const f = await finalize(g.job_id, 'provider_failed');
  return f.job_status === 'failed' && (await kinds(g.job_id)).join() === 'reserve,release' && (await balance(sp)) === 10;
});
await check('EC-CRED-06 finalize rejoué = noop : aucun crédit de plus, statut inchangé', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 2, credits: 2 });
  await claimAndSend(g.job_id);
  const [a0, a1] = await attempts(g.job_id);
  await finish(a0.id, 'delivered', 0.01, [vis(sp, g.job_id, 0)]);
  await finish(a1.id, 'failed', 0);
  const f1 = await finalize(g.job_id);
  const rows = (await ledgerOf(g.job_id)).length;
  const f2 = await finalize(g.job_id);
  return f1.outcome === 'finalized' && f2.outcome === 'noop' && f2.job_status === 'partial' && f2.credits_released === 0 && (await ledgerOf(g.job_id)).length === rows && (await balance(sp)) === 9;
});
await check('finalize attend : une tentative non terminée = pending, rien ne bouge (la base compte, pas l’appelant)', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 2, credits: 2 });
  await claimAndSend(g.job_id);
  const [a0] = await attempts(g.job_id);
  await finish(a0.id, 'delivered', 0.01, [vis(sp, g.job_id, 0)]);
  const f = await finalize(g.job_id);
  return f.outcome === 'pending' && (await job(g.job_id)).status === 'running' && (await kinds(g.job_id)).join() === 'reserve';
});
await check('dernier visuel de deux tentatives finies l’une après l’autre : un seul finalize agit, consommation unique', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 2, credits: 2 });
  await claimAndSend(g.job_id);
  const [a0, a1] = await attempts(g.job_id);
  const r0 = await finish(a0.id, 'delivered', 0.01, [vis(sp, g.job_id, 0)]);
  const f0 = await finalize(g.job_id);
  const r1 = await finish(a1.id, 'delivered', 0.01, [vis(sp, g.job_id, 1)]);
  const f1 = await finalize(g.job_id);
  const f2 = await finalize(g.job_id);
  return r0.remaining === 1 && f0.outcome === 'pending' && r1.remaining === 0 && f1.outcome === 'finalized' && f2.outcome === 'noop'
    && (await kinds(g.job_id)).filter((k) => k === 'consume').length === 1 && (await balance(sp)) === 8;
});
await check('arrondi : 5 crédits pour 3 visuels, 2 livrés : consommé 3 (arrondi bas), rendu 2, aucun crédit perdu', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 3, credits: 5 });
  await claimAndSend(g.job_id);
  const [a0, a1, a2] = await attempts(g.job_id);
  await finish(a0.id, 'delivered', 0.01, [vis(sp, g.job_id, 0)]);
  await finish(a1.id, 'delivered', 0.01, [vis(sp, g.job_id, 1)]);
  await finish(a2.id, 'failed', 0);
  const f = await finalize(g.job_id);
  return f.credits_released === 2 && (await balance(sp)) === 10 - 5 + 2;
});
await check('un échec compte dans provider_usage (failures) et le coût réel du fournisseur est conservé', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  await claimAndSend(g.job_id);
  const u0 = await usage('fal');
  await finish((await attempts(g.job_id))[0].id, 'failed', 0.02);
  const u1 = await usage('fal');
  return u1.f - u0.f === 1 && u1.r - u0.r === 1 && near(Number(u1.s) - Number(u0.s), 0.02);
});
await check('EC-CRED-12 retour en bonus inchangé : crédits mensuels rendus après la fin de période reviennent en bonus', async () => {
  const sp = await space();
  // 0033 : un crédit échu n'est plus réservable. Le mois est donc encore en cours à la réservation ; on le fait ensuite « échoir »
  // (le registre est en ajout seul : on lève le garde-fou le temps de reculer les dates, comme si la génération avait chevauché la fin du mois).
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,period_end) values ($1,'monthly','grant_monthly',5, now() + interval '1 day')`, [sp.ws]);
  const g = await create(sp, { count: 2, credits: 2 });
  await db.exec('alter table public.credit_ledger disable trigger credit_ledger_no_update');
  await db.query(`update public.credit_ledger set period_end = now() - interval '1 hour', created_at = now() - interval '2 days' where workspace_id=$1 and kind='grant_monthly'`, [sp.ws]);
  await db.query(`update public.credit_ledger set created_at = now() - interval '2 hours' where generation_job_id=$1 and kind='reserve'`, [g.job_id]);
  await db.exec('alter table public.credit_ledger enable trigger credit_ledger_no_update');
  await svc(`select * from public.cancel_generation($1,$2)`, [g.job_id, sp.ws]);
  const rel = (await ledgerOf(g.job_id)).filter((r) => r.k === 'release');
  return rel.length === 1 && rel[0].b === 'bonus' && rel[0].amount === 2;
});
await check('release_credits : une seule libération par clé (un second appel rend 0)', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 3, credits: 3 });
  const r1 = (await svc(`select public.release_credits($1,$2) r`, [g.job_id, 1]))[0].r;
  const r2 = (await svc(`select public.release_credits($1,$2) r`, [g.job_id, 1]))[0].r;
  return r1 === 1 && r2 === 0 && (await balance(sp)) === 8;
});

// --- 7. Annulation atomique ---------------------------------------------------------------------------------------------
await check('annulation : génération en attente (tentatives prepared et sent) = job + tentatives + crédits dans la même transaction', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 3, credits: 3 });
  const [a0, a1] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a0.id]); await svc(`select public.mark_attempt_sent($1,'c-1')`, [a0.id]);
  void a1;
  const r = (await svc(`select * from public.cancel_generation($1,$2)`, [g.job_id, sp.ws]))[0];
  const j = await job(g.job_id);
  return r.outcome === 'canceled' && r.credits_released === 3 && j.status === 'canceled' && j.finished_at !== null
    && (await states(g.job_id)).every((s) => s === 'canceled') && (await balance(sp)) === 10;
});
await check('EC-CRED-08 annulation pendant un envoi : refusée (conflict), rien ne change', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 2, credits: 2 });
  const [a0] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a0.id]);          // envoi en cours
  const r = (await svc(`select * from public.cancel_generation($1,$2)`, [g.job_id, sp.ws]))[0];
  return r.outcome === 'conflict' && (await job(g.job_id)).status === 'queued' && (await balance(sp)) === 8 && (await states(g.job_id)).join() === 'sending,prepared';
});
await check('EC-CRED-08 annulation d’une tentative ambiguë ou déjà commencée : refusée', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]); await svc(`select public.mark_attempt_ambiguous($1)`, [a.id]);
  const amb = (await svc(`select * from public.cancel_generation($1,$2)`, [g.job_id, sp.ws]))[0].outcome;
  const g2 = await create(sp, { count: 1, credits: 1 });
  const [b] = await attempts(g2.job_id);
  await svc(`select public.claim_attempt($1)`, [b.id]); await svc(`select public.mark_attempt_sent($1,'started')`, [b.id]);
  await svc(`select public.mark_generation_running($1)`, [b.id]);
  const started = (await svc(`select * from public.cancel_generation($1,$2)`, [g2.job_id, sp.ws]))[0].outcome;
  return amb === 'conflict' && started === 'conflict';
});
await check('annulation puis envoi : une tentative annulée n’est jamais envoyée (claim_attempt = false)', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select * from public.cancel_generation($1,$2)`, [g.job_id, sp.ws]);
  const claimed = (await svc(`select public.claim_attempt($1) c`, [a.id]))[0].c;
  return claimed === false && (await states(g.job_id))[0] === 'canceled';
});
await check('annulation rejouée = noop, crédits rendus une seule fois ; une génération terminée = conflict', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 1, credits: 1 });
  const r1 = (await svc(`select * from public.cancel_generation($1,$2)`, [g.job_id, sp.ws]))[0];
  const r2 = (await svc(`select * from public.cancel_generation($1,$2)`, [g.job_id, sp.ws]))[0];
  const done = await create(sp, { count: 1, credits: 1 });
  await claimAndSend(done.job_id);
  await finish((await attempts(done.job_id))[0].id, 'delivered', 0.01, [vis(sp, done.job_id, 0)]);
  await finalize(done.job_id);
  const r3 = (await svc(`select * from public.cancel_generation($1,$2)`, [done.job_id, sp.ws]))[0];
  return r1.outcome === 'canceled' && r2.outcome === 'noop' && r2.credits_released === 0 && r3.outcome === 'conflict' && (await balance(sp)) === 9;
});
await check('refus : annuler la génération d’un autre espace = introuvable (P0002), rien ne change', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const bad = await svc(`select * from public.cancel_generation($1,$2)`, [g.job_id, other.ws]).then(() => false, (e) => /introuvable/.test(e.message));
  return bad && (await job(g.job_id)).status === 'queued' && (await balance(sp)) === 4;
});
await check('résultat tardif d’une génération annulée : ignoré (aucun visuel), coût enregistré une seule fois', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]); await svc(`select public.mark_attempt_sent($1,'late-c')`, [a.id]);
  await svc(`select * from public.cancel_generation($1,$2)`, [g.job_id, sp.ws]);
  const stored = (await svc(`select public.store_attempt_result($1,'{"x":1}'::jsonb) r`, [a.id]))[0].r;
  const u0 = await usage();
  const f1 = await finish(a.id, 'delivered', 0.04, [vis(sp, g.job_id, 0)]);
  const f2 = await finish(a.id, 'delivered', 0.04, [vis(sp, g.job_id, 0)]);
  const u1 = await usage();
  return stored === 'ignored' && f1.outcome === 'ignored' && f2.outcome === 'ignored' && (await visualsOf(g.job_id)).length === 0
    && near(Number(u1.s) - Number(u0.s), 0.04) && (await balance(sp)) === 10 && (await job(g.job_id)).status === 'canceled';
});

// --- 8. Abandon -----------------------------------------------------------------------------------------------------------
await check('abandon : rien livré = failed, tout rendu, tentatives annulées ; un résultat tardif est ignoré et son coût absorbé', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 2, credits: 2 });
  await claimAndSend(g.job_id);
  const r = (await svc(`select * from public.abandon_generation($1,$2)`, [g.job_id, sp.ws]))[0];
  const j = await job(g.job_id);
  const [a0] = await attempts(g.job_id);
  const u0 = await usage();
  const late = await finish(a0.id, 'delivered', 0.03, [vis(sp, g.job_id, 0)]);
  const u1 = await usage();
  return r.outcome === 'abandoned' && r.job_status === 'failed' && r.credits_released === 2 && j.error === 'generation_abandoned'
    && (await states(g.job_id)).every((s) => s === 'canceled') && late.outcome === 'ignored' && (await visualsOf(g.job_id)).length === 0
    && near(Number(u1.s) - Number(u0.s), 0.03) && (await balance(sp)) === 10;
});
await check('abandon avec un visuel déjà livré : partial, crédit du livré consommé, le reste rendu', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 2, credits: 2 });
  await claimAndSend(g.job_id);
  const [a0] = await attempts(g.job_id);
  await finish(a0.id, 'delivered', 0.01, [vis(sp, g.job_id, 0)]);
  const r = (await svc(`select * from public.abandon_generation($1,$2)`, [g.job_id, sp.ws]))[0];
  return r.job_status === 'partial' && r.credits_released === 1 && (await kinds(g.job_id)).join() === 'reserve,release,consume' && (await balance(sp)) === 9;
});
await check('abandon rejoué = noop ; refus pour un autre espace (P0002)', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 1, credits: 1 });
  await svc(`select * from public.abandon_generation($1,$2)`, [g.job_id, sp.ws]);
  const again = (await svc(`select * from public.abandon_generation($1,$2)`, [g.job_id, sp.ws]))[0];
  const bad = await svc(`select * from public.abandon_generation($1,$2)`, [g.job_id, other.ws]).then(() => false, (e) => /introuvable/.test(e.message));
  return again.outcome === 'noop' && again.credits_released === 0 && bad && (await balance(sp)) === 10;
});

// --- 9. Bascule (EC-CRED-09) ----------------------------------------------------------------------------------------------
await db.query(`insert into public.routing_rules (capability, primary_model_id, fallback_model_id) values ('c1_text_to_image','fal:img-a','higgsfield:img-b') on conflict do nothing`);
const fallback = async (sp, jobId, { model = 'higgsfield:img-b', credits = 5, count = 3, est, offer = true } = {}) => {
  if (est !== undefined) await setCost(model, est);
  if (offer) await svc(`select public.offer_fallback($1)`, [jobId]);
  return svc(`select * from public.accept_fallback($1,$2,$3,$4,$5::jsonb)`, [jobId, sp.ws, model, credits, attemptsJson(count)]).then((r) => r[0]);
};
await check('EC-CRED-09 bascule : une libération sur l’ancienne clé + une réservation sur une nouvelle clé, dans la même transaction', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 3, credits: 3 });
  await claimAndSend(g.job_id);
  const old = await attempts(g.job_id);
  const r = await fallback(sp, g.job_id, { credits: 5 });
  const j = await job(g.job_id);
  const fresh = await attempts(g.job_id);
  return r.outcome === 'accepted' && r.ledger_key !== g.job_id && j.ledger_key === r.ledger_key && j.model_id === 'higgsfield:img-b' && j.credits_reserved === 5
    && j.fallback_accepted === true && (await kinds(g.job_id)).join() === 'reserve,release' && (await kinds(r.ledger_key)).join() === 'reserve'
    && (await balance(sp)) === 5 && old.every((o) => fresh.find((f) => f.id === o.id).state === 'superseded')
    && fresh.filter((f) => f.role === 'fallback' && f.state === 'prepared' && f.provider_code === 'higgsfield').length === 3;
});
await check('EC-CRED-09 bascule : solde insuffisant = tout est annulé, rien n’est rendu (ancienne réservation intacte, tentatives intactes)', async () => {
  const sp = await space();
  await fund(sp, 4);
  const g = await create(sp, { count: 3, credits: 3 });          // solde 1
  await claimAndSend(g.job_id);
  const before = (await ledgerOf(g.job_id)).length;
  const statesBefore = await states(g.job_id);
  const r = await fallback(sp, g.job_id, { credits: 5 });        // 1 + 3 rendus = 4 < 5
  const j = await job(g.job_id);
  return r.outcome === 'insufficient' && j.model_id === 'fal:img-a' && j.fallback_accepted === false && j.ledger_key === g.job_id
    && (await ledgerOf(g.job_id)).length === before && (await states(g.job_id)).join() === statesBefore.join() && (await balance(sp)) === 1
    && (await attempts(g.job_id)).length === 3;
});
await check('bascule : budget du fournisseur de secours atteint = refus et tout est annulé', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 3, credits: 3 });
  await claimAndSend(g.job_id);
  try {
    await setBudget('higgsfield', 0.01);
    const r = await fallback(sp, g.job_id, { credits: 5, est: 0.5 });
    return r.outcome === 'budget' && (await job(g.job_id)).model_id === 'fal:img-a' && (await balance(sp)) === 7 && (await attempts(g.job_id)).length === 3
      && (await states(g.job_id)).every((s) => s === 'sent');
  } finally { await resetBudget(); }
});
await check('bascule : fournisseur de secours en pause = unavailable, rien ne change', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 3, credits: 3 });
  await db.query(`update public.media_providers set status='paused' where code='higgsfield'`);
  try {
    const r = await fallback(sp, g.job_id);
    return r.outcome === 'unavailable' && (await balance(sp)) === 7 && (await job(g.job_id)).fallback_accepted === false;
  } finally { await db.query(`update public.media_providers set status='active' where code='higgsfield'`); }
});
await check('bascule acceptée avant l’arrivée du résultat d’origine : résultat d’origine ignoré, coût absorbé, seuls les crédits de la bascule sont consommés', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 1, credits: 1 });
  await claimAndSend(g.job_id);
  const [origin] = await attempts(g.job_id);
  const acc = await fallback(sp, g.job_id, { credits: 2, count: 1 });
  const stored = (await svc(`select public.store_attempt_result($1,'{"x":1}'::jsonb) r`, [origin.id]))[0].r;
  const u0 = await usage('fal');
  const late = await finish(origin.id, 'delivered', 0.04, [vis(sp, g.job_id, 0)]);
  const u1 = await usage('fal');
  const fb = (await attempts(g.job_id)).find((a) => a.role === 'fallback');
  await svc(`select public.claim_attempt($1)`, [fb.id]); await svc(`select public.mark_attempt_sent($1,'fb-1')`, [fb.id]);
  await finish(fb.id, 'delivered', 0.05, [vis(sp, g.job_id, 0)]);
  const f = await finalize(g.job_id);
  return acc.outcome === 'accepted' && stored === 'ignored' && late.outcome === 'ignored' && near(Number(u1.s) - Number(u0.s), 0.04)
    && f.job_status === 'completed' && (await visualsOf(g.job_id)).length === 1
    && (await kinds(g.job_id)).join() === 'reserve,release' && (await kinds(acc.ledger_key)).join() === 'reserve,consume' && (await balance(sp)) === 8;
});
await check('bascule demandée APRÈS l’arrivée du résultat d’origine : too_late, rien ne change', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 1, credits: 1 });
  await claimAndSend(g.job_id);
  const [origin] = await attempts(g.job_id);
  await svc(`select public.store_attempt_result($1,'{"x":1}'::jsonb)`, [origin.id]);
  const r = await fallback(sp, g.job_id, { credits: 2, count: 1 });
  return r.outcome === 'too_late' && (await balance(sp)) === 9 && (await job(g.job_id)).fallback_accepted === false && (await states(g.job_id))[0] === 'result_received';
});
await check('bascule rejouée = already_accepted, une seule réservation ; bascule d’une génération terminée = too_late', async () => {
  const sp = await space();
  await fund(sp, 20);
  const g = await create(sp, { count: 1, credits: 1 });
  const a = await fallback(sp, g.job_id, { credits: 2, count: 1 });
  const b = await fallback(sp, g.job_id, { credits: 2, count: 1 });
  const done = await create(sp, { count: 1, credits: 1 });
  await svc(`select * from public.cancel_generation($1,$2)`, [done.job_id, sp.ws]);
  const c = await fallback(sp, done.job_id, { credits: 2, count: 1 });
  return a.outcome === 'accepted' && b.outcome === 'already_accepted' && b.ledger_key === a.ledger_key && c.outcome === 'too_late' && (await balance(sp)) === 18;
});
await check('refus : bascule vers le même modèle, vers un modèle inconnu, ou pour un autre espace', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 1, credits: 1 });
  const same = await fallback(sp, g.job_id, { model: 'fal:img-a', count: 1 }).then(() => false, (e) => /différent/.test(e.message));
  const unknown = await fallback(sp, g.job_id, { model: 'fal:nope', count: 1 }).then(() => false, (e) => /Modèle inconnu/.test(e.message));
  const stranger = await fallback(other, g.job_id, { count: 1 }).then(() => false, (e) => /introuvable/.test(e.message));
  return same && unknown && stranger && (await balance(sp)) === 9 && (await job(g.job_id)).fallback_accepted === false;
});
await check('une bascule annulée n’efface pas une libération : ancienne clé = au plus une libération, nouvelle clé = une réservation', async () => {
  const sp = await space();
  await fund(sp, 10);
  const g = await create(sp, { count: 1, credits: 1 });
  const a = await fallback(sp, g.job_id, { credits: 2, count: 1 });
  const again = (await svc(`select public.release_credits($1) r`, [g.job_id]))[0].r;      // l'ancienne clé est déjà rendue
  return a.outcome === 'accepted' && again === 0 && (await ledgerOf(g.job_id)).filter((r) => r.k === 'release').length === 1;
});
await check('offer_fallback : posé une fois sur une génération en cours, jamais sur une terminée ou déjà acceptée', async () => {
  const sp = await space();
  await fund(sp, 20);
  const g = await create(sp, { count: 1, credits: 1 });
  const r1 = (await svc(`select public.offer_fallback($1) r`, [g.job_id]))[0].r;
  const r2 = (await svc(`select public.offer_fallback($1) r`, [g.job_id]))[0].r;
  const h = await create(sp, { count: 1, credits: 1 });
  await svc(`select * from public.cancel_generation($1,$2)`, [h.job_id, sp.ws]);
  const r3 = (await svc(`select public.offer_fallback($1) r`, [h.job_id]))[0].r;
  return r1 === true && r2 === false && r3 === false && (await job(g.job_id)).fallback_offered === true;
});

// --- 10. Reprise et ménage ------------------------------------------------------------------------------------------------
const plus = (s) => new Date(Date.now() + s * 1000).toISOString();
await check('stuck_attempts : prepared > 2 min, sending > 2 min, sent > 5 min, result_received > 1 min ; jamais une tentative terminée ou d’un job terminé', async () => {
  const sp = await space();
  await fund(sp, 20);
  const g = await create(sp, { count: 4, credits: 4 });
  const [p, s, t, r] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [s.id]);
  await svc(`select public.claim_attempt($1)`, [t.id]); await svc(`select public.mark_attempt_sent($1,'st-1')`, [t.id]);
  await svc(`select public.claim_attempt($1)`, [r.id]); await svc(`select public.store_attempt_result($1,'{"x":1}'::jsonb)`, [r.id]);
  const ids = async (at) => (await svc(`select id from public.stuck_attempts($1::timestamptz)`, [at])).map((x) => x.id);
  const now0 = await ids(plus(0)), t1 = await ids(plus(90)), t3 = await ids(plus(150)), t7 = await ids(plus(400));
  const mine = (list) => [p, s, t, r].filter((x) => list.includes(x.id)).map((x) => x.slot).join();
  await db.query(`update private.provider_requests set state='canceled', finished_at=now() where generation_job_id=$1`, [g.job_id]);
  const afterAbandon = await ids(plus(1000));
  return mine(now0) === '' && mine(t1) === '3' && mine(t3) === '0,1,3' && mine(t7) === '0,1,2,3' && ![p, s, t, r].some((x) => afterAbandon.includes(x.id));
});
await check('overdue_generations : image 30 min, vidéo 60 min ; une génération terminée n’y figure jamais', async () => {
  const sp = await space();
  await fund(sp, 20);
  const img = await create(sp, { count: 1, credits: 1 });
  const vid = await create(sp, { count: 1, credits: 1, duration: 5 });
  const ids = async (min) => (await svc(`select job_id from public.overdue_generations($1::timestamptz,30,60)`, [plus(min * 60)])).map((x) => x.job_id);
  const at29 = await ids(29), at31 = await ids(31), at61 = await ids(61);
  await svc(`select * from public.cancel_generation($1,$2)`, [img.job_id, sp.ws]);
  const afterCancel = await ids(100);
  return !at29.includes(img.job_id) && at31.includes(img.job_id) && !at31.includes(vid.job_id) && at61.includes(vid.job_id)
    && !afterCancel.includes(img.job_id) && afterCancel.includes(vid.job_id);
});
await check('waiting_generations : au-delà de max_wait_seconds du routage, jusqu’à ce que la bascule soit proposée', async () => {
  const sp = await space();
  await fund(sp, 20);
  const g = await create(sp, { count: 1, credits: 1 });
  const ids = async (sec) => (await svc(`select job_id from public.waiting_generations($1::timestamptz)`, [plus(sec)])).map((x) => x.job_id);
  const early = await ids(59), late = await ids(61);
  await svc(`select public.offer_fallback($1)`, [g.job_id]);
  const offered = await ids(500);
  return !early.includes(g.job_id) && late.includes(g.job_id) && !offered.includes(g.job_id);
});
await check('attempts_of_job : lit les tentatives de son espace seulement (un autre espace n’en voit aucune)', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 2, credits: 2 });
  const mine = await svc(`select * from public.attempts_of_job($1,$2)`, [g.job_id, sp.ws]);
  const theirs = await svc(`select * from public.attempts_of_job($1,$2)`, [g.job_id, other.ws]);
  return mine.length === 2 && mine[0].workspace_id === sp.ws && theirs.length === 0;
});
await check('TR-DON-02 ménage après 7 jours : un visuel expiré est rendu une seule fois ; jamais un visuel utilisé ni non expiré', async () => {
  const sp = await space();
  const mk = async (expires, used = false) => (await one(
    `insert into public.visuals (workspace_id,kind,spec,scene_path,files_expire_at,used_in_campaign) values ($1,'image','{}',$2,$3,$4) returning id`,
    [sp.ws, `${sp.ws}/x/${randomUUID()}.png`, expires, used])).id;
  const expired = await mk(plus(-86400)), used = await mk(plus(-86400), true), fresh = await mk(plus(86400)), never = await mk(null);
  const first = await svc(`select * from public.claim_expired_visuals($1::timestamptz,100)`, [plus(0)]);
  const second = await svc(`select * from public.claim_expired_visuals($1::timestamptz,100)`, [plus(0)]);
  const mine = first.filter((r) => r.workspace_id === sp.ws).map((r) => r.visual_id);
  await svc(`select public.confirm_visuals_deleted($1::uuid[], $2::timestamptz)`, [mine, plus(0)]);
  const row = await one(`select files_deleted_at from public.visuals where id=$1`, [expired]);
  const usedRow = await one(`select files_deleted_at from public.visuals where id=$1`, [used]);
  void fresh; void never;
  return mine.length === 1 && mine[0] === expired && second.filter((r) => r.workspace_id === sp.ws).length === 0 && row.files_deleted_at !== null && usedRow.files_deleted_at === null;
});
await check('TR-DON-02 le ménage respecte la limite demandée', async () => {
  const sp = await space();
  for (let i = 0; i < 3; i++) await db.query(`insert into public.visuals (workspace_id,kind,spec,files_expire_at) values ($1,'image','{}',$2)`, [sp.ws, plus(-100)]);
  const r = await svc(`select * from public.claim_expired_visuals($1::timestamptz,2)`, [plus(0)]);
  const mineIds = r.filter((x) => x.workspace_id === sp.ws).map((x) => x.visual_id);
  await svc(`select public.confirm_visuals_deleted($1::uuid[], $2::timestamptz)`, [mineIds, plus(0)]);
  const left = (await one(`select count(*)::int n from public.visuals where workspace_id=$1 and files_deleted_at is null`, [sp.ws])).n;
  return r.length === 2 && left === 1;
});

// --- 11. Structure et reprise de données -----------------------------------------------------------------------------------
await check('RLS activée sur private.provider_requests, visuels et générations ; aucune politique d’écriture pour les membres', async () => {
  const rls = await q(`select relname, relrowsecurity r from pg_class where relname in ('provider_requests','generation_jobs','visuals') and relnamespace in ('public'::regnamespace,'private'::regnamespace)`);
  const writePolicies = await q(`select policyname from pg_policies where tablename in ('provider_requests','generation_jobs') and cmd in ('INSERT','UPDATE','DELETE','ALL')`);
  return rls.length === 3 && rls.every((x) => x.r) && writePolicies.length === 0;
});
await check('l’unicité (fournisseur, request_id) ne vaut que pour les identifiants posés : plusieurs tentatives sans identifiant coexistent', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 3, credits: 3 });
  const n = (await one(`select count(*)::int n from private.provider_requests where generation_job_id=$1 and request_id is null`, [g.job_id])).n;
  return n === 3;
});
await check('la migration refuse de s’appliquer si private.provider_requests contient déjà des lignes (reprise à décider)', async () => {
  const old = await bootstrap('0025');
  const owner = randomUUID();
  await old.query(`insert into auth.users (id,email) values ($1,'x@test.cm')`, [owner]);
  const ws = (await old.query(`select id from public.workspaces where owner_id=$1`, [owner])).rows[0].id;
  await old.exec(`insert into public.media_models (id, provider_code, endpoint, capabilities, display_name) values ('fal:img-a','fal','e','{image}','A')`);
  const jobId = (await old.query(`insert into public.generation_jobs (workspace_id,capability,model_id,level,credits_reserved) values ($1,'x','fal:img-a','standard',0) returning id`, [ws])).rows[0].id;
  await old.query(`insert into private.provider_requests (provider_code, request_id, generation_job_id) values ('fal','abc',$1)`, [jobId]);
  const sql = readFileSync(join(migDir, '0025_generations.sql'), 'utf8');
  const refusedOld = await old.exec(sql).then(() => false, (e) => /contient des lignes/.test(e.message));
  return refusedOld;
});
await check('la migration s’applique sur des générations existantes : ledger_key reprend l’identifiant de la génération', async () => {
  const old = await bootstrap('0025');
  const owner = randomUUID();
  await old.query(`insert into auth.users (id,email) values ($1,'y@test.cm')`, [owner]);
  const ws = (await old.query(`select id from public.workspaces where owner_id=$1`, [owner])).rows[0].id;
  await old.exec(`insert into public.media_models (id, provider_code, endpoint, capabilities, display_name) values ('fal:img-a','fal','e','{image}','A')`);
  const jobId = (await old.query(`insert into public.generation_jobs (workspace_id,capability,model_id,level,credits_reserved) values ($1,'x','fal:img-a','standard',0) returning id`, [ws])).rows[0].id;
  await old.exec(readFileSync(join(migDir, '0025_generations.sql'), 'utf8'));
  const row = (await old.query(`select ledger_key, idempotency_key from public.generation_jobs where id=$1`, [jobId])).rows[0];
  return row.ledger_key === jobId && row.idempotency_key === null;
});

// --- 12. Réserves du contrôleur (PR 140) ---------------------------------------------------------------------------------
const committed = async (provider) => Number((await one(`select committed_usd c from public.provider_budget_state() where provider_code=$1`, [provider])).c);
await check('RÉSERVE 1 l’estimation est calculée par la base (image × coût ; seconde × durée) et ignore toute valeur de l’appelant', async () => {
  const sp = await space();
  await fund(sp, 20);
  await setCost('fal:img-a', 0.02);
  const c0 = await committed('fal');
  await create(sp, { count: 3, credits: 3, attempts: JSON.stringify([0, 1, 2].map((slot) => ({ slot, est_cost_usd: 999 }))) });
  const c1 = await committed('fal');
  const video = (duration) => svc(`select * from public.create_generation($1,$2,$3,'c5_image_to_video','fal:vid-d','standard',1,1,$4::jsonb,'{}'::jsonb,null,$5)`, [sp.ws, sp.owner, randomUUID(), attemptsJson(1), duration]).then((r) => r[0]);
  const g = await video(5);
  const c2 = await committed('fal');
  const noDuration = await video(null).then(() => false, (e) => /durée/i.test(e.message));
  await resetBudget();
  return near(c1 - c0, 0.06) && near(c2 - c1, 0.5) && g.outcome === 'created' && noDuration;
});
await check('RÉSERVE 1 la bascule calcule aussi son estimation depuis le niveau du job', async () => {
  const sp = await space();
  await fund(sp, 20);
  const g = await create(sp, { count: 2, credits: 2 });
  const c0 = await committed('higgsfield');
  await setCost('higgsfield:img-b', 0.03);
  const r = await fallback(sp, g.job_id, { credits: 4, count: 2 });
  const c1 = await committed('higgsfield');
  await resetBudget();
  return r.outcome === 'accepted' && near(c1 - c0, 0.06);
});
await check('RÉSERVE 2 la bascule exige fallback_offered : sinon not_offered, rien ne change ; après la proposition, acceptée', async () => {
  const sp = await space();
  await fund(sp, 20);
  const g = await create(sp, { count: 1, credits: 1 });
  const before = await balance(sp);
  const no = await fallback(sp, g.job_id, { credits: 2, count: 1, offer: false });
  const same = (await balance(sp)) === before && (await job(g.job_id)).fallback_accepted === false;
  const yes = await fallback(sp, g.job_id, { credits: 2, count: 1 });
  return no.outcome === 'not_offered' && no.ledger_key === null && same && yes.outcome === 'accepted';
});
await check('RÉSERVE 3 abandon et overdue ne touchent jamais une génération dont un résultat est reçu (collecte en cours)', async () => {
  const sp = await space();
  await fund(sp, 20);
  const g = await create(sp, { count: 1, credits: 1 });
  await claimAndSend(g.job_id);
  const [a] = await attempts(g.job_id);
  await svc(`select public.store_attempt_result($1,'{"x":1}'::jsonb)`, [a.id]);
  await db.query(`update public.generation_jobs set queued_at = now() - interval '5 hours' where id=$1`, [g.job_id]);
  const listed = async () => (await svc(`select job_id from public.overdue_generations($1::timestamptz,30,60)`, [plus(0)])).map((x) => x.job_id).includes(g.job_id);
  const early = await listed();
  const r = (await svc(`select * from public.abandon_generation($1,$2)`, [g.job_id, sp.ws]))[0];
  const intact = (await job(g.job_id)).status === 'running' && (await states(g.job_id))[0] === 'result_received' && (await balance(sp)) === 19;
  // la collecte finit : la génération se termine normalement
  await finish(a.id, 'delivered', 0.01, [vis(sp, g.job_id, 0)]);
  const f = await finalize(g.job_id);
  return early === false && r.outcome === 'collecting' && intact && f.job_status === 'completed';
});
await check('RÉSERVE 3 filet : un résultat reçu depuis plus d’une heure n’empêche plus l’abandon (aucun état ne reste bloqué)', async () => {
  const sp = await space();
  await fund(sp, 20);
  const g = await create(sp, { count: 1, credits: 1 });
  await claimAndSend(g.job_id);
  const [a] = await attempts(g.job_id);
  await svc(`select public.store_attempt_result($1,'{"x":1}'::jsonb)`, [a.id]);
  await db.query(`update private.provider_requests set result_at = now() - interval '2 hours' where id=$1`, [a.id]);
  await db.query(`update public.generation_jobs set queued_at = now() - interval '5 hours' where id=$1`, [g.job_id]);
  const listed = (await svc(`select job_id from public.overdue_generations(now(),30,60)`)).map((x) => x.job_id).includes(g.job_id);
  const r = (await svc(`select * from public.abandon_generation($1,$2)`, [g.job_id, sp.ws]))[0];
  return listed && r.outcome === 'abandoned' && r.job_status === 'failed' && (await balance(sp)) === 20;
});
for (const [label, path] of [['..', 'WS/x/../../y/0.png'], ['.', 'WS/./0.png'], ['segment vide', 'WS//0.png'], ['antislash', 'WS/x\\0.png'], ['barre finale', 'WS/x/']]) {
  await check(`RÉSERVE 4 chemin de visuel refusé : ${label}`, async () => {
    const sp = await space();
    await fund(sp, 5);
    const g = await create(sp, { count: 1, credits: 1 });
    await claimAndSend(g.job_id);
    const [a] = await attempts(g.job_id);
    return finish(a.id, 'delivered', 0.01, [vis(sp, g.job_id, 0, { path: path.replace('WS', sp.ws) })]).then(() => false, (e) => /Visuel invalide/.test(e.message));
  });
}
await check('RÉSERVE 5 crédits >= nombre de visuels : création et bascule refusées (22023), rien d’écrit', async () => {
  const sp = await space();
  await fund(sp, 20);
  const c = await create(sp, { count: 3, credits: 2 }).then(() => false, (e) => /Crédits/.test(e.message));
  const g = await create(sp, { count: 3, credits: 3 });
  const f = await fallback(sp, g.job_id, { credits: 2, count: 3 }).then(() => false, (e) => /Crédits/.test(e.message));
  return c && f && (await balance(sp)) === 17 && (await job(g.job_id)).fallback_accepted === false;
});
await check('RÉSERVE 6 modèle non actif ou sans la capacité demandée : unavailable (création et bascule) ; l’envoi ne change pas', async () => {
  const sp = await space();
  await fund(sp, 30);
  await db.query(`update public.media_models set status='testing' where id='fal:img-c'`);
  const testing = await create(sp, { count: 1, credits: 1, model: 'fal:img-c' });
  await db.query(`update public.media_models set status='active' where id='fal:img-c'`);
  const wrongCap = await create(sp, { count: 1, credits: 1, model: 'fal:vid-d', duration: 5 }).then((r) => r.outcome, () => 'err');
  const wrongCapOk = await svc(`select * from public.create_generation($1,$2,$3,'c1_text_to_image','fal:vid-d','standard',1,1,$4::jsonb,'{}'::jsonb,null,5)`, [sp.ws, sp.owner, randomUUID(), attemptsJson(1)]).then((r) => r[0].outcome);
  const g = await create(sp, { count: 1, credits: 1 });
  await db.query(`update public.media_models set status='disabled' where id='higgsfield:img-b'`);
  const fb = await fallback(sp, g.job_id, { credits: 2, count: 1 });
  await db.query(`update public.media_models set status='disabled' where id='fal:img-a'`);
  const [a] = await attempts(g.job_id);
  const claimed = (await svc(`select public.claim_attempt($1) c`, [a.id]))[0].c;
  await db.query(`update public.media_models set status='active'`);
  void wrongCap;
  return testing.outcome === 'unavailable' && wrongCapOk === 'unavailable' && fb.outcome === 'unavailable' && claimed === true && (await balance(sp)) === 29;
});
await check('RÉSERVE 7 un petit coût ne disparaît plus : 0,000123 $ conservé dans provider_usage', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  await claimAndSend(g.job_id);
  const u0 = await usage('fal');
  await finish((await attempts(g.job_id))[0].id, 'failed', 0.000123);
  const u1 = await usage('fal');
  return near(Number(u1.s) - Number(u0.s), 0.000123);
});
await check('RÉSERVE 8 le délai d’abandon repart de la bascule (fallback_accepted_at) ; la génération n’est plus listée avant', async () => {
  const sp = await space();
  await fund(sp, 20);
  const g = await create(sp, { count: 1, credits: 1 });
  await db.query(`update public.generation_jobs set queued_at = now() - interval '2 hours' where id=$1`, [g.job_id]);
  const listed = async (at) => (await svc(`select job_id from public.overdue_generations($1::timestamptz,30,60)`, [at])).map((x) => x.job_id).includes(g.job_id);
  const before = await listed(plus(0));
  const r = await fallback(sp, g.job_id, { credits: 2, count: 1 });
  const j = await job(g.job_id);
  const justAfter = await listed(plus(0));
  const later = await listed(plus(31 * 60));
  return before && r.outcome === 'accepted' && j.fallback_accepted_at !== null && !justAfter && later;
});
await check('RÉSERVE 9 ménage : réservation temporaire, reprise si la suppression échoue, définitif après confirmation', async () => {
  const sp = await space();
  const id = (await one(`insert into public.visuals (workspace_id,kind,spec,scene_path,files_expire_at) values ($1,'image','{}',$2,$3) returning id`, [sp.ws, `${sp.ws}/x/a.png`, plus(-100)])).id;
  const mineOf = (rows) => rows.filter((r) => r.workspace_id === sp.ws).length;
  const c1 = mineOf(await svc(`select * from public.claim_expired_visuals($1::timestamptz,100)`, [plus(0)]));
  const c2 = mineOf(await svc(`select * from public.claim_expired_visuals($1::timestamptz,100)`, [plus(10)]));      // réservation encore valide
  const c3 = mineOf(await svc(`select * from public.claim_expired_visuals($1::timestamptz,100)`, [plus(2 * 3600)])); // la suppression n'a pas été confirmée : reprise
  const notYet = (await one(`select files_deleted_at d from public.visuals where id=$1`, [id])).d === null;
  const n = (await svc(`select public.confirm_visuals_deleted($1::uuid[], $2::timestamptz) n`, [[id], plus(2 * 3600)]))[0].n;
  const n2 = (await svc(`select public.confirm_visuals_deleted($1::uuid[], $2::timestamptz) n`, [[id], plus(2 * 3600)]))[0].n;
  const c4 = mineOf(await svc(`select * from public.claim_expired_visuals($1::timestamptz,100)`, [plus(9 * 3600)]));
  return c1 === 1 && c2 === 0 && c3 === 1 && notYet && n === 1 && n2 === 0 && c4 === 0;
});
await check('RÉSERVE 9 confirm_visuals_deleted ne marque jamais un visuel utilisé ni non réservé', async () => {
  const sp = await space();
  const mk = async (used) => (await one(`insert into public.visuals (workspace_id,kind,spec,files_expire_at,used_in_campaign) values ($1,'image','{}',$2,$3) returning id`, [sp.ws, plus(-100), used])).id;
  const unclaimed = await mk(false), used = await mk(true);
  const n = (await svc(`select public.confirm_visuals_deleted($1::uuid[], $2::timestamptz) n`, [[unclaimed, used], plus(0)]))[0].n;
  return n === 0;
});
await check('RÉSERVE 10 coût estimé d’une tentative abandonnée : lisible (unconfirmed_usd), hors dépensé confirmé et hors engagé', async () => {
  const sp = await space();
  await fund(sp, 20);
  await setCost('fal:img-a', 0.05);
  const st = async () => one(`select spent_usd s, committed_usd c, unconfirmed_usd u from public.provider_budget_state() where provider_code='fal'`);
  const g = await create(sp, { count: 2, credits: 2 });
  await claimAndSend(g.job_id);
  const s0 = await st();
  await svc(`select * from public.abandon_generation($1,$2)`, [g.job_id, sp.ws]);
  const s1 = await st();
  // une tentative jamais envoyée et annulée ne compte pas
  const h = await create(sp, { count: 1, credits: 1 });
  await svc(`select * from public.cancel_generation($1,$2)`, [h.job_id, sp.ws]);
  const s2 = await st();
  await resetBudget();
  return near(Number(s1.u) - Number(s0.u), 0.1) && near(Number(s1.s), Number(s0.s)) && near(Number(s0.c) - Number(s1.c), 0.1) && near(Number(s2.u), Number(s1.u));
});

// --- 13. Migration 0026 : demande, recherche de tentative, position dans la file -----------------------------------------
await check('0026 la demande est écrite avec la génération (même transaction) ; une seule signature de create_generation', async () => {
  const sp = await space();
  await fund(sp, 5);
  const req = { answers: [{ id: 'a', value: 'x' }], reference_paths: [`${sp.ws}/r.png`], format: '4:5' };
  const g = await create(sp, { count: 1, credits: 1, request: req });
  const n = (await one(`select count(*)::int n from pg_proc p join pg_namespace s on s.oid=p.pronamespace where s.nspname in ('public','private') and p.proname='create_generation'`)).n;
  const saved = (await job(g.job_id)).request;
  return saved.format === '4:5' && saved.answers[0].value === 'x' && saved.reference_paths[0] === req.reference_paths[0] && n === 2;
});
await check('0026 refus : demande qui n’est pas un objet ou trop grosse (22023), rien n’est réservé', async () => {
  const sp = await space();
  await fund(sp, 5);
  const notObject = await create(sp, { count: 1, credits: 1, request: [1] }).then(() => false, (e) => /Demande invalide/.test(e.message));
  const big = await create(sp, { count: 1, credits: 1, request: { x: 'a'.repeat(21000) } }).then(() => false, (e) => /Demande invalide/.test(e.message));
  return notObject && big && (await balance(sp)) === 5;
});
await check('0026 la demande est lisible par un membre, pas par un autre espace', async () => {
  const sp = await space(), other = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1, request: { format: '1:1' } });
  const mine = await as('authenticated', sp.viewer, (tx) => tx.query(`select request from public.generation_jobs where id=$1`, [g.job_id]));
  const theirs = await as('authenticated', other.owner, (tx) => tx.query(`select request from public.generation_jobs where id=$1`, [g.job_id]));
  return mine.rows[0].request.format === '1:1' && theirs.rows.length === 0;
});
await check('0026 find_attempt_by_id et find_attempt_by_request : tentative, job, espace, fournisseur, état, request_id ; inconnu = aucune ligne', async () => {
  const sp = await space();
  await fund(sp, 5);
  const g = await create(sp, { count: 1, credits: 1 });
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]); await svc(`select public.mark_attempt_sent($1,'find-1')`, [a.id]);
  const byId = (await svc(`select * from public.find_attempt_by_id($1)`, [a.id]))[0];
  const byReq = (await svc(`select * from public.find_attempt_by_request('fal','find-1')`))[0];
  const none1 = await svc(`select * from public.find_attempt_by_id($1)`, [randomUUID()]);
  const none2 = await svc(`select * from public.find_attempt_by_request('higgsfield','find-1')`);
  return byId.attempt_id === a.id && byId.job_id === g.job_id && byId.workspace_id === sp.ws && byId.provider_code === 'fal' && byId.state === 'sent' && byId.request_id === 'find-1'
    && byReq.attempt_id === a.id && none1.length === 0 && none2.length === 0;
});
await check('0026 position dans la file : écrite sans changer le statut, refusée hors file, remise à null au départ, à la fin et à la bascule', async () => {
  const sp = await space();
  await fund(sp, 30);
  const setPos = (id, p) => svc(`select public.set_queue_position($1,$2) r`, [id, p]).then((r) => r[0].r);
  const g = await create(sp, { count: 1, credits: 1 });
  const ok = await setPos(g.job_id, 3);
  const j1 = await job(g.job_id);
  const negative = await setPos(g.job_id, -1).then(() => false, (e) => /invalide/i.test(e.message));
  // départ
  const [a] = await attempts(g.job_id);
  await svc(`select public.claim_attempt($1)`, [a.id]); await svc(`select public.mark_attempt_sent($1,'q-1')`, [a.id]);
  await svc(`select public.mark_generation_running($1)`, [a.id]);
  const j2 = await job(g.job_id);
  const refusedRunning = await setPos(g.job_id, 2);
  // fin
  const h = await create(sp, { count: 1, credits: 1 });
  await setPos(h.job_id, 4);
  await svc(`select * from public.cancel_generation($1,$2)`, [h.job_id, sp.ws]);
  const j3 = await job(h.job_id);
  // bascule
  const k = await create(sp, { count: 1, credits: 1 });
  await setPos(k.job_id, 5);
  await fallback(sp, k.job_id, { credits: 2, count: 1 });
  const j4 = await job(k.job_id);
  const unknown = await setPos(randomUUID(), 1);
  return ok && j1.queue_position === 3 && j1.status === 'queued' && negative && j2.queue_position === null && j2.status === 'running' && refusedRunning === false
    && j3.queue_position === null && j3.status === 'canceled' && j4.queue_position === null && unknown === false;
});
await check('0026 refus : un membre ne peut pas appeler les nouvelles fonctions (permission denied)', async () => {
  const sp = await space();
  return as('authenticated', sp.owner, (tx) => tx.query(`select * from public.find_attempt_by_id($1)`, [randomUUID()])).then(...refused(/permission denied/i));
});

console.log(results.join('\n'));
console.log(`\n${pass} réussis, ${fail} échoués`);
process.exit(fail === 0 ? 0 : 1);
