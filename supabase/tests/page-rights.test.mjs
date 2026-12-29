// Tests de la migration 0038 : droit de publicité d'une Page (can_advertise) et date de lecture de WhatsApp — PGlite.
// Usage : node supabase/tests/page-rights.test.mjs <dossier contenant node_modules/@electric-sql/pglite>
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
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
async function as(role, sub, fn) {
  return db.transaction(async (tx) => {
    await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [sub]);
    await tx.exec(`set local role ${role}`);
    return fn(tx);
  });
}
const denied = async (fn) => { try { await fn(); return false; } catch (e) { return /permission denied/i.test(e.message); } };

async function space() {
  const owner = randomUUID();
  await db.query(`insert into auth.users (id,email) values ($1,$2)`, [owner, `pr${owner}@test.cm`]);
  const ws = (await one(`select id from public.workspaces where owner_id=$1`, [owner])).id;
  const p = (await one(`insert into public.pages (workspace_id, meta_page_id) values ($1,'10001') returning id`, [ws])).id;
  return { owner, ws, p };
}

await check('EC-META-13 : can_advertise et whatsapp_checked_at existent, vides par défaut (inconnu, jamais lu)', async () => {
  const sp = await space();
  const row = await one(`select can_advertise, whatsapp_checked_at, whatsapp_linked from public.pages where id=$1`, [sp.p]);
  return row.can_advertise === null && row.whatsapp_checked_at === null && row.whatsapp_linked === false;
});
await check('EC-META-13 : le serveur écrit les deux colonnes (vrai, faux, puis inconnu)', async () => {
  const sp = await space();
  await db.query(`update public.pages set can_advertise = false, whatsapp_checked_at = now() where id=$1`, [sp.p]);
  const a = await one(`select can_advertise, whatsapp_checked_at is not null as lu from public.pages where id=$1`, [sp.p]);
  await db.query(`update public.pages set can_advertise = null where id=$1`, [sp.p]);
  const b = await one(`select can_advertise from public.pages where id=$1`, [sp.p]);
  return a.can_advertise === false && a.lu === true && b.can_advertise === null;
});
await check('EC-META-13 : le client lit les deux colonnes mais ne peut ni les écrire ni se donner le droit', async () => {
  const sp = await space();
  const read = await as('authenticated', sp.owner, (tx) => tx.query(`select can_advertise, whatsapp_checked_at from public.pages where id=$1`, [sp.p]));
  const w1 = await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`update public.pages set can_advertise = true where id=$1`, [sp.p])));
  const w2 = await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`update public.pages set whatsapp_checked_at = now() where id=$1`, [sp.p])));
  return read.rows.length === 1 && w1 && w2;
});

console.log(results.join('\n'));
console.log(`\n${pass} réussis, ${fail} échoués`);
process.exit(fail === 0 ? 0 : 1);
