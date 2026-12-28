// Tests de la migration 0033 (S24) : crédits du mois, essai, quota de campagnes — PGlite.
// PGlite n'a qu'UNE connexion : ces tests prouvent les règles, les refus et les droits. Les courses réelles (deux connexions) sont
// prouvées sur la vraie base : apps/web/server/db/billing-credits-concurrency.int.test.ts.
// Usage : node supabase/tests/billing-credits.test.mjs <dossier contenant node_modules/@electric-sql/pglite>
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
const DAY = 86400000;

let userN = 0;
async function space() {
  const owner = randomUUID(), editor = randomUUID();
  userN += 2;
  await db.query(`insert into auth.users (id,email) values ($1,$3),($2,$4)`, [owner, editor, `o${userN}@test.cm`, `e${userN}@test.cm`]);
  const ws = (await one(`select id from public.workspaces where owner_id=$1`, [owner])).id;
  await db.query(`insert into public.workspace_members (workspace_id,profile_id,role,invited_by) values ($1,$2,'editor',$3)`, [ws, editor, owner]);
  return { ws, owner, editor };
}
const subscribe = (sp, { plan = 'pro', status = 'active', start, end, created = null }) =>
  db.query(
    `insert into public.subscriptions (workspace_id,plan_code,status,period_start,period_end,created_at)
     values ($1,$2,$3,$4::timestamptz,$5::timestamptz,coalesce($6::timestamptz, now()))`,
    [sp.ws, plan, status, start, end, created]);
const bal = async (ws) => {
  const out = { monthly: 0, bonus: 0, purchased: 0 };
  for (const r of await q(`select bucket, balance from public.credit_balances where workspace_id=$1`, [ws])) out[r.bucket] = r.balance;
  return out;
};
const ledger = (ws, kind) => q(`select * from public.credit_ledger where workspace_id=$1 and kind=$2 order by id`, [ws, kind]);
const settle = async (sp, at) => (await svc(`select * from public.settle_workspace_credits($1,$2::timestamptz)`, [sp.ws, at]))[0];
const month = async (a, at) => {
  const r = await one(`select month_start, month_end from private.billing_month($1::timestamptz,$2::timestamptz)`, [a, at]);
  return [iso(r.month_start), iso(r.month_end)];
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const campaign = async (sp) =>
  (await one(`insert into public.campaigns (workspace_id,name,created_by) values ($1,'C',$2) returning id`, [sp.ws, sp.owner])).id;
const hold = async (sp, c, at) => (await svc(`select * from public.hold_campaign_quota($1,$2,$3::timestamptz)`, [sp.ws, c, at]))[0];
const trial = async (sp, at, who = sp.owner, ws = sp.ws) => (await svc(`select public.start_trial($1,$2,$3::timestamptz) r`, [ws, who, at]))[0].r;

// =====================================================================================================================
// 1. Mois de facturation (EC-PAY-09)
// =====================================================================================================================
await check('EC-PAY-09 : un mois commencé un 31 finit le dernier jour (31/01 → 28/02 → 31/03 → 30/04), toujours depuis l’ancre', async () => {
  const a = '2027-01-31T10:30:15.123Z';
  return same(await month(a, '2027-02-10T00:00:00Z'), ['2027-01-31T10:30:15.123Z', '2027-02-28T10:30:15.123Z'])
    && same(await month(a, '2027-03-05T00:00:00Z'), ['2027-02-28T10:30:15.123Z', '2027-03-31T10:30:15.123Z'])
    && same(await month(a, '2027-04-15T00:00:00Z'), ['2027-03-31T10:30:15.123Z', '2027-04-30T10:30:15.123Z'])
    && same(await month(a, '2027-06-30T12:00:00Z'), ['2027-06-30T10:30:15.123Z', '2027-07-31T10:30:15.123Z']);
});
await check('EC-PAY-09 : année bissextile (31/01/2028 → 29/02/2028) et ancre du 30 ou du 29', async () => {
  return same(await month('2028-01-31T08:00:00Z', '2028-02-10T00:00:00Z'), ['2028-01-31T08:00:00.000Z', '2028-02-29T08:00:00.000Z'])
    && same(await month('2027-01-30T08:00:00Z', '2027-02-28T09:00:00Z'), ['2027-02-28T08:00:00.000Z', '2027-03-30T08:00:00.000Z'])
    && same(await month('2027-01-29T08:00:00Z', '2027-02-28T09:00:00Z'), ['2027-02-28T08:00:00.000Z', '2027-03-29T08:00:00.000Z']);
});
await check('EC-PAY-09 : frontière à la milliseconde (à l’instant exact de fin on est dans le mois suivant)', async () => {
  const a = '2027-01-31T10:00:00Z';
  return same(await month(a, '2027-02-28T09:59:59.999Z'), ['2027-01-31T10:00:00.000Z', '2027-02-28T10:00:00.000Z'])
    && same(await month(a, '2027-02-28T10:00:00.000Z'), ['2027-02-28T10:00:00.000Z', '2027-03-31T10:00:00.000Z'])
    && same(await month(a, '2027-01-31T10:00:00.000Z'), ['2027-01-31T10:00:00.000Z', '2027-02-28T10:00:00.000Z'])
    && same(await month(a, '2027-01-31T09:00:00Z'), ['2027-01-31T10:00:00.000Z', '2027-02-28T10:00:00.000Z']); // avant l'ancre : premier mois
});
await check('EC-PAY-09 : le résultat ne dépend pas du fuseau de la session', async () => {
  const a = '2027-01-31T23:30:00Z', at = '2027-03-01T00:15:00Z';
  const ref = await month(a, at);
  const out = [];
  for (const tz of ['UTC', 'Pacific/Kiritimati', 'America/Los_Angeles', 'Africa/Douala', 'Asia/Kolkata']) {
    await db.exec(`set timezone to '${tz}'`);
    out.push(await month(a, at));
  }
  await db.exec(`set timezone to 'UTC'`);
  return out.every((r) => same(r, ref)) && same(ref, ['2027-02-28T23:30:00.000Z', '2027-03-31T23:30:00.000Z']);
});

// =====================================================================================================================
// 2. Attribution et expiration (TR-PAY-03)
// =====================================================================================================================
await check('TR-PAY-03 : formule active → crédits du mois attribués, échéance = fin du mois ; rejeu sans double effet', async () => {
  const sp = await space();
  await subscribe(sp, { start: '2027-01-31T10:00:00Z', end: '2027-03-31T10:00:00Z' });
  const r1 = await settle(sp, '2027-02-10T00:00:00Z');
  const r2 = await settle(sp, '2027-02-10T00:00:00Z');
  const rows = await ledger(sp.ws, 'grant_monthly');
  return r1.granted === 15 && r1.expired === 0 && r2.granted === 0 && r2.expired === 0
    && rows.length === 1 && rows[0].amount === 15 && rows[0].bucket === 'monthly' && iso(rows[0].period_end) === '2027-02-28T10:00:00.000Z'
    && (await bal(sp.ws)).monthly === 15;
});
await check('TR-PAY-03 : l’échéance du mois n’est PAS rabotée par la fin de l’abonnement', async () => {
  const sp = await space();
  await subscribe(sp, { start: '2027-01-31T10:00:00Z', end: '2027-02-15T00:00:00Z' });
  await settle(sp, '2027-02-10T00:00:00Z');
  const rows = await ledger(sp.ws, 'grant_monthly');
  return rows.length === 1 && iso(rows[0].period_end) === '2027-02-28T10:00:00.000Z';
});
await check('TR-PAY-03 : fin du mois → le solde mensuel expire, le mois suivant est attribué ; les mois manqués ne sont jamais rattrapés', async () => {
  const sp = await space();
  await subscribe(sp, { plan: 'starter', start: '2027-01-31T10:00:00Z', end: '2027-12-31T10:00:00Z' });
  await settle(sp, '2027-02-10T00:00:00Z');
  const r = await settle(sp, '2027-03-05T00:00:00Z');
  const exp = await ledger(sp.ws, 'expire');
  const afterGap = await space();
  await subscribe(afterGap, { plan: 'starter', start: '2027-01-31T10:00:00Z', end: '2027-12-31T10:00:00Z' });
  const g = await settle(afterGap, '2027-04-15T00:00:00Z');
  return r.expired === 10 && r.granted === 10 && exp.length === 1 && exp[0].amount === -10 && exp[0].bucket === 'monthly'
    && (await bal(sp.ws)).monthly === 10
    && g.granted === 10 && (await ledger(afterGap.ws, 'grant_monthly')).length === 1;
});
await check('TR-PAY-03 : les crédits du mois non consommés expirent au passage de la fin, même sans nouvelle attribution', async () => {
  const sp = await space();
  await subscribe(sp, { start: '2027-01-31T10:00:00Z', end: '2027-02-20T00:00:00Z' });
  await settle(sp, '2027-02-10T00:00:00Z');
  const before = await settle(sp, '2027-02-28T09:59:59.999Z');
  const after = await settle(sp, '2027-02-28T10:00:00.000Z');
  return before.expired === 0 && after.expired === 15 && after.granted === 0 && (await bal(sp.ws)).monthly === 0;
});
await check('TR-PAY-03 : bonus et crédits achetés n’expirent JAMAIS, après plusieurs mois', async () => {
  const sp = await space();
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount) values ($1,'purchased','purchase',7),($1,'bonus','referral',2)`, [sp.ws]);
  await subscribe(sp, { plan: 'starter', start: '2027-01-15T10:00:00Z', end: '2028-12-15T10:00:00Z' });
  for (const at of ['2027-01-20T00:00:00Z', '2027-02-20T00:00:00Z', '2027-03-20T00:00:00Z', '2027-09-20T00:00:00Z']) await settle(sp, at);
  const b = await bal(sp.ws);
  return b.purchased === 7 && b.bonus === 2 && b.monthly === 10 && (await ledger(sp.ws, 'expire')).length === 3;
});
await check('TR-PAY-03 : des crédits mensuels sans aucune échéance n’expirent pas', async () => {
  const sp = await space();
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount) values ($1,'monthly','grant_monthly',4)`, [sp.ws]);
  const r = await settle(sp, '2035-01-01T00:00:00Z');
  return r.expired === 0 && (await bal(sp.ws)).monthly === 4;
});
await check('TR-PAY-03 : active, grace et canceled reçoivent leurs crédits ; trialing et read_only non', async () => {
  const got = {};
  for (const status of ['active', 'grace', 'canceled', 'trialing', 'read_only']) {
    const sp = await space();
    await subscribe(sp, { status, start: '2027-01-31T10:00:00Z', end: '2027-03-31T10:00:00Z' });
    got[status] = (await settle(sp, '2027-02-10T00:00:00Z')).granted;
  }
  return got.active === 15 && got.grace === 15 && got.canceled === 15 && got.trialing === 0 && got.read_only === 0;
});
await check('TR-PAY-03 : seul l’abonnement le plus récent compte ; hors période (avant le début, à la fin) rien', async () => {
  const sp = await space();
  await subscribe(sp, { status: 'active', start: '2027-01-01T00:00:00Z', end: '2027-12-01T00:00:00Z', created: '2027-01-01T00:00:00Z' });
  await subscribe(sp, { status: 'read_only', start: '2027-01-01T00:00:00Z', end: '2027-12-01T00:00:00Z', created: '2027-01-02T00:00:00Z' });
  const old = (await settle(sp, '2027-02-10T00:00:00Z')).granted;
  const sp2 = await space();
  await subscribe(sp2, { start: '2027-02-01T00:00:00Z', end: '2027-03-01T00:00:00Z' });
  const early = (await settle(sp2, '2027-01-31T23:59:59Z')).granted;
  const atEnd = (await settle(sp2, '2027-03-01T00:00:00Z')).granted;
  const inside = (await settle(sp2, '2027-02-15T00:00:00Z')).granted;
  return old === 0 && early === 0 && atEnd === 0 && inside === 15;
});
await check('TR-PAY-03 : une formule à 0 crédit n’écrit aucune ligne', async () => {
  const sp = await space();
  await db.query(`update public.plans set monthly_credits=0 where code='starter'`);
  await subscribe(sp, { plan: 'starter', start: '2027-01-01T00:00:00Z', end: '2027-12-01T00:00:00Z' });
  const r = await settle(sp, '2027-02-10T00:00:00Z');
  await db.query(`update public.plans set monthly_credits=10 where code='starter'`);
  return r.granted === 0 && (await ledger(sp.ws, 'grant_monthly')).length === 0;
});
await check('TR-PAY-03 : un passage à la formule supérieure (autre ligne grant_monthly de même échéance) n’est pas bloqué', async () => {
  const sp = await space();
  await subscribe(sp, { plan: 'starter', start: '2027-01-31T10:00:00Z', end: '2027-03-31T10:00:00Z' });
  await settle(sp, '2027-02-10T00:00:00Z');
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,period_end) values ($1,'monthly','grant_monthly',5,'2027-02-28T10:00:00Z')`, [sp.ws]);
  const r = await settle(sp, '2027-02-11T00:00:00Z');
  return r.granted === 0 && (await bal(sp.ws)).monthly === 15;
});
await check('TR-PAY-03 : settle_workspace_credits est refusé sans date', async () => {
  const sp = await space();
  return fails(() => svc(`select * from public.settle_workspace_credits($1,null)`, [sp.ws]), /.+/);
});

// reserve_credits règle d'abord les crédits (même signature)
await check('TR-PAY-03 : reserve_credits attribue d’abord les crédits du mois (personne n’attend la tâche)', async () => {
  const sp = await space();
  await subscribe(sp, { plan: 'starter', start: new Date(Date.now() - 3 * DAY).toISOString(), end: new Date(Date.now() + 60 * DAY).toISOString() });
  const ok = (await svc(`select public.reserve_credits($1,3,$2) r`, [sp.ws, randomUUID()]))[0].r;
  return ok === true && (await bal(sp.ws)).monthly === 7 && (await ledger(sp.ws, 'grant_monthly')).length === 1;
});
await check('TR-PAY-03 : reserve_credits n’utilise jamais un crédit du mois échu ; les achetés prennent le relais', async () => {
  const sp = await space();
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,period_end) values ($1,'monthly','grant_monthly',10, now() - interval '1 hour')`, [sp.ws]);
  const refused = (await svc(`select public.reserve_credits($1,1,$2) r`, [sp.ws, randomUUID()]))[0].r;
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount) values ($1,'purchased','purchase',5)`, [sp.ws]);
  const job = randomUUID();
  const ok = (await svc(`select public.reserve_credits($1,3,$2) r`, [sp.ws, job]))[0].r;
  const b = await bal(sp.ws);
  return refused === false && ok === true && b.monthly === 0 && b.purchased === 2 && (await ledger(sp.ws, 'expire')).length === 1;
});

// =====================================================================================================================
// 3. Crédits rendus après la fin de la période (EC-CRED-12)
// =====================================================================================================================
async function reservedAt(sp, bucket, amount, job, createdAt) {
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,generation_job_id,created_at) values ($1,$2::public.credit_bucket,'reserve',$3,$4,$5::timestamptz)`,
    [sp.ws, bucket, -amount, job, createdAt]);
}
const release = async (job) => (await svc(`select public.release_credits($1) r`, [job]))[0].r;
const ago = (h) => new Date(Date.now() - h * 3600000).toISOString();
const ahead = (h) => new Date(Date.now() + h * 3600000).toISOString();
await check('EC-CRED-12 : réservé avant la fin du mois, rendu après → bonus, même si un nouveau mois a commencé', async () => {
  const sp = await space(); const job = randomUUID();
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,period_end,created_at) values ($1,'monthly','grant_monthly',10,$2::timestamptz,$3::timestamptz)`, [sp.ws, ago(1), ago(700)]);
  await reservedAt(sp, 'monthly', 2, job, ago(2));
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,period_end) values ($1,'monthly','grant_monthly',10,$2::timestamptz)`, [sp.ws, ahead(700)]);
  const n = await release(job);
  const rel = (await ledger(sp.ws, 'release'))[0];
  return n === 2 && rel.bucket === 'bonus' && rel.amount === 2 && /EC-CRED-12/.test(rel.reason);
});
await check('EC-CRED-12 : la fin du mois n’est pas encore passée → retour en crédits du mois', async () => {
  const sp = await space(); const job = randomUUID();
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,period_end,created_at) values ($1,'monthly','grant_monthly',10,$2::timestamptz,$3::timestamptz)`, [sp.ws, ahead(5), ago(100)]);
  await reservedAt(sp, 'monthly', 2, job, ago(2));
  await release(job);
  return (await ledger(sp.ws, 'release'))[0].bucket === 'monthly';
});
await check('EC-CRED-12 : une fin de mois tombée AVANT la réservation ne compte pas (retour en crédits du mois)', async () => {
  const sp = await space(); const job = randomUUID();
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,period_end,created_at) values ($1,'monthly','grant_monthly',10,$2::timestamptz,$3::timestamptz),($1,'monthly','grant_monthly',10,$4::timestamptz,$3::timestamptz)`,
    [sp.ws, ago(50), ago(100), ahead(600)]);
  await reservedAt(sp, 'monthly', 2, job, ago(2));
  await release(job);
  return (await ledger(sp.ws, 'release'))[0].bucket === 'monthly';
});
await check('EC-CRED-12 : réservation faite à l’instant exact de l’échéance → nouveau mois, retour en crédits du mois', async () => {
  const sp = await space(); const job = randomUUID(); const edge = ago(1);
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,period_end,created_at) values ($1,'monthly','grant_monthly',10,$2::timestamptz,$3::timestamptz)`, [sp.ws, edge, ago(100)]);
  await reservedAt(sp, 'monthly', 2, job, edge);
  await release(job);
  return (await ledger(sp.ws, 'release'))[0].bucket === 'monthly';
});
await check('EC-CRED-12 : la fin d’un essai compte comme une fin de crédits mensuels', async () => {
  const sp = await space(); const job = randomUUID();
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,period_end,created_at) values ($1,'monthly','trial',3,$2::timestamptz,$3::timestamptz)`, [sp.ws, ago(1), ago(200)]);
  await reservedAt(sp, 'monthly', 1, job, ago(2));
  await release(job);
  return (await ledger(sp.ws, 'release'))[0].bucket === 'bonus';
});
await check('EC-CRED-12 : les crédits achetés et bonus reviennent dans leur compartiment, la libération reste unique', async () => {
  const sp = await space(); const job = randomUUID();
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,period_end,created_at) values ($1,'monthly','grant_monthly',10,$2::timestamptz,$3::timestamptz)`, [sp.ws, ago(1), ago(700)]);
  await reservedAt(sp, 'purchased', 1, job, ago(2));
  await reservedAt(sp, 'monthly', 1, job, ago(2));
  const first = await release(job);
  const second = await release(job);
  const rel = await ledger(sp.ws, 'release');
  return first === 2 && second === 0 && rel.length === 2
    && rel.find((r) => r.bucket === 'purchased')?.amount === 1 && rel.find((r) => r.bucket === 'bonus')?.amount === 1;
});

// =====================================================================================================================
// 4. Essai (TR-PAY-10, EC-PAY-13)
// =====================================================================================================================
const AT = '2027-05-10T08:00:00Z';
await check('TR-PAY-10 : l’essai démarre : abonnement trialing starter de 7 × 24 h, 3 crédits « trial » du mois à échéance de l’essai', async () => {
  const sp = await space();
  const r = await trial(sp, AT);
  const s = await one(`select * from public.subscriptions where workspace_id=$1`, [sp.ws]);
  const l = await ledger(sp.ws, 'trial');
  const p = await one(`select trial_used from public.profiles where id=$1`, [sp.owner]);
  return r === 'started' && s.status === 'trialing' && s.plan_code === 'starter' && iso(s.period_start) === iso(AT)
    && iso(s.period_end) === '2027-05-17T08:00:00.000Z' && iso(s.trial_ends_at) === iso(s.period_end)
    && l.length === 1 && l[0].amount === 3 && l[0].bucket === 'monthly' && iso(l[0].period_end) === iso(s.period_end) && p.trial_used === true;
});
await check('TR-PAY-10 : rejeu pendant l’essai → already_running, aucun second effet', async () => {
  const sp = await space();
  await trial(sp, AT);
  const again = await trial(sp, '2027-05-12T00:00:00Z');
  return again === 'already_running'
    && (await q(`select 1 from public.subscriptions where workspace_id=$1`, [sp.ws])).length === 1 && (await ledger(sp.ws, 'trial')).length === 1;
});
await check('TR-PAY-10 : essai terminé → trial_already_used ; il n’y en a jamais un deuxième', async () => {
  const sp = await space();
  await trial(sp, AT);
  const after = await trial(sp, '2027-05-17T08:00:00.000Z');
  return after === 'trial_already_used' && (await q(`select 1 from public.subscriptions where workspace_id=$1`, [sp.ws])).length === 1;
});
await check('EC-PAY-13 : un deuxième espace du même propriétaire n’a pas d’essai', async () => {
  const sp = await space();
  await trial(sp, AT);
  const second = (await one(`insert into public.workspaces (name, owner_id) values ('Deuxième', $1) returning id`, [sp.owner])).id;
  const r = await trial(sp, '2027-06-20T00:00:00Z', sp.owner, second);
  return r === 'trial_already_used' && (await q(`select 1 from public.subscriptions where workspace_id=$1`, [second])).length === 0
    && (await ledger(second, 'trial')).length === 0;
});
await check('EC-PAY-13 : une formule payée prend aussi l’essai (déclencheur) ; l’essai après une formule est refusé', async () => {
  const sp = await space();
  await subscribe(sp, { start: '2027-01-01T00:00:00Z', end: '2027-02-01T00:00:00Z' });
  const used = (await one(`select trial_used from public.profiles where id=$1`, [sp.owner])).trial_used;
  const r = await trial(sp, '2027-03-01T00:00:00Z');
  const other = await space();
  await subscribe(other, { start: '2027-01-01T00:00:00Z', end: '2027-02-01T00:00:00Z' });
  const second = (await one(`insert into public.workspaces (name, owner_id) values ('Autre', $1) returning id`, [other.owner])).id;
  const r2 = await trial(other, '2027-03-01T00:00:00Z', other.owner, second);
  return used === true && r === 'trial_already_used' && r2 === 'trial_already_used';
});
await check('EC-PAY-13 : essai puis formule payée : l’essai ne revient pas', async () => {
  const sp = await space();
  await trial(sp, AT);
  await subscribe(sp, { start: '2027-05-17T08:00:00Z', end: '2027-06-17T08:00:00Z' });
  return (await trial(sp, '2027-06-01T00:00:00Z')) === 'trial_already_used';
});
await check('EC-PAY-13 : seul le propriétaire démarre l’essai (not_owner), aucun effet ; espace inconnu idem', async () => {
  const sp = await space();
  const r1 = await trial(sp, AT, sp.editor);
  const r2 = await trial(sp, AT, sp.owner, randomUUID());
  return r1 === 'not_owner' && r2 === 'not_owner' && (await q(`select 1 from public.subscriptions where workspace_id=$1`, [sp.ws])).length === 0
    && (await one(`select trial_used from public.profiles where id=$1`, [sp.owner])).trial_used === false;
});
await check('TR-PAY-10 : les limites viennent du réglage « trial » ; absent ou illisible → erreur claire, rien d’écrit', async () => {
  const sp = await space();
  const saved = (await one(`select value from private.app_settings where key='trial'`)).value;
  const put = (v) => db.query(`update private.app_settings set value=$1::jsonb where key='trial'`, [JSON.stringify(v)]);
  await put({ campaigns: 2, visuals: 5, days: 3 });
  const r = await trial(sp, AT);
  const l = await ledger(sp.ws, 'trial');
  const s = await one(`select period_end from public.subscriptions where workspace_id=$1`, [sp.ws]);
  const custom = r === 'started' && l[0].amount === 5 && iso(s.period_end) === '2027-05-13T08:00:00.000Z';
  const bad = [];
  for (const v of [{ campaigns: 1, visuals: 3 }, { campaigns: 'x', visuals: 3, days: 7 }, { campaigns: 1, visuals: 3, days: 0 }, [1, 2, 3], 'texte']) {
    await put(v);
    const other = await space();
    bad.push(await fails(() => trial(other, AT), /trial/i) && (await q(`select 1 from public.subscriptions where workspace_id=$1`, [other.ws])).length === 0);
  }
  await db.query(`delete from private.app_settings where key='trial'`);
  const o2 = await space();
  bad.push(await fails(() => trial(o2, AT), /trial/i));
  await db.query(`insert into private.app_settings (key,value) values ('trial',$1::jsonb)`, [JSON.stringify(saved)]);
  return custom && bad.every(Boolean);
});
await check('TR-PAY-10 : à la fin de l’essai les crédits non utilisés expirent, pas avant', async () => {
  const sp = await space();
  await trial(sp, AT);
  const before = await settle(sp, '2027-05-17T07:59:59.999Z');
  const after = await settle(sp, '2027-05-17T08:00:00.000Z');
  return before.expired === 0 && before.granted === 0 && after.expired === 3 && after.granted === 0 && (await bal(sp.ws)).monthly === 0;
});

// =====================================================================================================================
// 5. Période de facturation, réglages
// =====================================================================================================================
const period = async (sp, at) => (await svc(`select * from public.workspace_billing_period($1,$2::timestamptz)`, [sp.ws, at]))[0];
await check('TR-PAY-03 : workspace_billing_period : essai, formule (mois en cours non raboté), hors période, sans abonnement', async () => {
  const none = await space();
  const t = await space(); await trial(t, AT);
  const f = await space(); await subscribe(f, { plan: 'business', start: '2027-01-31T10:00:00Z', end: '2027-02-15T00:00:00Z' });
  const pt = await period(t, '2027-05-12T00:00:00Z');
  const pf = await period(f, '2027-02-10T00:00:00Z');
  return (await period(none, AT)) === undefined && (await period(t, '2027-05-17T08:00:00Z')) === undefined && (await period(f, '2027-02-15T00:00:00Z')) === undefined
    && pt.status === 'trialing' && pt.monthly_credits === 3 && pt.campaigns_limit === 1 && iso(pt.period_end) === '2027-05-17T08:00:00.000Z'
    && pf.status === 'active' && pf.plan_code === 'business' && pf.monthly_credits === 30 && pf.campaigns_limit === 15
    && iso(pf.period_start) === '2027-01-31T10:00:00.000Z' && iso(pf.period_end) === '2027-02-28T10:00:00.000Z';
});
await check('TR-PAY-10 : billing_settings : prix du crédit et limites de l’essai', async () => {
  const s = (await svc(`select * from public.billing_settings()`))[0];
  return s.credit_price_xaf === 1000 && s.trial_campaigns === 1 && s.trial_visuals === 3 && s.trial_days === 7;
});

// =====================================================================================================================
// 6. Quota de campagnes (EC-CAMP-02)
// =====================================================================================================================
await check('EC-CAMP-02 : essai = 1 campagne ; la deuxième est refusée ; rejouer la première ne compte pas deux fois', async () => {
  const sp = await space(); await trial(sp, AT);
  const c1 = await campaign(sp), c2 = await campaign(sp);
  const a = await hold(sp, c1, '2027-05-11T00:00:00Z');
  await db.query(`update public.campaigns set quota_state='held' where id=$1`, [c1]);   // comme le serveur : « held » juste après le hold
  const again = await hold(sp, c1, '2027-05-11T01:00:00Z');
  const b = await hold(sp, c2, '2027-05-11T02:00:00Z');
  return a.allowed && a.used === 1 && a.quota_limit === 1 && a.status === 'trialing'
    && again.allowed && again.used === 1 && !b.allowed && b.used === 1 && b.quota_limit === 1
    && (await svc(`select public.campaign_quota_used($1,$2::timestamptz) n`, [sp.ws, '2027-05-12T00:00:00Z']))[0].n === 1;
});
await check('EC-CAMP-02 : formule Starter = 2 campagnes ; release rend la place, de façon idempotente', async () => {
  const sp = await space();
  await subscribe(sp, { plan: 'starter', start: '2027-01-01T00:00:00Z', end: '2027-12-01T00:00:00Z' });
  const [c1, c2, c3] = [await campaign(sp), await campaign(sp), await campaign(sp)];
  const at = '2027-02-10T00:00:00Z';
  const r = [await hold(sp, c1, at), await hold(sp, c2, at), await hold(sp, c3, at)];
  const full = !r[2].allowed && r[2].used === 2 && r[2].plan_code === 'starter' && r[2].status === 'active';
  await svc(`select public.release_campaign_quota($1,$2)`, [sp.ws, c1]);
  await svc(`select public.release_campaign_quota($1,$2)`, [sp.ws, c1]);
  const after = await hold(sp, c3, at);
  return r[0].allowed && r[1].allowed && full && after.allowed && after.used === 2;
});
await check('EC-CAMP-02 : sans essai ni formule → refusé, limite 0, aucune formule', async () => {
  const sp = await space(); const c = await campaign(sp);
  const r = await hold(sp, c, AT);
  return r.allowed === false && r.used === 0 && r.quota_limit === 0 && r.plan_code === null && r.status === null
    && (await q(`select 1 from private.campaign_quota_uses where workspace_id=$1`, [sp.ws])).length === 0;
});
await check('EC-CAMP-02 : la période d’un nouveau mois remet le compte à zéro ; une ligne ancienne est déplacée si la limite le permet', async () => {
  const sp = await space();
  await subscribe(sp, { plan: 'starter', start: '2027-01-01T00:00:00Z', end: '2027-12-01T00:00:00Z' });
  const [c1, c2, c3] = [await campaign(sp), await campaign(sp), await campaign(sp)];
  await hold(sp, c1, '2027-01-10T00:00:00Z'); await hold(sp, c2, '2027-01-11T00:00:00Z');
  await db.query(`update public.campaigns set quota_state='held' where id in ($1,$2)`, [c1, c2]);
  const feb = await hold(sp, c3, '2027-02-10T00:00:00Z');         // nouveau mois : 0 utilisé
  await db.query(`update public.campaigns set quota_state='held' where id=$1`, [c3]);
  const moved = await hold(sp, c1, '2027-02-11T00:00:00Z');       // c1 vient de janvier : déplacée vers février (2e place)
  const refused = await hold(sp, c2, '2027-02-12T00:00:00Z');     // février est plein : refusé, la ligne de janvier reste
  const rowC2 = await one(`select period_start from private.campaign_quota_uses where campaign_id=$1`, [c2]);
  return feb.allowed && feb.used === 1 && moved.allowed && moved.used === 2 && !refused.allowed && refused.used === 2
    && iso(rowC2.period_start) === '2027-01-01T00:00:00.000Z'
    && (await svc(`select public.campaign_quota_used($1,$2::timestamptz) n`, [sp.ws, '2027-02-20T00:00:00Z']))[0].n === 2;
});
await check('EC-CAMP-02 : supprimer une campagne ne rend PAS le quota ; la campagne d’un autre espace est refusée', async () => {
  const sp = await space();
  await subscribe(sp, { plan: 'starter', start: '2027-01-01T00:00:00Z', end: '2027-12-01T00:00:00Z' });
  const [c1, c2] = [await campaign(sp), await campaign(sp)];
  await hold(sp, c1, '2027-02-10T00:00:00Z'); await hold(sp, c2, '2027-02-10T00:00:00Z');
  await db.query(`update public.campaigns set quota_state='held' where id=$2 or id=$1`, [c1, c2]);
  await db.query(`update public.campaigns set quota_state='held' where id=$1`, [c1]);   // publication en cours : la place reste prise
  await db.query(`delete from public.campaigns where id=$1`, [c1]);
  const kept = (await svc(`select public.campaign_quota_used($1,$2::timestamptz) n`, [sp.ws, '2027-02-20T00:00:00Z']))[0].n === 2;
  const other = await space(); await subscribe(other, { plan: 'pro', start: '2027-01-01T00:00:00Z', end: '2027-12-01T00:00:00Z' });
  const foreign = await campaign(other);
  const refused = await fails(() => hold(sp, foreign, '2027-02-10T00:00:00Z'), /introuvable/i);
  const unknown = await fails(() => hold(sp, randomUUID(), '2027-02-10T00:00:00Z'), /introuvable/i);
  // release d'un autre espace : sans effet
  await svc(`select public.release_campaign_quota($1,$2)`, [other.ws, c2]);
  return kept && refused && unknown && (await q(`select 1 from private.campaign_quota_uses where campaign_id=$1`, [c2])).length === 1;
});
await check('EC-CAMP-02 : release ne rend RIEN tant que la campagne est « held » ou « counted » (le second clic perdant ne vole pas la place du gagnant)', async () => {
  const sp = await space();
  await subscribe(sp, { plan: 'pro', start: '2027-01-01T00:00:00Z', end: '2027-12-01T00:00:00Z' });
  const out = [];
  for (const state of ['held', 'counted']) {
    const c = await campaign(sp);
    await hold(sp, c, '2027-02-10T00:00:00Z');
    await db.query(`update public.campaigns set quota_state=$2 where id=$1`, [c, state]);
    await svc(`select public.release_campaign_quota($1,$2)`, [sp.ws, c]);
    out.push((await q(`select 1 from private.campaign_quota_uses where campaign_id=$1`, [c])).length === 1);
  }
  return out.every(Boolean);
});
await check('EC-CAMP-02 : release normal : « released » (posé avant), brouillon « none » ou campagne supprimée → la place est rendue', async () => {
  const sp = await space();
  await subscribe(sp, { plan: 'pro', start: '2027-01-01T00:00:00Z', end: '2027-12-01T00:00:00Z' });
  const out = [];
  for (const state of ['released', 'none']) {
    const c = await campaign(sp);
    await hold(sp, c, '2027-02-10T00:00:00Z');
    await db.query(`update public.campaigns set quota_state=$2 where id=$1`, [c, state]);
    await svc(`select public.release_campaign_quota($1,$2)`, [sp.ws, c]);
    out.push((await q(`select 1 from private.campaign_quota_uses where campaign_id=$1`, [c])).length === 0);
  }
  const gone = await campaign(sp);
  await hold(sp, gone, '2027-02-10T00:00:00Z');
  await db.query(`delete from public.campaigns where id=$1`, [gone]);
  await svc(`select public.release_campaign_quota($1,$2)`, [sp.ws, gone]);
  out.push((await q(`select 1 from private.campaign_quota_uses where campaign_id=$1`, [gone])).length === 0);
  return out.every(Boolean);
});
const rowOf = async (c) => (await q(`select held_at from private.campaign_quota_uses where campaign_id=$1`, [c]))[0];
const setState = (c, st) => db.query(`update public.campaigns set quota_state=$2 where id=$1`, [c, st]);
const STARTER = { plan: 'starter', start: '2027-01-01T00:00:00Z', end: '2027-12-01T00:00:00Z' };
await check('EC-CAMP-02 : une place ABANDONNÉE (campagne none ou released, retenue depuis 15 min ou plus) est récupérée par le hold suivant', async () => {
  const sp = await space(); await subscribe(sp, STARTER);
  const [c1, c2, c3] = [await campaign(sp), await campaign(sp), await campaign(sp)];
  await hold(sp, c1, '2027-02-10T10:00:00Z'); await hold(sp, c2, '2027-02-10T10:00:00Z'); await setState(c2, 'released');
  const r = await hold(sp, c3, '2027-02-10T10:20:00Z');
  return r.allowed && r.used === 1 && !(await rowOf(c1)) && !(await rowOf(c2)) && !!(await rowOf(c3));
});
await check('EC-CAMP-02 : une place RÉCENTE (moins de 15 min) est gardée, à la seconde près', async () => {
  const sp = await space(); await subscribe(sp, STARTER);
  const [c1, c2, c3] = [await campaign(sp), await campaign(sp), await campaign(sp)];
  await hold(sp, c1, '2027-02-10T10:00:00Z'); await hold(sp, c2, '2027-02-10T10:00:00Z');
  const early = await hold(sp, c3, '2027-02-10T10:14:59Z');
  const edge = await hold(sp, c3, '2027-02-10T10:15:00Z');
  return !early.allowed && early.used === 2 && edge.allowed && edge.used === 1;
});
await check('EC-CAMP-02 : une place « held » ou « counted » n’est jamais récupérée, même très ancienne', async () => {
  const sp = await space(); await subscribe(sp, STARTER);
  const [c1, c2, c3] = [await campaign(sp), await campaign(sp), await campaign(sp)];
  await hold(sp, c1, '2027-02-10T10:00:00Z'); await hold(sp, c2, '2027-02-10T10:00:00Z');
  await setState(c1, 'held'); await setState(c2, 'counted');
  const r = await hold(sp, c3, '2027-02-20T10:00:00Z');
  return !r.allowed && r.used === 2 && !!(await rowOf(c1)) && !!(await rowOf(c2));
});
await check('EC-CAMP-02 : campaign_quota_used ne compte pas une place abandonnée', async () => {
  const sp = await space(); await subscribe(sp, STARTER);
  const c1 = await campaign(sp), c2 = await campaign(sp);
  await hold(sp, c1, '2027-02-10T10:00:00Z'); await hold(sp, c2, '2027-02-10T10:00:00Z'); await setState(c2, 'held');
  const used = async (at) => (await svc(`select public.campaign_quota_used($1,$2::timestamptz) n`, [sp.ws, at]))[0].n;
  return (await used('2027-02-10T10:14:00Z')) === 2 && (await used('2027-02-10T10:15:00Z')) === 1;
});
await check('EC-CAMP-02 : une campagne « released » republiée repart de zéro : un autre hold ne lui vole pas la place avant « held »', async () => {
  const sp = await space(); await subscribe(sp, STARTER);
  const [c1, c2, c3] = [await campaign(sp), await campaign(sp), await campaign(sp)];
  await hold(sp, c1, '2027-02-10T10:00:00Z'); await setState(c1, 'released');
  const again = await hold(sp, c1, '2027-02-10T10:20:00Z');       // ligne ancienne : récupérée puis retenue à neuf
  const other = await hold(sp, c2, '2027-02-10T10:21:00Z');
  const third = await hold(sp, c3, '2027-02-10T10:22:00Z');
  return again.allowed && other.allowed && other.used === 2 && !third.allowed && !!(await rowOf(c1));
});
await check('EC-CAMP-02 : un hold « déjà retenue » rafraîchit l’âge de la place (jamais effacée entre le hold et « held »)', async () => {
  const sp = await space(); await subscribe(sp, STARTER);
  const [c1, c2, c3] = [await campaign(sp), await campaign(sp), await campaign(sp)];
  await hold(sp, c1, '2027-02-10T10:00:00Z');
  const refreshed = await hold(sp, c1, '2027-02-10T10:14:00Z');
  const other = await hold(sp, c2, '2027-02-10T10:20:00Z');
  const third = await hold(sp, c3, '2027-02-10T10:21:00Z');
  return refreshed.allowed && other.allowed && other.used === 2 && !third.allowed;
});
await check('EC-CAMP-02 : supprimer un brouillon (none) ou une campagne released rend la place ; held et counted la gardent', async () => {
  const sp = await space(); await subscribe(sp, { plan: 'pro', start: '2027-01-01T00:00:00Z', end: '2027-12-01T00:00:00Z' });
  const got = {};
  for (const st of ['none', 'released', 'held', 'counted']) {
    const c = await campaign(sp);
    await hold(sp, c, '2027-02-10T10:00:00Z'); await setState(c, st);
    await db.query(`delete from public.campaigns where id=$1`, [c]);
    got[st] = (await q(`select 1 from private.campaign_quota_uses where campaign_id=$1`, [c])).length;
  }
  return got.none === 0 && got.released === 0 && got.held === 1 && got.counted === 1;
});
await check('EC-PAY-13 : transfert de propriété : le nouveau propriétaire garde son propre essai pour un autre espace, l’ancien ne récupère pas le sien', async () => {
  const a = await space(); const b = await space();
  await db.query(`insert into public.workspace_members (workspace_id,profile_id,role,invited_by) values ($1,$2,'editor',$3)`, [a.ws, b.owner, a.owner]);
  await trial(a, AT);   // l'essai (Starter, 1 membre) vient après : l'équipe est déjà au-dessus de sa limite, le transfert ne touche pas à la liste
  await svc(`select public.transfer_ownership($1,$2,$3)`, [a.ws, b.owner, a.owner]);
  const onTransferred = await trial(a, '2027-06-01T00:00:00Z', b.owner, a.ws);          // l'espace transféré a déjà eu son essai
  const second = (await one(`insert into public.workspaces (name, owner_id) values ('Ancien', $1) returning id`, [a.owner])).id;
  const oldOwner = await trial(a, '2027-06-01T00:00:00Z', a.owner, second);              // l'ancien propriétaire a consommé son essai
  const newOwner = await trial(b, '2027-06-01T00:00:00Z');                               // le nouveau a le sien intact
  return onTransferred === 'trial_already_used' && oldOwner === 'trial_already_used' && newOwner === 'started';
});
await check('EC-TEAM-07 : transfert de propriété quand l’équipe est exactement à la limite de sa formule (Pro, 2 membres) : réussi, mêmes membres', async () => {
  const a = await space();
  await subscribe(a, { start: '2027-01-01T00:00:00Z', end: '2027-02-01T00:00:00Z' });
  await svc(`select public.transfer_ownership($1,$2,$3)`, [a.ws, a.editor, a.owner]);
  const rows = await q(`select profile_id, role from public.workspace_members where workspace_id=$1`, [a.ws]);
  return rows.length === 2 && rows.find((r) => r.profile_id === a.editor)?.role === 'owner' && rows.find((r) => r.profile_id === a.owner)?.role === 'editor';
});
await check('EC-CAMP-02 : la ligne du quota disparaît avec l’espace supprimé (cascade) mais pas avec la campagne (pas de clé vers campaigns)', async () => {
  const fk = await q(`select confrelid::regclass::text t from pg_constraint where conrelid='private.campaign_quota_uses'::regclass and contype='f'`);
  return fk.length === 1 && fk[0].t === 'workspaces';
});

// =====================================================================================================================
// 7. Liste des espaces à régler
// =====================================================================================================================
await check('TR-PAY-03 : workspaces_to_settle_credits : espaces à expirer ou à attribuer, triés, curseur et limite ; vide une fois réglés', async () => {
  const at = '2027-03-05T00:00:00Z';
  const toGrant = await space(); await subscribe(toGrant, { start: '2027-03-01T00:00:00Z', end: '2027-12-01T00:00:00Z' });
  const toExpire = await space(); await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,period_end) values ($1,'monthly','grant_monthly',3,'2027-03-01T00:00:00Z')`, [toExpire.ws]);
  const idle = await space();
  const done = await space(); await subscribe(done, { start: '2027-03-01T00:00:00Z', end: '2027-12-01T00:00:00Z' }); await settle(done, at);
  const list = async (limit, after = null) => (await svc(`select public.workspaces_to_settle_credits($1::timestamptz,$2,$3) id`, [at, limit, after])).map((r) => r.id);
  const all = (await list(1000)).filter((id) => [toGrant.ws, toExpire.ws, idle.ws, done.ws].includes(id));
  const sorted = [toGrant.ws, toExpire.ws].sort();
  const full = await list(1000);
  const idx = full.indexOf(sorted[0]);
  const paged = await list(1, full[idx - 1] ?? null);
  await settle(toGrant, at); await settle(toExpire, at);
  const rest = (await list(1000)).filter((id) => [toGrant.ws, toExpire.ws].includes(id));
  return same(all, sorted) && full.join() === [...full].sort().join() && paged.length === 1 && paged[0] === sorted[0] && rest.length === 0
    && await fails(() => list(0), /.+/);
});

// =====================================================================================================================
// 8. Droits et RLS
// =====================================================================================================================
const PUBLIC_FNS = ['workspace_billing_period', 'settle_workspace_credits', 'workspaces_to_settle_credits', 'start_trial', 'hold_campaign_quota',
  'release_campaign_quota', 'campaign_quota_used', 'billing_settings'];
const PRIVATE_FNS = ['billing_month', 'billing_month_start', 'trial_settings', 'billing_settings', 'billing_period', 'monthly_expiry_due',
  'monthly_grant_due', 'settle_credits', 'workspaces_to_settle_credits', 'start_trial', 'hold_campaign_quota', 'release_campaign_quota',
  'campaign_quota_used', 'mark_trial_used', 'drop_quota_of_deleted_campaign', 'quota_use_abandoned', 'reserve_credits', 'release_credits'];
await check('Droits : chaque fonction (public et private) est refusée à anon et authenticated, permise à service_role', async () => {
  const rows = await q(`select n.nspname s, p.proname f, has_function_privilege('anon', p.oid, 'execute') a,
      has_function_privilege('authenticated', p.oid, 'execute') u, has_function_privilege('service_role', p.oid, 'execute') sr,
      p.prosecdef sd, p.proconfig cfg
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname = 'public' and p.proname = any($1)) or (n.nspname = 'private' and p.proname = any($2))`, [PUBLIC_FNS, PRIVATE_FNS]);
  const withoutTrigger = rows.filter((r) => !['mark_trial_used', 'drop_quota_of_deleted_campaign'].includes(r.f));
  return rows.length === PUBLIC_FNS.length + PRIVATE_FNS.length
    && rows.every((r) => !r.a && !r.u)
    && withoutTrigger.every((r) => r.sr)
    && rows.every((r) => (r.cfg ?? []).some((c) => /^search_path=/.test(c)))
    && rows.filter((r) => r.s === 'public').every((r) => !r.sd);
});
await check('Droits : un membre connecté (propriétaire) ne peut appeler aucune fonction (permission denied)', async () => {
  const sp = await space(); const c = await campaign(sp);
  const calls = [
    [`select public.start_trial($1,$2,now())`, [sp.ws, sp.owner]],
    [`select * from public.settle_workspace_credits($1,now())`, [sp.ws]],
    [`select * from public.hold_campaign_quota($1,$2,now())`, [sp.ws, c]],
    [`select public.release_campaign_quota($1,$2)`, [sp.ws, c]],
    [`select public.campaign_quota_used($1,now())`, [sp.ws]],
    [`select * from public.workspace_billing_period($1,now())`, [sp.ws]],
    [`select public.workspaces_to_settle_credits(now(),10,null)`, []],
    [`select * from public.billing_settings()`, []],
    [`select * from private.settle_credits($1,now())`, [sp.ws]],
    [`select public.reserve_credits($1,1,$2)`, [sp.ws, randomUUID()]],
  ];
  for (const [sql, p] of calls) if (!(await denied(() => as('authenticated', sp.owner, (tx) => tx.query(sql, p))))) return false;
  return true;
});
await check('Droits : anon ne peut appeler aucune fonction (permission denied)', async () => {
  const sp = await space(); const c = await campaign(sp);
  const calls = [
    [`select public.start_trial($1,$2,now())`, [sp.ws, sp.owner]],
    [`select * from public.settle_workspace_credits($1,now())`, [sp.ws]],
    [`select * from public.hold_campaign_quota($1,$2,now())`, [sp.ws, c]],
    [`select public.release_campaign_quota($1,$2)`, [sp.ws, c]],
    [`select public.campaign_quota_used($1,now())`, [sp.ws]],
    [`select * from public.workspace_billing_period($1,now())`, [sp.ws]],
    [`select public.workspaces_to_settle_credits(now(),10,null)`, []],
    [`select * from public.billing_settings()`, []],
  ];
  for (const [sql, p] of calls) if (!(await denied(() => as('anon', randomUUID(), (tx) => tx.query(sql, p))))) return false;
  return true;
});
await check('Droits : la table du quota a la RLS sans politique ; anon et authenticated n’y accèdent pas, même pour lire ou écrire', async () => {
  const sp = await space();
  const t = await one(`select c.relrowsecurity rls, (select count(*)::int from pg_policies where schemaname='private' and tablename='campaign_quota_uses') pol,
      has_table_privilege('anon','private.campaign_quota_uses','select') a, has_table_privilege('authenticated','private.campaign_quota_uses','select') u,
      has_table_privilege('authenticated','private.campaign_quota_uses','insert') ui, has_table_privilege('service_role','private.campaign_quota_uses','select,insert,update,delete') sr
    from pg_class c where c.oid='private.campaign_quota_uses'::regclass`);
  return t.rls === true && t.pol === 0 && !t.a && !t.u && !t.ui && t.sr
    && await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`select * from private.campaign_quota_uses`)))
    && await denied(() => as('anon', randomUUID(), (tx) => tx.query(`insert into private.campaign_quota_uses (campaign_id,workspace_id,period_start) values ($1,$2,now())`, [randomUUID(), sp.ws])));
});
await check('EC-PAY-13 : un membre ne voit que son propre trial_used et ne peut le modifier ni pour lui ni pour un autre ; le registre reste en ajout seul', async () => {
  const sp = await space(); const other = await space();
  const own = await as('authenticated', sp.owner, (tx) => tx.query(`select trial_used from public.profiles where id=$1`, [sp.owner]));
  const foreign = await as('authenticated', sp.owner, (tx) => tx.query(`select trial_used from public.profiles where id=$1`, [other.owner]));
  const write = await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`update public.profiles set trial_used=false where id=$1`, [sp.owner])));
  const writeForeign = await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`update public.profiles set trial_used=false where id=$1`, [other.owner])));
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount) values ($1,'bonus','referral',1)`, [sp.ws]);
  const ledgerWrite = await fails(() => db.query(`update public.credit_ledger set amount=9 where workspace_id=$1`, [sp.ws]), /.+/);
  return own.rows.length === 1 && foreign.rows.length === 0 && write && writeForeign && ledgerWrite;
});

console.log(results.join('\n'));
console.log(`\n${pass} réussis, ${fail} échoués`);
process.exit(fail === 0 ? 0 : 1);
