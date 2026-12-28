// Tests de la migration 0035 : le client choisit les Pages et les membres qu'il garde quand sa nouvelle formule en permet moins — PGlite.
// Décisions de la personne (28/12/2026) : le client choisit, jamais Pubeka ; le choix se fait avant de payer et s'applique à la
// confirmation ; jamais plus de Pages ni de membres que la formule n'en permet ; un paiement réussi n'échoue jamais à cause d'un choix périmé.
// PGlite n'a qu'UNE connexion : les courses réelles sont prouvées sur la vraie base (apps/web/server/db/pages-plan-choice-concurrency.int.test.ts).
// Usage : node supabase/tests/pages-plan-choice.test.mjs <dossier contenant node_modules/@electric-sql/pglite>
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

// ---- replace_active_pages ------------------------------------------------------------------------------------------------
await check('EC-PAGE-01 : replace_active_pages remplace la liste d’un coup et rend les Pages désactivées', async () => {
  const sp = await ended('pro');
  const r = await replace(sp.ws, [sp.p[1], sp.p[3]], 3);
  return same(r.map((x) => x.deactivated_page_id), [sp.p[0], sp.p[2]]) && same(await activeIds(sp.ws), [sp.p[1], sp.p[3]]);
});
await check('EC-PAGE-02 : au-dessus du maximum → erreur, aucune Page ne change', async () => {
  const sp = await ended('pro');
  const before = await activeIds(sp.ws);
  const bad = await fails(() => replace(sp.ws, [sp.p[0], sp.p[1]], 1), /22023|Trop de Pages/);
  return bad && same(await activeIds(sp.ws), before);
});
await check('EC-PAGE-03 : Page inconnue ou d’un autre espace → erreur P0002, rien ne change', async () => {
  const sp = await ended('pro');
  const other = await space();
  const foreign = await page(other.ws, true);
  const before = await activeIds(sp.ws);
  const a = await fails(() => replace(sp.ws, [sp.p[0], randomUUID()], 3), /P0002|introuvable/);
  const b = await fails(() => replace(sp.ws, [sp.p[0], foreign], 3), /P0002|introuvable/);
  return a && b && same(await activeIds(sp.ws), before) && same(await activeIds(other.ws), [foreign]);
});
await check('EC-PAGE-04 : espace inconnu → erreur ; doublons comptés une fois ; rejouer la même liste ne désactive rien', async () => {
  const sp = await ended('pro');
  const noWs = await fails(() => replace(randomUUID(), [], 3), /P0002|introuvable/);
  const r1 = await replace(sp.ws, [sp.p[0], sp.p[0]], 1);
  const r2 = await replace(sp.ws, [sp.p[0]], 1);
  return noWs && r1.length === 2 && r2.length === 0 && same(await activeIds(sp.ws), [sp.p[0]]);
});
await check('EC-PAGE-05 : droits — ni anon ni authenticated ne peuvent appeler replace_active_pages (public et private)', async () => {
  const sp = await ended('pro');
  const calls = [`select * from public.replace_active_pages($1,$2::uuid[],3)`, `select * from private.replace_active_pages($1,$2::uuid[],3)`];
  for (const role of ['anon', 'authenticated']) for (const c of calls) {
    if (!(await denied(() => as(role, sp.owner, (tx) => tx.query(c, [sp.ws, [sp.p[0]]]))))) return false;
  }
  return true;
});

// ---- choix enregistré sur le paiement ----------------------------------------------------------------------------------
await check('EC-PAGE-06 : reserve_checkout enregistre le choix de Pages trié et sans doublon ; sans choix la colonne reste vide', async () => {
  const sp = await ended('pro');
  const a = await reserve(sp.ws, 'subscription', 'pro', 12000, AT, { pages: [sp.p[2], sp.p[0], sp.p[0]] });
  const row = await one(`select keep_page_ids from public.payments where id=$1`, [a.payment_id]);
  const sp2 = await ended('pro');
  const b = await reserve(sp2.ws, 'subscription', 'starter', 5000, AT);
  const row2 = await one(`select keep_page_ids, keep_member_ids from public.payments where id=$1`, [b.payment_id]);
  return a.outcome === 'created' && same(row.keep_page_ids, [sp.p[0], sp.p[2]]) && row.keep_page_ids.length === 2
    && row2.keep_page_ids === null && row2.keep_member_ids === null;
});
await check('EC-PAGE-07 : choix de Pages refusé (invalid_pages) : autre espace, trop pour la formule, liste vide, inconnue, autre objet', async () => {
  const sp = await ended('pro');
  const other = await space();
  const foreign = await page(other.ws, true);
  const bad = [[sp.p[0], sp.p[1]], [foreign], [], [randomUUID()]];
  const out = [];
  for (const pages of bad) out.push(await reserve(sp.ws, 'subscription', 'starter', 5000, AT, { pages }));
  const c = await reserve(sp.ws, 'credits', null, 5000, AT, { qty: 5, pages: [sp.p[0]] });
  const n = Number((await one(`select count(*) n from public.payments where workspace_id=$1`, [sp.ws])).n);
  return out.every((x) => x.outcome === 'refused' && x.reason === 'invalid_pages') && c.reason === 'invalid_pages' && n === 0;
});
await check('EC-PAGE-08 : même clé avec un autre choix → key_conflict ; même demande avec un autre choix → à remplacer, l’ancien choix reste', async () => {
  const sp = await ended('pro');
  const key = randomUUID();
  const a = await reserve(sp.ws, 'subscription', 'starter', 5000, AT, { pages: [sp.p[0]], key });
  const again = await reserve(sp.ws, 'subscription', 'starter', 5000, AT, { pages: [sp.p[0]], key });
  const conflict = await reserve(sp.ws, 'subscription', 'starter', 5000, AT, { pages: [sp.p[1]], key });
  const other = await reserve(sp.ws, 'subscription', 'starter', 5000, AT, { pages: [sp.p[1]] });
  const row = await one(`select keep_page_ids from public.payments where id=$1`, [a.payment_id]);
  return a.outcome === 'created' && again.outcome === 'existing' && conflict.reason === 'key_conflict' && other.outcome === 'replace' && same(row.keep_page_ids, [sp.p[0]]);
});
await check('EC-PAGE-09 : le navigateur ne lit ni n’écrit les choix (authenticated : lecture et écriture refusées sur les nouvelles colonnes)', async () => {
  const sp = await ended('pro', 1);
  const id = await pending(sp.ws, 'subscription', 'starter', 5000, AT, { pages: [sp.p[0]], members: [] });
  const cols = ['keep_page_ids', 'keep_member_ids', 'pages_outcome', 'members_outcome', 'deactivated_page_ids', 'removed_member_ids'];
  for (const c of cols) {
    if (!(await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`select ${c} from public.payments where id=$1`, [id]))))) return false;
  }
  const write = await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`update public.payments set keep_page_ids = '{}' where id=$1`, [id])));
  const fine = await as('authenticated', sp.owner, (tx) => tx.query(`select id, amount_xaf from public.payments where id=$1`, [id]));
  return write && fine.rows.length === 1;
});

// ---- confirm_payment : Pages ---------------------------------------------------------------------------------------------
await check('EC-PAGE-10 : Pro → Starter, 3 Pages actives : le choix est appliqué à la confirmation, les autres sont désactivées et listées', async () => {
  const sp = await ended('pro');
  const id = await pending(sp.ws, 'subscription', 'starter', 5000, AT, { pages: [sp.p[1]] });
  const r = await confirm(id, 5000, AT);
  return r.outcome === 'applied' && r.pages_status === 'applied' && same(r.pages_deactivated, [sp.p[0], sp.p[2]]) && same(await activeIds(sp.ws), [sp.p[1]]);
});
await check('EC-PAGE-11 : rejeu de la confirmation : aucun second effet, la liste des Pages désactivées est rendue de nouveau', async () => {
  const sp = await ended('pro');
  const id = await pending(sp.ws, 'subscription', 'starter', 5000, AT, { pages: [sp.p[1]] });
  await confirm(id, 5000, AT);
  await db.query(`update public.pages set active = true where id = $1`, [sp.p[0]]);   // le client rechoisit entre-temps : le rejeu n'y touche pas
  const r = await confirm(id, 5000, T('2027-01-07T10:05:00Z'));
  return r.outcome === 'already_succeeded' && r.changed === false && r.pages_status === 'applied' && same(r.pages_deactivated, [sp.p[0], sp.p[2]])
    && same(await activeIds(sp.ws), [sp.p[0], sp.p[1]]);
});
await check('EC-PAGE-12 : trop de Pages et aucun choix : rien ne change, le paiement réussit, le résultat le signale (choice_missing)', async () => {
  const sp = await ended('pro');
  const id = await pending(sp.ws, 'subscription', 'starter', 5000, AT);
  const r = await confirm(id, 5000, AT);
  const p = await one(`select status, pages_outcome from public.payments where id=$1`, [id]);
  const again = await confirm(id, 5000, AT);
  return r.outcome === 'applied' && r.pages_status === 'choice_missing' && r.pages_deactivated.length === 0 && p.status === 'succeeded'
    && p.pages_outcome === 'choice_missing' && again.pages_status === 'choice_missing' && (await activeIds(sp.ws)).length === 3;
});
await check('EC-PAGE-13 : une Page choisie a disparu : le paiement réussit et on garde celles qui restent ; toutes disparues → rien ne change', async () => {
  const sp = await ended('business');
  const id = await pending(sp.ws, 'subscription', 'starter', 5000, AT, { pages: [sp.p[0]] });
  await db.query(`delete from public.pages where id=$1`, [sp.p[0]]);
  const r = await confirm(id, 5000, AT);
  const ok = r.outcome === 'applied' && r.pages_status === 'choice_missing' && same(await activeIds(sp.ws), [sp.p[1], sp.p[2]]);
  const sp2 = await ended('business');
  await db.query(`update public.pages set active = true where id = $1`, [sp2.p[3]]);
  await db.query(`update public.plans set max_pages = 2 where code = 'pro'`);
  const id2 = await pending(sp2.ws, 'subscription', 'pro', 12000, AT, { pages: [sp2.p[0], sp2.p[1]] });
  await db.query(`delete from public.pages where id=$1`, [sp2.p[0]]);
  const r2 = await confirm(id2, 12000, AT);
  await db.query(`update public.plans set max_pages = 3 where code = 'pro'`);
  return ok && r2.outcome === 'applied' && r2.pages_status === 'applied' && same(r2.pages_deactivated, [sp2.p[2], sp2.p[3]]) && same(await activeIds(sp2.ws), [sp2.p[1]]);
});
await check('EC-PAGE-14 : Pages dans la limite de la formule payée : rien à désactiver (not_needed), même avec un choix', async () => {
  const sp = await ended('pro');
  const id = await pending(sp.ws, 'subscription', 'pro', 12000, AT, { pages: [sp.p[1]] });
  const r = await confirm(id, 12000, AT);
  return r.outcome === 'applied' && r.pages_status === 'not_needed' && r.pages_deactivated.length === 0 && (await activeIds(sp.ws)).length === 3;
});
await check('EC-PAGE-15 : une montée (upgrade) ne touche à aucune Page ni aucun membre', async () => {
  const sp = await space();
  await sub(sp.ws, 'starter', '2027-01-06T00:00:00Z', '2027-02-06T00:00:00Z');
  const p = [await page(sp.ws, true), await page(sp.ws, false)];
  const id = await pending(sp.ws, 'upgrade', 'pro', 7000, T('2027-01-10T10:00:00Z'));
  const r = await confirm(id, 7000, T('2027-01-10T10:00:00Z'));
  return r.outcome === 'applied' && r.effect === 'upgraded' && r.pages_status === 'not_needed' && r.members_status === 'not_needed' && same(await activeIds(sp.ws), [p[0]]);
});
await check('EC-PAGE-16 : paiement en revue manuelle (montant relu faux) : ni Page ni membre ne change', async () => {
  const sp = await ended('pro', 1);
  const id = await pending(sp.ws, 'subscription', 'starter', 5000, AT, { pages: [sp.p[1]], members: [] });
  const r = await svc(`select * from public.confirm_payment($1,$2,4000,'XAF',4000,$3,'ADD_ON','mtn')`, [id, `tx_${randomUUID()}`, AT]).then((x) => x[0]);
  return r.outcome === 'manual' && r.pages_status === 'not_needed' && r.members_status === 'not_needed' && (await activeIds(sp.ws)).length === 3 && (await memberIds(sp.ws)).length === 2;
});
await check('EC-PAGE-17 : paiement de crédits : ni Page ni membre ne change', async () => {
  const sp = await ended('pro', 1);
  await sub(sp.ws, 'pro', '2027-01-07T00:00:00Z', '2027-02-07T00:00:00Z');
  const id = await pending(sp.ws, 'credits', null, 3000, T('2027-01-08T10:00:00Z'), { qty: 3 });
  const r = await confirm(id, 3000, T('2027-01-08T10:00:00Z'));
  return r.outcome === 'applied' && r.effect === 'credits_purchased' && r.pages_status === 'not_needed' && (await activeIds(sp.ws)).length === 3 && (await memberIds(sp.ws)).length === 2;
});
await check('EC-PAGE-18 : essai = formule Starter = 1 Page (table plans) ; le réglage d’essai ne porte aucune limite de Pages', async () => {
  const sp = await space();
  const r = await svc(`select public.start_trial($1,$2,$3::timestamptz) r`, [sp.ws, sp.owner, T('2027-01-03T10:00:00Z')]);
  const s = await one(`select s.plan_code, s.status, pl.max_pages, pl.max_members from public.subscriptions s join public.plans pl on pl.code=s.plan_code where s.workspace_id=$1`, [sp.ws]);
  const trial = await one(`select value from private.app_settings where key='trial'`);
  return r[0].r === 'started' && s.plan_code === 'starter' && s.status === 'trialing' && s.max_pages === 1 && s.max_members === 1
    && !('pages' in trial.value) && !('max_pages' in trial.value);
});

// ---- membres -----------------------------------------------------------------------------------------------------------------
await check('EC-TEAM-07 : reserve_checkout enregistre le choix de membres (sans doublon) ; liste vide permise (seul le propriétaire reste)', async () => {
  const sp = await ended('business', 3);
  const a = await reserve(sp.ws, 'subscription', 'pro', 12000, AT, { members: [sp.m[1], sp.m[1]] });
  const row = await one(`select keep_member_ids from public.payments where id=$1`, [a.payment_id]);
  const sp2 = await ended('pro', 1);
  const b = await reserve(sp2.ws, 'subscription', 'starter', 5000, AT, { members: [] });
  const row2 = await one(`select keep_member_ids from public.payments where id=$1`, [b.payment_id]);
  return a.outcome === 'created' && row.keep_member_ids.length === 1 && same(row.keep_member_ids, [sp.m[1]]) && b.outcome === 'created' && row2.keep_member_ids.length === 0;
});
await check('EC-TEAM-07 : choix de membres refusé (invalid_members) : non-membre, autre espace, trop pour la formule (propriétaire compris), autre objet', async () => {
  const sp = await ended('business', 3);
  const other = await space();
  const stranger = await addMember(other.ws, other.owner);
  const out = [];
  for (const members of [[randomUUID()], [stranger], [sp.m[0], sp.m[1]]]) out.push(await reserve(sp.ws, 'subscription', 'pro', 12000, AT, { members }));
  const c = await reserve(sp.ws, 'credits', null, 5000, AT, { qty: 5, members: [sp.m[0]] });
  const d = await reserve(sp.ws, 'subscription', 'pro', 12000, AT, { members: [sp.m[0]] });   // 1 + propriétaire = 2 = limite de Pro
  return out.every((x) => x.outcome === 'refused' && x.reason === 'invalid_members') && c.reason === 'invalid_members' && d.outcome === 'created';
});
await check('EC-TEAM-07 : Business → Pro (2 membres) : le propriétaire reste toujours, les autres ne gardent que le choix ; compte et notifications conservés', async () => {
  const sp = await ended('business', 3);
  await db.query(`insert into public.notifications (workspace_id, profile_id, type, title) values ($1,$2,'x','garde')`, [sp.ws, sp.m[2]]);
  const id = await pending(sp.ws, 'subscription', 'pro', 12000, AT, { members: [sp.m[1]] });
  const r = await confirm(id, 12000, AT);
  const profiles = Number((await one(`select count(*) n from public.profiles where id = any($1::uuid[])`, [sp.m])).n);
  const notifs = Number((await one(`select count(*) n from public.notifications where workspace_id=$1`, [sp.ws])).n);
  return r.outcome === 'applied' && r.members_status === 'applied' && same(r.members_removed, [sp.m[0], sp.m[2]])
    && same(await memberIds(sp.ws), [sp.owner, sp.m[1]]) && profiles === 3 && notifs === 1;
});
await check('EC-TEAM-07 : la propriété a été transférée entre-temps : le propriétaire AU MOMENT de la confirmation reste', async () => {
  const sp = await ended('business', 2);
  const id = await pending(sp.ws, 'subscription', 'pro', 12000, AT, { members: [sp.m[0]] });
  await svc(`select public.transfer_ownership($1,$2,$3)`, [sp.ws, sp.m[1], sp.owner]);
  const r = await confirm(id, 12000, AT);
  const left = await memberIds(sp.ws);
  return r.members_status === 'applied' && same(left, [sp.m[0], sp.m[1]]) && same(r.members_removed, [sp.owner]);
});
await check('EC-TEAM-07 : un membre choisi est parti entre-temps : le paiement réussit, on garde ceux qui restent ; tous partis → personne n’est retiré', async () => {
  await db.query(`update public.plans set max_members = 3 where code = 'pro'`);
  const sp = await ended('business', 4);
  const id = await pending(sp.ws, 'subscription', 'pro', 12000, AT, { members: [sp.m[0], sp.m[1]] });
  await db.query(`delete from public.workspace_members where workspace_id=$1 and profile_id=$2`, [sp.ws, sp.m[0]]);
  const r = await confirm(id, 12000, AT);
  const left = await memberIds(sp.ws);
  const sp2 = await ended('business', 4);
  const id2 = await pending(sp2.ws, 'subscription', 'pro', 12000, AT, { members: [sp2.m[0]] });
  await db.query(`delete from public.workspace_members where workspace_id=$1 and profile_id=$2`, [sp2.ws, sp2.m[0]]);
  const r2 = await confirm(id2, 12000, AT);
  await db.query(`update public.plans set max_members = 2 where code = 'pro'`);
  return r.outcome === 'applied' && r.members_status === 'applied' && same(left, [sp.owner, sp.m[1]]) && same(r.members_removed, [sp.m[2], sp.m[3]])
    && r2.outcome === 'applied' && r2.members_status === 'choice_missing' && (await memberIds(sp2.ws)).length === 4;
});
await check('EC-TEAM-07 : trop de membres et aucun choix : personne n’est retiré, le paiement réussit, le résultat le signale', async () => {
  const sp = await ended('business', 3);
  const id = await pending(sp.ws, 'subscription', 'pro', 12000, AT);
  const r = await confirm(id, 12000, AT);
  const p = await one(`select status, members_outcome from public.payments where id=$1`, [id]);
  return r.outcome === 'applied' && r.members_status === 'choice_missing' && r.members_removed.length === 0 && p.status === 'succeeded'
    && p.members_outcome === 'choice_missing' && (await memberIds(sp.ws)).length === 4;
});
await check('EC-TEAM-07 : rejeu de la confirmation : aucun second retrait, la liste des membres retirés est rendue de nouveau', async () => {
  const sp = await ended('business', 3);
  const id = await pending(sp.ws, 'subscription', 'pro', 12000, AT, { members: [sp.m[0]] });
  await confirm(id, 12000, AT);
  await db.query(`delete from public.workspace_members where workspace_id=$1 and profile_id=$2`, [sp.ws, sp.m[0]]);   // le gardé repart de lui-même
  const back = await addMember(sp.ws, sp.owner);   // un retiré, réinvité entre-temps
  const r = await confirm(id, 12000, T('2027-01-07T10:05:00Z'));
  return r.outcome === 'already_succeeded' && r.members_status === 'applied' && r.members_removed.length === 2 && (await memberIds(sp.ws)).includes(back)
    && (await memberIds(sp.ws)).length === 2;
});
await check('EC-TEAM-07 : une montée ne retire personne (Pro → Business)', async () => {
  const sp = await ended('pro', 1);
  const id = await pending(sp.ws, 'subscription', 'business', 25000, AT);
  const r = await confirm(id, 25000, AT);
  return r.outcome === 'applied' && r.members_status === 'not_needed' && (await memberIds(sp.ws)).length === 2 && r.members_removed.length === 0;
});
await check('EC-TEAM-07 : les Pages et les membres s’appliquent ensemble dans la même confirmation', async () => {
  const sp = await ended('pro', 1);
  const id = await pending(sp.ws, 'subscription', 'starter', 5000, AT, { pages: [sp.p[2]], members: [] });
  const r = await confirm(id, 5000, AT);
  return r.pages_status === 'applied' && r.members_status === 'applied' && same(await activeIds(sp.ws), [sp.p[2]]) && same(await memberIds(sp.ws), [sp.owner])
    && same(r.members_removed, sp.m);
});

// ---- invitations et limite de membres ----------------------------------------------------------------------------------
await check('EC-TEAM-07 : les invitations en attente ne sont pas des membres : la confirmation ne les compte ni ne les supprime', async () => {
  const sp = await ended('business', 3);
  for (let i = 0; i < 2; i++)
    await db.query(`insert into public.invitations (workspace_id,email,role,token_hash,expires_at) values ($1,$2,'viewer',$3,$4)`, [sp.ws, `inv${i}-${userN}@test.cm`, randomUUID(), T('2027-02-01T00:00:00Z')]);
  const id = await pending(sp.ws, 'subscription', 'pro', 12000, AT, { members: [sp.m[0]] });
  const r = await confirm(id, 12000, AT);
  const n = Number((await one(`select count(*) n from public.invitations where workspace_id=$1`, [sp.ws])).n);
  return r.members_status === 'applied' && n === 2;
});
await check('EC-TEAM-07 : une invitation acceptée après la baisse ne peut pas dépasser la limite (la base refuse l’ajout du membre)', async () => {
  const sp = await ended('business', 3);
  const id = await pending(sp.ws, 'subscription', 'pro', 12000, AT, { members: [sp.m[0]] });
  await confirm(id, 12000, AT);          // Pro : 2 membres, déjà 2
  const late = await user();
  const refused = await fails(() => db.query(`insert into public.workspace_members (workspace_id,profile_id,role) values ($1,$2,'viewer')`, [sp.ws, late]), /23514|Limite de membres/);
  await db.query(`delete from public.workspace_members where workspace_id=$1 and profile_id=$2`, [sp.ws, sp.m[0]]);
  const accepted = await db.query(`insert into public.workspace_members (workspace_id,profile_id,role) values ($1,$2,'viewer') returning profile_id`, [sp.ws, late]);
  return refused && accepted.rows.length === 1;
});
await check('EC-TEAM-07 : sans abonnement ni essai la base n’impose pas de limite de membres (cas des anciens tests, limite appliquée par l’API)', async () => {
  const sp = await space();
  await addMember(sp.ws, sp.owner);
  await addMember(sp.ws, sp.owner);
  return (await memberIds(sp.ws)).length === 3;
});
await check('EC-TEAM-07 : droits — la fonction de contrôle des membres n’est appelable par aucun client', async () => {
  const sp = await space();
  return denied(() => as('authenticated', sp.owner, (tx) => tx.query(`select private.enforce_member_limit()`)));
});

console.log(results.join('\n'));
console.log(`\n${pass} réussis, ${fail} échoués`);
process.exit(fail === 0 ? 0 : 1);
