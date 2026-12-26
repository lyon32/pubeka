// Tests de la migration 0031 (S23) : modifier le rendu d'un visuel est refusé, DANS la même transaction que l'écriture, quand une
// publicité le montre ou qu'une campagne qui l'utilise est en cours de publication — PGlite.
// PGlite n'a qu'UNE connexion : ces tests prouvent la règle, les refus distincts et les droits. La course réelle (deux connexions,
// verrou de la ligne du visuel pris par la bascule en « publishing ») est prouvée sur la vraie base :
// apps/web/server/db/visual-render-lock.int.test.ts.
// Usage : node supabase/tests/visual-render-lock.test.mjs <dossier contenant node_modules/@electric-sql/pglite>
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
const LAYERS = [{ role: 'headline', text: 'Ancien' }];
const NEW_LAYERS = [{ role: 'headline', text: 'Nouveau' }];
const pathsOf = (sp, tag) => ({ '4:5': `${sp.ws}/v/${tag}.4x5.png` });
async function visual(sp) {
  return (await one(
    `insert into public.visuals (workspace_id, kind, spec, layers, render_paths, scene_path, files_expire_at)
     values ($1,'image','{"version":1,"rev":0}'::jsonb,$2::jsonb,$3::jsonb,'p.png', now() + interval '7 days') returning id`,
    [sp.ws, JSON.stringify(LAYERS), JSON.stringify(pathsOf(sp, 'r0'))])).id;
}
const campaign = async (sp, v = null) =>
  (await one(`insert into public.campaigns (workspace_id,name,created_by,visual_id) values ($1,'C',$2,$3) returning id`, [sp.ws, sp.owner, v])).id;
const setStatus = (c, s) => db.query(`update public.campaigns set status=$2 where id=$1`, [c, s]);
const ad = (sp, c, v) =>
  db.query(`insert into public.ads (workspace_id,campaign_id,visual_id,format,status) values ($1,$2,$3,'4:5','paused')`, [sp.ws, c, v]);
const row = (id) => one(`select spec, layers, render_paths from public.visuals where id=$1`, [id]);
const edit = (sp, v, rev, layers, paths, ws = sp.ws) =>
  svc(`select public.update_visual_render($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb) n`,
    [v, ws, rev, JSON.stringify({ version: 1, rev }), JSON.stringify(layers), JSON.stringify(paths)]).then((r) => Number(r[0].n));
/** Le refus distinct : SQLSTATE 55006 (objet en cours d'utilisation), message `visual_published`. */
const published = (fn) => fails(fn, /visual_published/);
const unchanged = async (v) => {
  const r = await row(v);
  return r.spec.rev === 0 && JSON.stringify(r.layers) === JSON.stringify(LAYERS);
};

// --- Autorisé : personne ne montre ce visuel -------------------------------------------------------------------------------
await check('S23 modifier un visuel sans publicité ni publication : écrit, la version monte', async () => {
  const sp = await space(); const v = await visual(sp);
  const n = await edit(sp, v, 0, NEW_LAYERS, pathsOf(sp, 'r1'));
  const r = await row(v);
  return n === 1 && r.spec.rev === 1 && r.layers[0].text === 'Nouveau';
});
await check('S23 modifier un visuel d’une campagne encore brouillon : permis', async () => {
  const sp = await space(); const v = await visual(sp); await campaign(sp, v);
  return (await edit(sp, v, 0, NEW_LAYERS, pathsOf(sp, 'r1'))) === 1;
});

// --- Refusé : publicité qui le montre --------------------------------------------------------------------------------------
await check('S23 refus : une publicité du même espace montre le visuel → visual_published, rien n’est écrit', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp, v); await ad(sp, c, v);
  return (await published(() => edit(sp, v, 0, NEW_LAYERS, pathsOf(sp, 'r1')))) && (await unchanged(v));
});
await check('S23 refus : le refus passe avant la version périmée (version fausse sur un visuel publié = visual_published)', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp, v); await ad(sp, c, v);
  return published(() => edit(sp, v, 7, NEW_LAYERS, pathsOf(sp, 'r1')));
});

// --- Refusé : publication en cours, puis libéré à l'échec -----------------------------------------------------------------
await check('S23 refus : campagne en cours de publication (publishing) qui utilise le visuel → visual_published', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp, v); await setStatus(c, 'publishing');
  return (await published(() => edit(sp, v, 0, NEW_LAYERS, pathsOf(sp, 'r1')))) && (await unchanged(v));
});
await check('S23 publication échouée (publishing → error, aucune publicité) : la modification est libérée', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp, v); await setStatus(c, 'publishing');
  const blocked = await published(() => edit(sp, v, 0, NEW_LAYERS, pathsOf(sp, 'r1')));
  await setStatus(c, 'error');
  return blocked && (await edit(sp, v, 0, NEW_LAYERS, pathsOf(sp, 'r1'))) === 1;
});
await check('S23 publication abandonnée (publishing → error → draft) : la modification est libérée', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp, v);
  await setStatus(c, 'publishing'); await setStatus(c, 'error'); await setStatus(c, 'draft');
  return (await edit(sp, v, 0, NEW_LAYERS, pathsOf(sp, 'r1'))) === 1;
});
// --- Autre espace ----------------------------------------------------------------------------------------------------------
await check('S23 autre espace : la publicité d’un AUTRE espace ne bloque pas ; modifier avec l’espace d’un autre rend 0 et ne change rien', async () => {
  const a = await space(); const b = await space(); const v = await visual(a);
  const cb = await campaign(b); await ad(b, cb, v);
  const own = await edit(a, v, 0, NEW_LAYERS, pathsOf(a, 'r1'));
  const w = await visual(a); const cw = await campaign(a, w); await ad(a, cw, w);
  const foreign = await edit(b, w, 0, NEW_LAYERS, pathsOf(b, 'r1'), b.ws);
  return own === 1 && foreign === 0 && (await unchanged(w));
});

// --- Nouveau format : permis, sauf s'il réécrit un format déjà en ligne --------------------------------------------------
await check('S23 visuel publié : ajouter un nouveau format (mêmes calques, anciens chemins gardés) reste permis', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp, v); await ad(sp, c, v);
  const paths = { ...pathsOf(sp, 'r0'), '1:1': `${sp.ws}/v/r1.1x1.png` };
  const n = await edit(sp, v, 0, LAYERS, paths);
  const r = await row(v);
  return n === 1 && r.render_paths['1:1'] !== undefined && r.render_paths['4:5'] === pathsOf(sp, 'r0')['4:5'];
});
await check('S23 visuel publié : un nouveau format ne peut pas réécrire le 4:5 en ligne (autre chemin) → visual_published', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp, v); await ad(sp, c, v);
  const paths = { '4:5': `${sp.ws}/v/autre.4x5.png`, '1:1': `${sp.ws}/v/r1.1x1.png` };
  return (await published(() => edit(sp, v, 0, LAYERS, paths))) && (await unchanged(v));
});
await check('S23 visuel publié : retirer un format en ligne ou changer les calques en ajoutant un format → visual_published', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp, v); await ad(sp, c, v);
  const removed = await published(() => edit(sp, v, 0, LAYERS, { '1:1': `${sp.ws}/v/r1.1x1.png` }));
  const relabeled = await published(() => edit(sp, v, 0, NEW_LAYERS, { ...pathsOf(sp, 'r0'), '1:1': `${sp.ws}/v/r1.1x1.png` }));
  return removed && relabeled && (await unchanged(v));
});
await check('S23 publication en cours : ajouter un nouveau format reste permis aussi', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp, v); await setStatus(c, 'publishing');
  return (await edit(sp, v, 0, LAYERS, { ...pathsOf(sp, 'r0'), '9:16': `${sp.ws}/v/r1.9x16.png` })) === 1;
});

// --- Droits ----------------------------------------------------------------------------------------------------------------
await check('S23 refus : la fonction (public et private) n’est exécutable que par service_role (ni anon, ni authenticated)', async () => {
  const rows = await q(`select n.nspname s, has_function_privilege('anon', p.oid, 'execute') a,
      has_function_privilege('authenticated', p.oid, 'execute') u, has_function_privilege('service_role', p.oid, 'execute') sr,
      p.prosecdef sd, p.proconfig cfg
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public','private') and p.proname in ('update_visual_render','lock_visual_when_publishing')`);
  return rows.length === 3 && rows.every((r) => !r.a && !r.u) && rows.filter((r) => r.sr).length === 2
    && rows.every((r) => (r.cfg ?? []).some((c) => /^search_path=/.test(c)));
});
await check('S23 refus : un membre connecté (propriétaire) ne peut pas appeler la fonction (permission denied)', async () => {
  const sp = await space(); const v = await visual(sp);
  return denied(() => as('authenticated', sp.owner, (tx) =>
    tx.query(`select public.update_visual_render($1,$2,0,'{}'::jsonb,'[]'::jsonb,'{}'::jsonb)`, [v, sp.ws])));
});
await check('S23 refus : anon ne peut pas appeler la fonction (permission denied)', async () => {
  const sp = await space(); const v = await visual(sp);
  return denied(() => as('anon', randomUUID(), (tx) =>
    tx.query(`select public.update_visual_render($1,$2,0,'{}'::jsonb,'[]'::jsonb,'{}'::jsonb)`, [v, sp.ws])));
});

console.log(results.join('\n'));
console.log(`\n${pass} réussis, ${fail} échoués`);
process.exit(fail === 0 ? 0 : 1);
