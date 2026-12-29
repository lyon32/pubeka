// Tests de la migration 0036 : une Page perdue chez Meta (pages.lost_at) ne se choisit nulle part — PGlite.
// Décision de la personne (29/12/2026) : la Page reste affichée mais ne peut être activée, ni choisie avant un paiement ; un paiement
// réussi n'échoue jamais parce qu'une Page a été perdue entre le choix et la confirmation.
// Usage : node supabase/tests/pages-lost.test.mjs <dossier contenant node_modules/@electric-sql/pglite>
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
const fails = async (fn, re) => { try { await fn(); return false; } catch (e) { return re.test(e.message) || re.test(String(e.code)); } };
const denied = (fn) => fails(fn, /permission denied/i);
const iso = (d) => new Date(d).toISOString();


const T = (s) => new Date(s).toISOString();
let userN = 0;
async function user() {
  const id = randomUUID();
  userN += 1;
  await db.query(`insert into auth.users (id,email) values ($1,$2)`, [id, `pc${userN}@test.cm`]);
  return id;
}
async function space() {
  const owner = await user();
  const ws = (await one(`select id from public.workspaces where owner_id=$1`, [owner])).id;
  return { ws, owner };
}
const addMember = async (ws, owner, role = 'editor') => {
  const id = await user();
  await db.query(`insert into public.workspace_members (workspace_id,profile_id,role,invited_by) values ($1,$2,$3,$4)`, [ws, id, role, owner]);
  return id;
};
let pageN = 10000;
async function page(ws, active) {
  pageN += 1;
  return (await one(`insert into public.pages (workspace_id, meta_page_id, active) values ($1,$2,$3) returning id`, [ws, String(pageN), active])).id;
}
const activeIds = async (ws) => (await q(`select id from public.pages where workspace_id=$1 and active order by id`, [ws])).map((r) => r.id);
const memberIds = async (ws) => (await q(`select profile_id from public.workspace_members where workspace_id=$1`, [ws])).map((r) => r.profile_id);
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const replace = (ws, ids, max) => svc(`select * from public.replace_active_pages($1,$2::uuid[],$3)`, [ws, ids, max]);
const reserve = (ws, purpose, plan, amount, at, o = {}) =>
  svc(`select * from public.reserve_checkout($1,$2,$3,$4,$5,$6,$7,$8::uuid[],$9::uuid[])`,
    [ws, purpose, amount, o.key ?? randomUUID(), at, plan, o.qty ?? null, o.pages ?? null, o.members ?? null]).then((r) => r[0]);
async function pending(ws, purpose, plan, amount, at, o = {}) {
  const r = await reserve(ws, purpose, plan, amount, at, o);
  if (r.outcome !== 'created') throw new Error(`pas créée : ${r.outcome} ${r.reason}`);
  await svc(`select public.attach_checkout($1,$2,$3,$4)`, [r.payment_id, `cs_${randomUUID()}`, 'https://pay.example/c/x', T(new Date(at).getTime() + 3600e3)]);
  return r.payment_id;
}
const confirm = (id, amount, at) =>
  svc(`select * from public.confirm_payment($1,$2,$3,'XAF',$4,$5,'ADD_ON','mtn')`, [id, `tx_${randomUUID()}`, amount, amount, at]).then((r) => r[0]);
const sub = (ws, plan, start, end, status = 'active') =>
  db.query(`insert into public.subscriptions (workspace_id,plan_code,status,period_start,period_end) values ($1,$2,$3,$4,$5)`, [ws, plan, status, start, end]);
// Client dont la période de `plan` est finie : 3 Pages actives + 1 inactive, `n` membres de plus que le propriétaire.
async function ended(plan, extraMembers = 0) {
  const sp = await space();
  await sub(sp.ws, plan, '2026-12-06T00:00:00Z', '2027-01-06T00:00:00Z');
  sp.p = [await page(sp.ws, true), await page(sp.ws, true), await page(sp.ws, true), await page(sp.ws, false)];
  sp.m = [];
  for (let i = 0; i < extraMembers; i++) sp.m.push(await addMember(sp.ws, sp.owner));
  return sp;
}
const AT = T('2027-01-07T10:00:00Z');


const lose = (id) => db.query(`update public.pages set lost_at = now() where id = $1`, [id]);
const setActive = (ws, id, want, max) => svc(`select public.set_page_active($1,$2,$3,$4)`, [ws, id, want, max]).then((r) => r[0].set_page_active);

await check('EC-META-03 : lost_at existe, vide par défaut ; le client la lit mais ne peut ni l’écrire ni la poser', async () => {
  const sp = await space();
  const p = await page(sp.ws, true);
  const read = await as('authenticated', sp.owner, (tx) => tx.query(`select lost_at from public.pages where id=$1`, [p]));
  const write = await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`update public.pages set lost_at = now() where id=$1`, [p])));
  return read.rows.length === 1 && read.rows[0].lost_at === null && write;
});
await check('EC-META-03 : activer une Page perdue → \'lost\', rien ne change ; la désactiver reste permis', async () => {
  const sp = await space();
  const lost = await page(sp.ws, false);
  const kept = await page(sp.ws, true);
  await lose(lost);
  const a = await setActive(sp.ws, lost, true, 3);
  const b = await setActive(sp.ws, kept, false, 3);
  return a === 'lost' && b === 'ok' && same(await activeIds(sp.ws), []);
});
await check('EC-META-03 : replace_active_pages refuse une Page perdue (PL001), aucune Page ne change', async () => {
  const sp = await space();
  const a = await page(sp.ws, true);
  const lost = await page(sp.ws, false);
  await lose(lost);
  const bad = await fails(() => replace(sp.ws, [a, lost], 3), /PL001|perdue/);
  return bad && same(await activeIds(sp.ws), [a]);
});
await check('EC-META-03 : reserve_checkout refuse une Page perdue dans le choix (page_lost), aucun paiement créé', async () => {
  const sp = await ended('pro');
  await lose(sp.p[1]);
  const r = await reserve(sp.ws, 'subscription', 'starter', 5000, AT, { pages: [sp.p[1]] });
  const ok = await reserve(sp.ws, 'subscription', 'starter', 5000, AT, { pages: [sp.p[0]] });
  const n = Number((await one(`select count(*) n from public.payments where workspace_id=$1`, [sp.ws])).n);
  return r.outcome === 'refused' && r.reason === 'page_lost' && ok.outcome === 'created' && n === 1;
});
await check('EC-META-03 : baisse de formule, la Page choisie est perdue avant la confirmation → paiement réussi, choice_missing, personne ne choisit à la place', async () => {
  const sp = await ended('pro');
  const id = await pending(sp.ws, 'subscription', 'starter', 5000, AT, { pages: [sp.p[1]] });
  await lose(sp.p[1]);
  const r = await confirm(id, 5000, AT);
  const pay = await one(`select status from public.payments where id=$1`, [id]);
  return r.outcome === 'applied' && pay.status === 'succeeded' && r.pages_status === 'choice_missing' && same(r.pages_deactivated, []);
});
await check('EC-META-03 : 4 Pages actives, Pro (3) payée, une des 3 choisies est perdue → paiement réussi, les deux autres gardées', async () => {
  const sp = await ended('pro');
  await db.query(`update public.pages set active = true where id = $1`, [sp.p[3]]);
  const id = await pending(sp.ws, 'subscription', 'pro', 12000, AT, { pages: [sp.p[0], sp.p[1], sp.p[2]] });
  await lose(sp.p[0]);
  const r = await confirm(id, 12000, AT);
  const pay = await one(`select status from public.payments where id=$1`, [id]);
  return r.outcome === 'applied' && pay.status === 'succeeded' && r.pages_status === 'applied' && same(await activeIds(sp.ws), [sp.p[1], sp.p[2]]);
});
await check('EC-META-03 : une seule connexion Meta par espace — se reconnecter (même autre compte Facebook) remplace le jeton de la MÊME connexion', async () => {
  const sp = await space();
  const first = (await svc(`select public.upsert_meta_connection($1,'user','v1.k1.a.b.c','k1')`, [sp.ws]))[0].upsert_meta_connection;
  const second = (await svc(`select public.upsert_meta_connection($1,'user','v1.k1.d.e.f','k1')`, [sp.ws]))[0].upsert_meta_connection;
  const n = Number((await one(`select count(*) n from public.meta_connections where workspace_id=$1`, [sp.ws])).n);
  const tok = await one(`select sealed from private.meta_tokens where connection_id=$1`, [first]);
  return first === second && n === 1 && tok.sealed === 'v1.k1.d.e.f';
});
await check('EC-META-03 : les index du filtre par Page des campagnes existent', async () => {
  const rows = await q(`select indexname from pg_indexes where tablename = 'campaigns' and indexname in ('campaigns_page_created_idx','campaigns_draft_nopage_idx')`);
  return rows.length === 2;
});

console.log(results.join('\n'));
console.log(`\n${pass} réussis, ${fail} échoués`);
process.exit(fail === 0 ? 0 : 1);
