// Tests de la migration 0034 (S25) : paiement SasPay, une seule décision d'argent — PGlite.
// PGlite n'a qu'UNE connexion : ces tests prouvent les règles, les refus et les droits. Les courses réelles (plusieurs connexions) sont
// prouvées sur la vraie base : apps/web/server/db/saspay-payments-concurrency.int.test.ts.
// Montants fixes : Starter 5 000 F / 10 crédits, Pro 12 000 F / 15 crédits ; montée Starter vers Pro = 7 000 F et +5 crédits.
// Usage : node supabase/tests/payments.test.mjs <dossier contenant node_modules/@electric-sql/pglite>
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

let userN = 0;
async function space() {
  const owner = randomUUID(), editor = randomUUID();
  userN += 2;
  await db.query(`insert into auth.users (id,email) values ($1,$3),($2,$4)`, [owner, editor, `o${userN}@test.cm`, `e${userN}@test.cm`]);
  const ws = (await one(`select id from public.workspaces where owner_id=$1`, [owner])).id;
  await db.query(`insert into public.workspace_members (workspace_id,profile_id,role,invited_by) values ($1,$2,'editor',$3)`, [ws, editor, owner]);
  return { ws, owner, editor };
}

// ---- aides ---------------------------------------------------------------------------------------------------------------
const T = (s) => new Date(s).toISOString();
const reserve = (ws, purpose, plan, qty, amount, at, key = randomUUID()) =>
  svc(`select * from public.reserve_checkout($1,$2,$3,$4,$5,$6,$7)`, [ws, purpose, amount, key, at, plan, qty]).then((r) => r[0]);
// Demande + session attachée (le serveur la crée chez SasPay entre les deux).
async function pending(ws, purpose, plan, qty, amount, at) {
  const r = await reserve(ws, purpose, plan, qty, amount, at);
  if (r.outcome !== 'created') throw new Error(`pas créée : ${r.outcome} ${r.reason}`);
  await svc(`select public.attach_checkout($1,$2,$3,$4)`, [r.payment_id, `cs_${randomUUID()}`, 'https://pay.example/c/x', T(new Date(at).getTime() + 3600e3)]);
  return r.payment_id;
}
const confirm = (id, o = {}) => {
  const pay = o.amount;
  return svc(`select * from public.confirm_payment($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, o.tx ?? `tx_${randomUUID()}`, pay, o.cur ?? 'XAF', o.debited ?? pay, o.at, o.mode ?? 'ADD_ON', o.method ?? 'mtn']).then((r) => r[0]);
};
const sub = (ws, plan, start, end, status = 'active') =>
  db.query(`insert into public.subscriptions (workspace_id,plan_code,status,period_start,period_end) values ($1,$2,$3,$4,$5)`, [ws, plan, status, start, end]);
const lastSub = async (ws) => one(`select * from public.subscriptions where workspace_id=$1 order by created_at desc, id desc limit 1`, [ws]);
const subCount = async (ws) => Number((await one(`select count(*) n from public.subscriptions where workspace_id=$1`, [ws])).n);
const bal = async (ws, bucket) =>
  Number((await one(`select coalesce(sum(amount),0) n from public.credit_ledger where workspace_id=$1 ${bucket ? `and bucket='${bucket}'` : ''}`, [ws])).n);
const settle = (ws, at) => svc(`select * from public.settle_workspace_credits($1,$2)`, [ws, at]);
const pay = (id) => one(`select * from public.payments where id=$1`, [id]);
const ledgerOf = async (ws, kind) => q(`select * from public.credit_ledger where workspace_id=$1 and kind=$2 order by id`, [ws, kind]);
const ms = (s) => new Date(s).getTime();

// ---- TR-SEC-05 : montants recalculés par la base ------------------------------------------------------------------
await check('TR-SEC-05 : le montant d’une formule est recalculé (5 000 F pour Starter), un autre montant est refusé', async () => {
  const sp = await space();
  const bad = await reserve(sp.ws, 'subscription', 'starter', null, 1, T('2027-01-06T10:00:00Z'));
  const ok = await reserve(sp.ws, 'subscription', 'starter', null, 5000, T('2027-01-06T10:00:00Z'));
  return bad.outcome === 'refused' && bad.reason === 'amount_mismatch' && ok.outcome === 'created';
});
await check('TR-SEC-05 : crédits = quantité × prix du réglage ; quantité hors 1 à 1 000 refusée ; formule absente refusée', async () => {
  const sp = await space();
  const at = T('2027-01-06T10:00:00Z');
  const a = await reserve(sp.ws, 'credits', null, 5, 4999, at);
  const b = await reserve(sp.ws, 'credits', null, 0, 1, at);
  const c = await reserve(sp.ws, 'subscription', 'inconnue', null, 5000, at);
  const d = await reserve(sp.ws, 'credits', null, 5, 5000, at);
  return a.reason === 'amount_mismatch' && b.reason === 'invalid_credits' && c.reason === 'invalid_plan' && d.outcome === 'created';
});
await check('TR-SEC-05 : même clé d’idempotence = même ligne ; autre demande avec la même clé refusée (key_conflict)', async () => {
  const sp = await space();
  const at = T('2027-01-06T10:00:00Z');
  const key = randomUUID();
  const a = await reserve(sp.ws, 'credits', null, 3, 3000, at, key);
  const b = await reserve(sp.ws, 'credits', null, 3, 3000, at, key);
  const c = await reserve(sp.ws, 'credits', null, 4, 4000, at, key);
  const other = await space();
  const d = await reserve(other.ws, 'credits', null, 3, 3000, at, key);
  return a.outcome === 'created' && b.outcome === 'existing' && b.payment_id === a.payment_id && c.reason === 'key_conflict' && d.reason === 'key_conflict';
});

// ---- EC-PAY-03 : une seule session en attente par espace et par objet --------------------------------------------------
await check('EC-PAY-03 : deux demandes identiques (clés différentes) = une seule ligne, la seconde renvoie l’existante', async () => {
  const sp = await space();
  const at = T('2027-01-06T10:00:00Z');
  const a = await reserve(sp.ws, 'subscription', 'starter', null, 5000, at);
  const b = await reserve(sp.ws, 'subscription', 'starter', null, 5000, at);
  const n = Number((await one(`select count(*) n from public.payments where workspace_id=$1`, [sp.ws])).n);
  return a.outcome === 'created' && b.outcome === 'existing' && b.payment_id === a.payment_id && n === 1;
});
await check('EC-PAY-03 : une demande différente (formule, quantité) renvoie l’ancienne à remplacer, sans rien écrire', async () => {
  const sp = await space();
  const at = T('2027-01-06T10:00:00Z');
  const a = await reserve(sp.ws, 'subscription', 'starter', null, 5000, at);
  const b = await reserve(sp.ws, 'subscription', 'pro', null, 12000, at);
  const still = await pay(a.payment_id);
  const c = await reserve(sp.ws, 'credits', null, 2, 2000, at);
  const d = await reserve(sp.ws, 'credits', null, 3, 3000, at);
  const e = await svc(`select public.expire_payment($1,$2) ok`, [b.payment_id, at]);
  const f = await reserve(sp.ws, 'subscription', 'pro', null, 12000, at);
  return b.outcome === 'replace' && b.payment_id === a.payment_id && still.status === 'pending' && c.outcome === 'created'
    && d.outcome === 'replace' && d.payment_id === c.payment_id && e[0].ok === true && f.outcome === 'created' && f.payment_id !== a.payment_id;
});
await check('EC-PAY-03 : `subscription` et `upgrade` ne peuvent pas être en attente ensemble (index unique), crédits et formule le peuvent', async () => {
  const sp = await space();
  await db.query(`insert into public.payments (workspace_id,purpose,plan_code,amount_xaf,idempotency_key) values ($1,'subscription','starter',5000,gen_random_uuid())`, [sp.ws]);
  const dup = await fails(() => db.query(`insert into public.payments (workspace_id,purpose,plan_code,amount_xaf,idempotency_key) values ($1,'upgrade','pro',7000,gen_random_uuid())`, [sp.ws]), /unique|duplicate/i);
  const cred = await db.query(`insert into public.payments (workspace_id,purpose,credits_qty,amount_xaf,idempotency_key) values ($1,'credits',2,2000,gen_random_uuid())`, [sp.ws]).then(() => true);
  const twoCred = await fails(() => db.query(`insert into public.payments (workspace_id,purpose,credits_qty,amount_xaf,idempotency_key) values ($1,'credits',3,3000,gen_random_uuid())`, [sp.ws]), /unique|duplicate/i);
  return dup && cred && twoCred;
});
await check('EC-PAY-03 : une session expirée n’est jamais renvoyée comme « existante » (à remplacer)', async () => {
  const sp = await space();
  const id = await pending(sp.ws, 'credits', null, 2, 2000, T('2027-01-06T10:00:00Z'));
  const later = await reserve(sp.ws, 'credits', null, 2, 2000, T('2027-01-06T12:00:00Z'));
  return later.outcome === 'replace' && later.payment_id === id;
});
await check('EC-PAY-03 : une demande qui n’a pas encore son adresse est renvoyée « existante » sans adresse ; attach_checkout est rejouable', async () => {
  const sp = await space();
  const at = T('2027-01-06T10:00:00Z');
  const a = await reserve(sp.ws, 'credits', null, 2, 2000, at);
  const b = await reserve(sp.ws, 'credits', null, 2, 2000, at);
  const att = await svc(`select public.attach_checkout($1,'cs_1','https://pay.example/c/1',$2) ok`, [a.payment_id, T('2027-01-06T11:00:00Z')]);
  const again = await svc(`select public.attach_checkout($1,'cs_1','https://pay.example/c/1',$2) ok`, [a.payment_id, T('2027-01-06T11:00:00Z')]);
  const other = await svc(`select public.attach_checkout($1,'cs_2','https://pay.example/c/2',$2) ok`, [a.payment_id, T('2027-01-06T11:00:00Z')]);
  const c = await reserve(sp.ws, 'credits', null, 2, 2000, at);
  return b.outcome === 'existing' && b.checkout_url === null && att[0].ok && again[0].ok && !other[0].ok && c.checkout_url === 'https://pay.example/c/1';
});

// ---- TR-PAY-05 : l'activation vient de la confirmation, une seule fois -----------------------------------------------
await check('TR-PAY-05 : première souscription = nouvelle ligne, mois qui commence le jour du paiement, 10 crédits', async () => {
  const sp = await space();
  const id = await pending(sp.ws, 'subscription', 'starter', null, 5000, T('2027-01-06T10:00:00Z'));
  const r = await confirm(id, { amount: 5000, debited: 5150, at: T('2027-01-06T10:05:00Z') });
  const p = await pay(id);
  const s = await lastSub(sp.ws);
  return r.outcome === 'applied' && r.changed && r.effect === 'subscribed' && r.plan_code === 'starter'
    && iso(s.period_start) === T('2027-01-06T10:05:00Z') && iso(s.period_end) === T('2027-02-06T10:05:00Z')
    && (await bal(sp.ws, 'monthly')) === 10 && p.status === 'succeeded' && Number(p.fees_xaf) === 150 && Number(p.debited_xaf) === 5150 && p.fee_charge_mode === 'ADD_ON';
});
await check('TR-PAY-05 / TR-SEC-05 : cinq confirmations du même paiement (rejeu) = un seul effet', async () => {
  const sp = await space();
  const id = await pending(sp.ws, 'subscription', 'pro', null, 12000, T('2027-01-06T10:00:00Z'));
  const tx = 'tx_same';
  const out = [];
  for (let i = 0; i < 5; i++) out.push(await confirm(id, { amount: 12000, tx, at: T(`2027-01-06T10:0${i}:00Z`) }));
  return out.filter((r) => r.outcome === 'applied').length === 1 && out.filter((r) => r.outcome === 'already_succeeded').length === 4
    && (await subCount(sp.ws)) === 1 && (await bal(sp.ws)) === 15 && (await ledgerOf(sp.ws, 'grant_monthly')).length === 1;
});
await check('TR-PAY-05 : un paiement expiré ou échoué est confirmé quand même (argent reçu jamais perdu en silence)', async () => {
  const sp = await space();
  const a = await pending(sp.ws, 'credits', null, 2, 2000, T('2027-01-06T10:00:00Z'));
  await svc(`select public.expire_payment($1,$2)`, [a, T('2027-01-06T12:00:00Z')]);
  const ra = await confirm(a, { amount: 2000, at: T('2027-01-06T13:00:00Z') });
  const b = await pending(sp.ws, 'credits', null, 3, 3000, T('2027-01-06T14:00:00Z'));
  await svc(`select public.fail_payment($1,$2)`, [b, T('2027-01-06T14:30:00Z')]);
  const rb = await confirm(b, { amount: 3000, at: T('2027-01-06T15:00:00Z') });
  return ra.outcome === 'applied' && rb.outcome === 'applied' && (await bal(sp.ws, 'purchased')) === 5;
});
await check('TR-PAY-05 : paiement inconnu = not_found, rien d’écrit', async () => {
  const r = await confirm(randomUUID(), { amount: 1000, at: T('2027-01-06T10:00:00Z') });
  return r.outcome === 'not_found' && r.changed === false;
});
await check('TR-PAY-05 : achat de crédits = une ligne purchase, compartiment acheté, sans échéance, liée au paiement', async () => {
  const sp = await space();
  const id = await pending(sp.ws, 'credits', null, 7, 7000, T('2027-01-06T10:00:00Z'));
  const r = await confirm(id, { amount: 7000, at: T('2027-01-06T10:05:00Z') });
  const rows = await ledgerOf(sp.ws, 'purchase');
  return r.effect === 'credits_purchased' && r.credits_added === 7 && rows.length === 1 && rows[0].bucket === 'purchased'
    && rows[0].amount === 7 && rows[0].period_end === null && rows[0].payment_id === id && (await subCount(sp.ws)) === 0;
});

// ---- EC-PAY-04 / 05 : revue manuelle ---------------------------------------------------------------------------------
await check('EC-PAY-04 : montant relu différent = manual + motif, aucune activation, aucun crédit', async () => {
  const sp = await space();
  const id = await pending(sp.ws, 'subscription', 'pro', null, 12000, T('2027-01-06T10:00:00Z'));
  const r = await confirm(id, { amount: 7000, at: T('2027-01-06T10:05:00Z') });
  const p = await pay(id);
  const again = await confirm(id, { amount: 12000, at: T('2027-01-06T10:06:00Z') });
  return r.outcome === 'manual' && r.reason === 'amount_mismatch' && r.changed && p.status === 'manual' && /amount_mismatch/.test(p.review_reason)
    && (await subCount(sp.ws)) === 0 && (await bal(sp.ws)) === 0 && again.outcome === 'manual' && again.changed === false && (await subCount(sp.ws)) === 0;
});
await check('EC-PAY-04 : devise relue différente, ou débité inférieur au demandé = manual, aucune activation', async () => {
  const sp = await space();
  const a = await pending(sp.ws, 'credits', null, 2, 2000, T('2027-01-06T10:00:00Z'));
  const ra = await confirm(a, { amount: 2000, cur: 'XOF', at: T('2027-01-06T10:05:00Z') });
  const sp2 = await space();
  const b = await pending(sp2.ws, 'credits', null, 2, 2000, T('2027-01-06T10:00:00Z'));
  const rb = await confirm(b, { amount: 2000, debited: 1500, at: T('2027-01-06T10:05:00Z') });
  return ra.reason === 'currency_mismatch' && rb.reason === 'debited_invalid' && (await bal(sp.ws)) === 0 && (await bal(sp2.ws)) === 0;
});
await check('EC-PAY-05 : paiement dont l’espace n’existe plus = manual (workspace_missing), aucun effet ; l’espace ne peut pas être supprimé tant qu’il a un paiement', async () => {
  const sp = await space();
  const id = await pending(sp.ws, 'credits', null, 2, 2000, T('2027-01-06T10:00:00Z'));
  const blocked = await fails(() => db.query(`delete from public.workspaces where id=$1`, [sp.ws]), /foreign key|violates/i);
  // On simule l'espace introuvable : la clé étrangère est retirée le temps du test (transaction annulée ensuite).
  let r;
  await db.exec('begin');
  await db.exec(`alter table public.payments drop constraint payments_workspace_id_fkey`);
  await db.exec(`alter table public.payment_proofs drop constraint if exists payment_proofs_workspace_id_fkey`);
  await db.query(`delete from public.workspaces where id=$1`, [sp.ws]).catch(() => {});
  r = await svc(`select * from public.confirm_payment($1,$2,2000,'XAF',2000,$3,'ADD_ON','mtn')`, [id, 'tx_ws_gone', T('2027-01-06T10:05:00Z')]).then((x) => x[0]).catch((e) => ({ err: e.message }));
  await db.exec('rollback');
  return blocked && r.outcome === 'manual' && r.reason === 'workspace_missing';
});
await check('EC-PAY-04 : un même identifiant de transaction ne sert qu’à un seul paiement (le second = manual)', async () => {
  const a = await space();
  const b = await space();
  const ia = await pending(a.ws, 'credits', null, 2, 2000, T('2027-01-06T10:00:00Z'));
  const ib = await pending(b.ws, 'credits', null, 2, 2000, T('2027-01-06T10:00:00Z'));
  const ra = await confirm(ia, { amount: 2000, tx: 'tx_unique', at: T('2027-01-06T10:05:00Z') });
  const rb = await confirm(ib, { amount: 2000, tx: 'tx_unique', at: T('2027-01-06T10:06:00Z') });
  const pb = await pay(ib);
  return ra.outcome === 'applied' && rb.outcome === 'manual' && rb.reason === 'transaction_already_used' && pb.provider_payment_id === null
    && (await bal(b.ws)) === 0 && (await bal(a.ws)) === 2;
});

// ---- TR-PAY-08 / décisions : période et crédits ----------------------------------------------------------------------
await check('TR-PAY-08 : paiement pendant l’essai = le mois commence au paiement, les crédits d’essai restent jusqu’à la fin prévue de l’essai', async () => {
  const sp = await space();
  const t0 = T('2027-01-06T10:00:00Z');
  await svc(`select public.start_trial($1,$2,$3)`, [sp.ws, sp.owner, t0]);
  const trial = await one(`select * from public.billing_settings()`);
  const trialEnd = await one(`select period_end from public.subscriptions where workspace_id=$1`, [sp.ws]);
  const id = await pending(sp.ws, 'subscription', 'starter', null, 5000, T('2027-01-07T10:00:00Z'));
  const r = await confirm(id, { amount: 5000, at: T('2027-01-07T10:05:00Z') });
  const during = await bal(sp.ws, 'monthly');
  const justBefore = await settle(sp.ws, T(ms(trialEnd.period_end) - 1000));
  const afterTrial = await settle(sp.ws, T(ms(trialEnd.period_end) + 3600e3));
  const kept = await bal(sp.ws, 'monthly');
  const s = await lastSub(sp.ws);
  return r.effect === 'subscribed' && during === trial.trial_visuals + 10 && justBefore[0].expired === 0
    && afterTrial[0].expired === trial.trial_visuals && kept === 10 && iso(s.period_start) === T('2027-01-07T10:05:00Z') && (await subCount(sp.ws)) === 2;
});
await check('TR-PAY-08 : reserve_credits et release_credits respectent deux échéances (essai échu expire, crédits de la formule restent)', async () => {
  const sp = await space();
  const now = Date.now();
  await sub(sp.ws, 'starter', T(now - 2 * 86400e3), T(now + 20 * 86400e3));
  const monthEnd = (await one(`select month_end from private.billing_month($1,$2)`, [T(now - 2 * 86400e3), T(now)])).month_end;
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,period_end) values ($1,'monthly','trial',3,$2),($1,'monthly','grant_monthly',10,$3)`,
    [sp.ws, T(now - 3600e3), iso(monthEnd)]);
  const tooMany = (await svc(`select private.reserve_credits($1,13,$2) ok`, [sp.ws, randomUUID()]))[0].ok;
  const expired = await ledgerOf(sp.ws, 'expire');
  const job = randomUUID();
  const ten = (await svc(`select private.reserve_credits($1,10,$2) ok`, [sp.ws, job]))[0].ok;
  const back = (await svc(`select private.release_credits($1) n`, [job]))[0].n;
  return tooMany === false && expired.length === 1 && expired[0].amount === -3 && ten === true && back === 10 && (await bal(sp.ws, 'monthly')) + (await bal(sp.ws, 'bonus')) === 10;
});
await check('TR-PAY-08 (aucun paiement d’avance) : pendant une période payée, `subscription` est refusée pour TOUTE formule, la même comprise', async () => {
  const sp = await space();
  await sub(sp.ws, 'pro', T('2027-01-06T10:00:00Z'), T('2027-02-06T10:00:00Z'));
  const at = T('2027-01-20T10:00:00Z');
  const same = await reserve(sp.ws, 'subscription', 'pro', null, 12000, at);
  const lower = await reserve(sp.ws, 'subscription', 'starter', null, 5000, at);
  const higher = await reserve(sp.ws, 'subscription', 'business', null, 25000, at);
  const n = Number((await one(`select count(*) n from public.payments where workspace_id=$1`, [sp.ws])).n);
  return same.reason === 'period_in_progress' && lower.reason === 'period_in_progress' && higher.reason === 'period_in_progress' && n === 0;
});
await check('TR-PAY-08 (aucun paiement d’avance) : l’essai en cours n’est pas une période payée, payer reste permis', async () => {
  const sp = await space();
  await svc(`select public.start_trial($1,$2,$3)`, [sp.ws, sp.owner, T('2027-01-06T10:00:00Z')]);
  const r = await reserve(sp.ws, 'subscription', 'starter', null, 5000, T('2027-01-07T10:00:00Z'));
  return r.outcome === 'created';
});
await check('TR-PAY-08 (aucun paiement d’avance) : une `subscription` confirmée alors qu’une période payée est en cours (course) = manual, rien écrasé, aucune ligne ajoutée', async () => {
  const same = await space();
  const idSame = await pending(same.ws, 'subscription', 'pro', null, 12000, T('2027-02-10T10:00:00Z'));
  await sub(same.ws, 'pro', T('2027-02-10T10:01:00Z'), T('2027-03-10T10:01:00Z'));
  const r = await confirm(idSame, { amount: 12000, at: T('2027-02-10T10:05:00Z') });
  const s = await lastSub(same.ws);
  return r.outcome === 'manual' && r.reason === 'period_in_progress' && r.effect === 'none' && iso(s.period_end) === T('2027-03-10T10:01:00Z')
    && (await subCount(same.ws)) === 1 && (await pay(idSame)).status === 'manual' && (await bal(same.ws)) === 0;
});
await check('EC-PAY-09 : période née un 31 (31/01 → 28/02, 31/03 → 30/04, 30/01 → 28/02, 29/02 en année bissextile) : le mois civil est complet et la montée n’est jamais bloquée', async () => {
  for (const [start, end] of [['2027-01-31T10:00:00Z', '2027-02-28T10:00:00Z'], ['2027-03-31T10:00:00Z', '2027-04-30T10:00:00Z'],
    ['2027-01-30T10:00:00Z', '2027-02-28T10:00:00Z'], ['2028-01-31T10:00:00Z', '2028-02-29T10:00:00Z'], ['2027-05-31T23:59:00Z', '2027-06-30T23:59:00Z']]) {
    const sp = await space();
    const id = await pending(sp.ws, 'subscription', 'starter', null, 5000, T(start));
    const r = await confirm(id, { amount: 5000, at: T(start) });
    if (iso(r.period_end) !== T(end)) return false;
    for (const at of [start, T(ms(start) + 10 * 86400e3), T(ms(end) - 1000)]) {
      const up = await reserve(sp.ws, 'upgrade', 'pro', null, 7000, T(at));
      if (up.outcome !== 'created') return false;
      await svc(`select public.expire_payment($1,$2)`, [up.payment_id, T(at)]);
    }
  }
  return true;
});
await check('TR-PAY-08 : après la fin (délai de grâce compris), le nouveau mois part du jour du paiement, formule moins chère ou plus chère', async () => {
  const cheaper = await space();
  await sub(cheaper.ws, 'pro', T('2027-01-01T10:00:00Z'), T('2027-02-01T10:00:00Z'), 'grace');
  const a = await pending(cheaper.ws, 'subscription', 'starter', null, 5000, T('2027-02-03T10:00:00Z'));
  const ra = await confirm(a, { amount: 5000, at: T('2027-02-03T10:05:00Z') });
  const sa = await lastSub(cheaper.ws);
  const dearer = await space();
  await sub(dearer.ws, 'starter', T('2027-01-01T10:00:00Z'), T('2027-02-01T10:00:00Z'), 'grace');
  const b = await pending(dearer.ws, 'subscription', 'business', null, 25000, T('2027-02-03T10:00:00Z'));
  const rb = await confirm(b, { amount: 25000, at: T('2027-02-03T10:05:00Z') });
  const sb = await lastSub(dearer.ws);
  return ra.effect === 'subscribed' && sa.plan_code === 'starter' && iso(sa.period_start) === T('2027-02-03T10:05:00Z') && iso(sa.period_end) === T('2027-03-03T10:05:00Z')
    && rb.effect === 'subscribed' && sb.plan_code === 'business' && iso(sb.period_start) === T('2027-02-03T10:05:00Z') && (await subCount(cheaper.ws)) === 2;
});
await check('EC-PAY-06 : autre formule payée au plein prix alors qu’une période est en cours (course) = manual, rien écrasé ni perdu', async () => {
  const sp = await space();
  const id = await pending(sp.ws, 'subscription', 'pro', null, 12000, T('2027-02-10T10:00:00Z'));   // demandée quand rien n'était en cours
  await sub(sp.ws, 'starter', T('2027-02-10T10:01:00Z'), T('2027-03-10T10:01:00Z'));                // un autre paiement a activé Starter entre-temps
  const before = await lastSub(sp.ws);
  const r = await confirm(id, { amount: 12000, at: T('2027-02-10T10:05:00Z') });
  const after = await lastSub(sp.ws);
  return r.outcome === 'manual' && r.reason === 'period_in_progress' && after.id === before.id && after.plan_code === 'starter'
    && iso(after.period_end) === T('2027-03-10T10:01:00Z') && (await pay(id)).status === 'manual' && (await subCount(sp.ws)) === 1;
});
await check('EC-PAY-07 : rien ne se programme : aucune colonne de programmation, et aucune autre formule n’est acceptée pendant la période', async () => {
  const sp = await space();
  await sub(sp.ws, 'pro', T('2027-01-06T10:00:00Z'), T('2027-02-06T10:00:00Z'));
  const lower = await reserve(sp.ws, 'subscription', 'starter', null, 5000, T('2027-01-20T10:00:00Z'));
  const cols = await q(`select column_name from information_schema.columns where table_schema='public' and table_name in ('payments','subscriptions') and column_name ~* '(sched|next_plan|pending_plan|downgrade)'`);
  return lower.reason === 'period_in_progress' && cols.length === 0;
});
await check('EC-PAY-07 : après la fin de sa période, le client choisit librement une formule moins chère (aucune formule inférieure n’est jamais retenue)', async () => {
  const sp = await space();
  await sub(sp.ws, 'pro', T('2027-01-06T10:00:00Z'), T('2027-02-06T10:00:00Z'), 'grace');
  const r = await reserve(sp.ws, 'subscription', 'starter', null, 5000, T('2027-02-08T10:00:00Z'));
  return r.outcome === 'created';
});

// ---- Montée : Starter vers Pro, 7 000 F et +5 crédits ----------------------------------------------------------------
async function awa() {
  const sp = await space();
  await sub(sp.ws, 'starter', T('2027-01-06T10:00:00Z'), T('2027-02-06T10:00:00Z'));
  await settle(sp.ws, T('2027-01-10T10:00:00Z'));
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount,generation_job_id) values ($1,'monthly','reserve',-4,gen_random_uuid())`, [sp.ws]);
  return sp;
}
await check('TR-PAY-08 : montée Starter vers Pro = 7 000 F, Pro actif, fin inchangée (6 février), Awa a 6 crédits et en a 11, jamais 15', async () => {
  const sp = await awa();
  const had = await bal(sp.ws);
  const first = await lastSub(sp.ws);
  const id = await pending(sp.ws, 'upgrade', 'pro', null, 7000, T('2027-01-23T10:00:00Z'));
  const r = await confirm(id, { amount: 7000, at: T('2027-01-23T10:05:00Z') });
  const s = await lastSub(sp.ws);
  const grants = await ledgerOf(sp.ws, 'grant_monthly');
  await settle(sp.ws, T('2027-01-24T10:00:00Z'));
  return had === 6 && r.effect === 'upgraded' && r.credits_added === 5 && (await bal(sp.ws)) === 11 && s.id === first.id && s.plan_code === 'pro'
    && iso(s.period_end) === T('2027-02-06T10:00:00Z') && iso(s.period_start) === T('2027-01-06T10:00:00Z')
    && grants.length === 2 && grants[1].amount === 5 && iso(grants[1].period_end) === iso(grants[0].period_end) && (await bal(sp.ws)) === 11;
});
await check('TR-PAY-08 : montée sans règlement préalable du mois : le mois est d’abord attribué (10), puis +5 (total 15), jamais perdu', async () => {
  const sp = await space();
  await sub(sp.ws, 'starter', T('2027-01-06T10:00:00Z'), T('2027-02-06T10:00:00Z'));
  const id = await pending(sp.ws, 'upgrade', 'pro', null, 7000, T('2027-01-23T10:00:00Z'));
  await confirm(id, { amount: 7000, at: T('2027-01-23T10:05:00Z') });
  return (await bal(sp.ws)) === 15 && (await ledgerOf(sp.ws, 'grant_monthly')).length === 2;
});
await check('TR-PAY-08 : après la montée puis la fin de la période, le mois suivant coûte 12 000 F, part du jour du paiement et donne 15 crédits', async () => {
  const sp = await awa();
  const up = await pending(sp.ws, 'upgrade', 'pro', null, 7000, T('2027-01-23T10:00:00Z'));
  await confirm(up, { amount: 7000, at: T('2027-01-23T10:05:00Z') });
  const early = await reserve(sp.ws, 'subscription', 'pro', null, 12000, T('2027-01-30T10:00:00Z'));
  const ren = await reserve(sp.ws, 'subscription', 'pro', null, 12000, T('2027-02-07T10:00:00Z'));
  const r = await confirm(ren.payment_id, { amount: 12000, at: T('2027-02-07T10:05:00Z') });
  const s = await lastSub(sp.ws);
  return early.reason === 'period_in_progress' && ren.outcome === 'created' && r.effect === 'subscribed' && iso(s.period_start) === T('2027-02-07T10:05:00Z')
    && iso(s.period_end) === T('2027-03-07T10:05:00Z') && (await bal(sp.ws)) === 15 && (await subCount(sp.ws)) === 2;
});
await check('EC-PAY-06 : montée payée APRÈS la fin de l’abonnement = manual, rien n’est activé, aucun crédit (décision de la personne)', async () => {
  const sp = await space();
  await sub(sp.ws, 'starter', T('2027-01-06T10:00:00Z'), T('2027-02-06T00:00:00Z'));
  const id = await pending(sp.ws, 'upgrade', 'pro', null, 7000, T('2027-02-05T23:58:00Z'));
  const r = await confirm(id, { amount: 7000, at: T('2027-02-06T00:03:00Z') });
  const s = await lastSub(sp.ws);
  return r.outcome === 'manual' && r.reason === 'upgrade_after_period_end' && s.plan_code === 'starter' && (await pay(id)).status === 'manual'
    && (await ledgerOf(sp.ws, 'grant_monthly')).length === 0;
});
await check('EC-PAY-06 : montée refusée à la demande sans abonnement en cours, ou vers une formule non supérieure ; montant recalculé (7 000)', async () => {
  const none = await space();
  const a = await reserve(none.ws, 'upgrade', 'pro', null, 7000, T('2027-01-23T10:00:00Z'));
  const sp = await space();
  await sub(sp.ws, 'pro', T('2027-01-06T10:00:00Z'), T('2027-02-06T10:00:00Z'));
  const b = await reserve(sp.ws, 'upgrade', 'starter', null, 1, T('2027-01-23T10:00:00Z'));
  const c = await reserve(sp.ws, 'upgrade', 'pro', null, 1, T('2027-01-23T10:00:00Z'));
  const d = await reserve(sp.ws, 'upgrade', 'business', null, 12000, T('2027-01-23T10:00:00Z'));
  const e = await reserve(sp.ws, 'upgrade', 'business', null, 13000, T('2027-01-23T10:00:00Z'));
  return a.reason === 'no_subscription' && b.reason === 'not_higher_plan' && c.reason === 'not_higher_plan' && d.reason === 'amount_mismatch' && e.outcome === 'created';
});
await check('EC-PAY-06 : montée dont la formule de départ ou la fin de période a changé depuis la demande = manual (upgrade_stale)', async () => {
  const sp = await space();
  await sub(sp.ws, 'starter', T('2027-01-06T10:00:00Z'), T('2027-02-06T10:00:00Z'));
  const id = await pending(sp.ws, 'upgrade', 'pro', null, 7000, T('2027-01-23T10:00:00Z'));
  await db.query(`update public.subscriptions set period_end=$2 where workspace_id=$1`, [sp.ws, T('2027-03-06T10:00:00Z')]);   // un renouvellement est passé entre-temps
  const r = await confirm(id, { amount: 7000, at: T('2027-01-23T10:05:00Z') });
  const s = await lastSub(sp.ws);
  return r.outcome === 'manual' && r.reason === 'upgrade_stale' && s.plan_code === 'starter';
});
await check('TR-PAY-08 (protection) : fin d’abonnement au-delà du mois en cours (donnée ancienne, don de l’administration) = montée refusée à la demande et manual à la confirmation', async () => {
  const sp = await space();
  await sub(sp.ws, 'starter', T('2027-01-06T10:00:00Z'), T('2027-03-06T10:00:00Z'));
  const refused = await reserve(sp.ws, 'upgrade', 'pro', null, 7000, T('2027-01-23T10:00:00Z'));
  // Demande née avant que la fin soit repoussée : la confirmation refuse aussi.
  const id = randomUUID();
  await db.query(`insert into public.payments (id,workspace_id,purpose,plan_code,amount_xaf,idempotency_key,from_plan_code,from_period_end)
    values ($1,$2,'upgrade','pro',7000,gen_random_uuid(),'starter',$3)`, [id, sp.ws, T('2027-03-06T10:00:00Z')]);
  const r = await confirm(id, { amount: 7000, at: T('2027-01-23T10:05:00Z') });
  const s = await lastSub(sp.ws);
  return refused.reason === 'upgrade_period_too_long' && r.outcome === 'manual' && r.reason === 'upgrade_period_too_long'
    && s.plan_code === 'starter' && (await ledgerOf(sp.ws, 'grant_monthly')).length === 0;
});

// ---- Relecture, notifications, webhooks ----------------------------------------------------------------------------------
await check('TR-PAY-05 : liste des paiements à relire (en attente, non relus) et marque de relecture', async () => {
  const sp = await space();
  const id = await pending(sp.ws, 'credits', null, 2, 2000, T('2027-01-06T10:00:00Z'));
  const before = (await svc(`select * from public.payments_to_review($1,50)`, [T('2027-01-06T10:10:00Z')])).map((r) => r.id);
  const tooSoon = (await svc(`select * from public.payments_to_review($1,50)`, [T('2020-01-01T00:00:00Z')])).map((r) => r.id);
  await svc(`select public.mark_payment_checked($1,$2)`, [id, T('2027-01-06T10:09:00Z')]);
  const recheck = (await svc(`select * from public.payments_to_review($1,50)`, [T('2027-01-06T10:08:00Z')])).map((r) => r.id);
  return before.includes(id) && !tooSoon.includes(id) && !recheck.includes(id);
});
await check('EC-PAY-02 : plus de paiements que le lot, deux passes : chaque ligne relue passe derrière, toutes sont relues (pas de famine)', async () => {
  const ids = [];
  for (let n = 0; n < 3; n += 1) ids.push(await pending((await space()).ws, 'credits', null, 2, 2000, T(`2027-01-06T10:0${n}:00Z`)));
  // L'identifiant le plus petit appartient à la plus ancienne : l'ancien tri par identifiant la remettrait toujours en tête.
  const low = '00000000-0000-4000-8000-0000000000a1';
  await db.query(`update public.payments set id = $1 where id = $2`, [low, ids[0]]);
  ids[0] = low;
  const mine = async (before) =>
    (await svc(`select * from public.payments_to_review($1,1000)`, [before])).map((r) => r.id).filter((id) => ids.includes(id));
  const first = await mine(T('2027-01-06T11:00:00Z'));
  await svc(`select public.mark_payment_checked($1,$2)`, [ids[0], T('2027-01-06T11:00:00Z')]);
  const second = await mine(T('2027-01-06T11:05:00Z'));
  // Lot borné de 2 sur TOUTES les lignes en attente : deux passes lisent des lignes différentes, jamais les deux mêmes.
  const lot = (before) => svc(`select * from public.payments_to_review($1,2)`, [before]).then((rows) => rows.map((r) => r.id));
  const pass1 = await lot(T('2027-01-06T12:00:00Z'));
  for (const id of pass1) await svc(`select public.mark_payment_checked($1,$2)`, [id, T('2027-01-06T12:00:00Z')]);
  const pass2 = await lot(T('2027-01-06T12:05:00Z'));
  const disjoint = pass1.length === 2 && pass2.length === 2 && pass2.every((id) => !pass1.includes(id));
  return first.length === 3 && second.length === 3 && second[second.length - 1] === ids[0] && second[0] === ids[1] && disjoint;
});
await check('EC-PAY-02 : webhooks à reprendre : un webhook déjà essayé passe derrière ceux qui ne l’ont jamais été', async () => {
  const hashes = ['d', 'e', 'f'].map((c) => c.repeat(64));
  const rows = [];
  for (const h of hashes) rows.push((await svc(`select * from public.record_saspay_webhook($1,'transaction.success',$2,'tx_f','ref_f')`, [h, T('2027-01-06T10:00:00Z')]))[0].id);
  const low = '00000000-0000-4000-8000-0000000000b1';
  await db.query(`update private.saspay_webhooks set id = $1 where id = $2`, [low, rows[0]]);
  rows[0] = low;
  await svc(`select public.finish_saspay_webhook($1,false,$2,'no_candidate')`, [low, T('2027-01-06T10:01:00Z')]);
  const todo = (await svc(`select * from public.saspay_webhooks_to_retry($1,1000)`, [T('2027-01-06T11:00:00Z')])).map((r) => r.id).filter((id) => rows.includes(id));
  await db.query(`delete from private.saspay_webhooks where id = any($1)`, [rows]);
  return todo.length === 3 && todo[todo.length - 1] === low;
});
await check('TR-PAY-05 : reçu et alerte ne partent qu’une fois (mark_payment_notified vrai puis faux)', async () => {
  const sp = await space();
  const id = await pending(sp.ws, 'credits', null, 2, 2000, T('2027-01-06T10:00:00Z'));
  const a = (await svc(`select public.mark_payment_notified($1,'receipt',$2) ok`, [id, T('2027-01-06T10:05:00Z')]))[0].ok;
  const b = (await svc(`select public.mark_payment_notified($1,'receipt',$2) ok`, [id, T('2027-01-06T10:06:00Z')]))[0].ok;
  const c = (await svc(`select public.mark_payment_notified($1,'alert',$2) ok`, [id, T('2027-01-06T10:06:00Z')]))[0].ok;
  const bad = await fails(() => svc(`select public.mark_payment_notified($1,'sms',$2)`, [id, T('2027-01-06T10:06:00Z')]), /obligatoires/);
  return a && !b && c && bad;
});
await check('TR-PAY-05 : webhook reçu une fois, rejeu sans doublon, retraitable après échec, clos après succès', async () => {
  const h = 'a'.repeat(64);
  const first = (await svc(`select * from public.record_saspay_webhook($1,'transaction.success',$2,'tx_9','ref_9')`, [h, T('2027-01-06T10:00:00Z')]))[0];
  const again = (await svc(`select * from public.record_saspay_webhook($1,'transaction.success',$2,'tx_9','ref_9')`, [h, T('2027-01-06T10:00:01Z')]))[0];
  const failed = (await svc(`select public.finish_saspay_webhook($1,false,$2,'SasPay injoignable') ok`, [first.id, T('2027-01-06T10:00:02Z')]))[0].ok;
  const todo = (await svc(`select * from public.saspay_webhooks_to_retry($1,50)`, [T('2027-01-06T10:01:00Z')])).map((r) => r.id);
  const redo = (await svc(`select * from public.record_saspay_webhook($1,'transaction.success',$2,'tx_9','ref_9')`, [h, T('2027-01-06T10:00:03Z')]))[0];
  const done = (await svc(`select public.finish_saspay_webhook($1,true,$2) ok`, [first.id, T('2027-01-06T10:00:04Z')]))[0].ok;
  const todo2 = (await svc(`select * from public.saspay_webhooks_to_retry($1,50)`, [T('2027-01-06T10:01:00Z')])).map((r) => r.id);
  const row = await one(`select * from private.saspay_webhooks where id=$1`, [first.id]);
  const late = (await svc(`select public.finish_saspay_webhook($1,false,$2,'trop tard') ok`, [first.id, T('2027-01-06T10:00:05Z')]))[0].ok;
  return first.is_new && !again.is_new && again.id === first.id && failed && todo.includes(first.id) && redo.state === 'failed'
    && done && !todo2.includes(first.id) && row.state === 'processed' && row.attempts === 2 && !late;
});
await check('TR-SEC-05 : la table des webhooks ne contient ni numéro de téléphone ni corps brut', async () => {
  const cols = (await q(`select column_name from information_schema.columns where table_schema='private' and table_name='saspay_webhooks'`)).map((r) => r.column_name);
  return !cols.some((c) => /msisdn|phone|body$|raw|payload|email|name/i.test(c)) && cols.includes('body_sha256');
});

// ---- Droits : refus -------------------------------------------------------------------------------------------------------
await check('Droits : un client connecté ne peut appeler aucune fonction de paiement (confirm, reserve, attach, fail, expire, webhooks)', async () => {
  const sp = await space();
  const id = await pending(sp.ws, 'credits', null, 2, 2000, T('2027-01-06T10:00:00Z'));
  const calls = [
    [`select * from public.confirm_payment($1,'t',2000,'XAF',2000,now(),'ADD_ON','mtn')`, [id]],
    [`select * from public.reserve_checkout($1,'credits',2000,gen_random_uuid(),now(),null,2)`, [sp.ws]],
    [`select public.attach_checkout($1,'c','u',null)`, [id]],
    [`select public.fail_payment($1,now())`, [id]],
    [`select public.expire_payment($1,now())`, [id]],
    [`select * from public.payments_to_review(now(),10)`, []],
    [`select public.mark_payment_notified($1,'receipt',now())`, [id]],
    [`select * from public.record_saspay_webhook(repeat('b',64),'e',now(),'t','r')`, []],
    [`select * from private.confirm_payment($1,'t',2000,'XAF',2000,now(),'ADD_ON','mtn')`, [id]],
  ];
  for (const [sql, p] of calls) {
    for (const role of ['authenticated', 'anon']) {
      if (!(await denied(() => as(role, sp.owner, (tx) => tx.query(sql, p))))) return false;
    }
  }
  return true;
});
await check('Droits : un client ne lit ni raw_webhook, ni les identifiants du fournisseur, ni le motif interne ; il lit les colonnes utiles de ses paiements', async () => {
  const sp = await space();
  const id = await pending(sp.ws, 'credits', null, 2, 2000, T('2027-01-06T10:00:00Z'));
  const cols = 'id, purpose, amount_xaf, fees_xaf, debited_xaf, status, paid_at, plan_code, credits_qty, method, created_at';
  const own = await as('authenticated', sp.owner, async (tx) => (await tx.query(`select ${cols} from public.payments`)).rows);
  const refused = [];
  for (const c of ['raw_webhook', 'provider_checkout_id', 'provider_payment_id', 'idempotency_key', 'review_reason', 'checkout_url', 'from_plan_code', 'last_checked_at', 'receipt_sent_at', 'alert_sent_at', 'notice_attempted_at']) {
    refused.push(await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`select ${c} from public.payments`))));
  }
  const star = await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`select * from public.payments`)));
  return own.length === 1 && own[0].id === id && refused.every(Boolean) && star;
});
await check('Droits : un autre espace et un rôle insuffisant (éditeur) ne voient pas les paiements ; aucune écriture directe', async () => {
  const sp = await space();
  const other = await space();
  await pending(sp.ws, 'credits', null, 2, 2000, T('2027-01-06T10:00:00Z'));
  const foreign = await as('authenticated', other.owner, async (tx) => (await tx.query(`select id from public.payments`)).rows);
  const editor = await as('authenticated', sp.editor, async (tx) => (await tx.query(`select id from public.payments`)).rows);
  const write = await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`update public.payments set status='succeeded'`)));
  const wh = await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`select * from private.saspay_webhooks`)));
  return foreign.length === 0 && editor.length === 0 && write && wh;
});
await check('Droits : toute fonction private/public de 0034 est security definer ou invoker avec search_path vide, jamais exécutable par public', async () => {
  const names = ['reserve_checkout', 'attach_checkout', 'fail_payment', 'expire_payment', 'payments_to_review', 'mark_payment_checked', 'mark_payment_notified',
    'confirm_payment', 'record_saspay_webhook', 'finish_saspay_webhook', 'saspay_webhooks_to_retry'];
  const rows = await q(`select n.nspname s, p.proname, p.prosecdef, p.proconfig, has_function_privilege('public', p.oid, 'execute') pub,
      has_function_privilege('authenticated', p.oid, 'execute') auth, has_function_privilege('service_role', p.oid, 'execute') svc
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proname = any($1) and n.nspname in ('private','public')`, [names]);
  return rows.length === names.length * 2 && rows.every((r) => (r.proconfig ?? []).some((c) => /^search_path=("")?$/.test(c)) && !r.pub && !r.auth && r.svc
    && (r.s === 'private' ? r.prosecdef : !r.prosecdef));
});

console.log(results.join('\n'));
console.log(`\n${pass} réussis, ${fail} échoués`);
process.exit(fail === 0 ? 0 : 1);
