// Tests de la migration 0029 (S23) : un visuel ne se rattache jamais à une campagne si ses fichiers sont supprimés, échus ou
// réservés par le ménage, et le ménage ne supprime jamais un visuel utilisé — PGlite.
// PGlite n'a qu'UNE connexion : ces tests prouvent les règles, les droits et les refus. La course réelle (N connexions au même
// instant, échange de deux campagnes) est prouvée sur la vraie base : apps/web/server/db/visual-campaign-concurrency.int.test.ts.
// Usage : node supabase/tests/visual-campaign.test.mjs <dossier contenant node_modules/@electric-sql/pglite>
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
const NOW = '2026-12-25T12:00:00Z';
const DAY = 86400000;
const at = (offsetMs) => new Date(Date.parse(NOW) + offsetMs).toISOString();
async function visual(sp, o = {}) {
  const r = await one(
    `insert into public.visuals (workspace_id, kind, spec, scene_path, files_expire_at) values ($1,$2,'{"version":1}'::jsonb,'p.png',$3) returning id`,
    [sp.ws, o.kind ?? 'image', o.expire === undefined ? at(7 * DAY) : o.expire]);
  return r.id;
}
const campaign = async (sp) =>
  (await one(`insert into public.campaigns (workspace_id,name,created_by) values ($1,'C',$2) returning id`, [sp.ws, sp.owner])).id;
const vis = (id) => one(`select * from public.visuals where id=$1`, [id]);
const camp = (id) => one(`select * from public.campaigns where id=$1`, [id]);
const use = async (sp, c, v, now = NOW) =>
  (await svc(`select * from public.use_visual_in_campaign($1,$2,$3,$4)`, [sp.ws, c, v, now]))[0];
const claim = (now = NOW, lease = 3600) => svc(`select * from public.claim_expired_visuals($1,200,$2)`, [now, lease]);

// --- Choix d'un visuel -----------------------------------------------------------------------------------------------------
await check('S23 choisir : visuel marqué utilisé et campagne rattachée dans la même opération', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  const r = await use(sp, c, v);
  return r.outcome === 'done' && r.released_visual_id === null && (await camp(c)).visual_id === v && (await vis(v)).used_in_campaign === true;
});
await check('S23 choisir deux fois le même visuel : idempotent (noop), version de la campagne inchangée', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  await use(sp, c, v);
  const before = (await camp(c)).version;
  const r = await use(sp, c, v);
  return r.outcome === 'noop' && (await camp(c)).version === before;
});
await check('S23 choisir efface la photo choisie (visual_source_id) : les deux sont exclusifs', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  const s = (await one(`insert into public.sources (workspace_id,type,file_path) values ($1,'image','x.jpg') returning id`, [sp.ws])).id;
  await db.query(`update public.campaigns set visual_source_id=$2 where id=$1`, [c, s]);
  await use(sp, c, v);
  const row = await camp(c);
  return row.visual_id === v && row.visual_source_id === null;
});
await check('S23 la base refuse visual_id ET visual_source_id ensemble (contrainte)', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  const s = (await one(`insert into public.sources (workspace_id,type,file_path) values ($1,'image','x.jpg') returning id`, [sp.ws])).id;
  return fails(() => db.query(`update public.campaigns set visual_id=$2, visual_source_id=$3 where id=$1`, [c, v, s]), /campaigns_visual_exclusive/);
});

// --- Refus explicites et distincts -----------------------------------------------------------------------------------------
await check('S23 refus visual_not_found : identifiant inconnu', async () => {
  const sp = await space(); const c = await campaign(sp);
  const r = await use(sp, c, randomUUID());
  return r.outcome === 'visual_not_found' && (await camp(c)).visual_id === null;
});
await check('S23 refus visual_not_found : visuel d’un AUTRE espace (aucune fuite, aucun verrou posé sur lui)', async () => {
  const a = await space(); const b = await space(); const vb = await visual(b); const c = await campaign(a);
  const r = await use(a, c, vb);
  return r.outcome === 'visual_not_found' && (await vis(vb)).used_in_campaign === false && (await camp(c)).visual_id === null;
});
await check('S23 refus campaign_not_found : identifiant inconnu', async () => {
  const sp = await space(); const v = await visual(sp);
  const r = await use(sp, randomUUID(), v);
  return r.outcome === 'campaign_not_found' && (await vis(v)).used_in_campaign === false;
});
await check('S23 refus campaign_not_found : campagne d’un AUTRE espace', async () => {
  const a = await space(); const b = await space(); const v = await visual(a); const cb = await campaign(b);
  const r = await use(a, cb, v);
  return r.outcome === 'campaign_not_found' && (await camp(cb)).visual_id === null;
});
await check('S23 refus campaign_not_editable : campagne verrouillée (editable = false)', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  await db.query(`update public.campaigns set editable=false where id=$1`, [c]);
  const r = await use(sp, c, v);
  return r.outcome === 'campaign_not_editable' && (await vis(v)).used_in_campaign === false;
});
await check('S23 refus campaign_not_editable : campagne en cours de publication', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  await db.query(`update public.campaigns set status='publishing' where id=$1`, [c]);
  const r = await use(sp, c, v);
  return r.outcome === 'campaign_not_editable' && (await camp(c)).visual_id === null;
});
await check('S23 ménage : fichiers supprimés (files_deleted_at) → gone / deleted', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  await db.query(`update public.visuals set files_deleted_at=$2 where id=$1`, [v, NOW]);
  const r = await use(sp, c, v);
  return r.outcome === 'gone' && r.reason === 'deleted' && (await camp(c)).visual_id === null && (await vis(v)).used_in_campaign === false;
});
await check('S23 ménage : réservé puis choisi = refus (gone / reserved), rien n’est écrit', async () => {
  const sp = await space(); const v = await visual(sp, { expire: at(-1000) }); const c = await campaign(sp);
  const claimed = await claim();
  const r = await use(sp, c, v);
  return claimed.some((x) => x.visual_id === v) && r.outcome === 'gone' && r.reason === 'reserved'
    && (await camp(c)).visual_id === null && (await vis(v)).used_in_campaign === false;
});
await check('S23 ménage : réservé, même une réservation périmée, refuse encore le choix (seul le ménage la reprend)', async () => {
  const sp = await space(); const v = await visual(sp, { expire: at(-20 * 3600 * 1000) }); const c = await campaign(sp);
  await claim(at(-10 * 3600 * 1000));
  const r = await use(sp, c, v);
  return r.outcome === 'gone' && r.reason === 'reserved';
});
await check('S23 ménage : échu (files_expire_at <= p_now, au dixième de seconde près) → gone / expired', async () => {
  const sp = await space(); const c = await campaign(sp);
  const exact = await visual(sp, { expire: NOW });
  const later = await visual(sp, { expire: at(1) });
  const r1 = await use(sp, c, exact);
  const r2 = await use(sp, c, later);
  return r1.outcome === 'gone' && r1.reason === 'expired' && r2.outcome === 'done';
});
await check('S23 sans date d’échéance (files_expire_at nul) : choisissable', async () => {
  const sp = await space(); const v = await visual(sp, { expire: null }); const c = await campaign(sp);
  return (await use(sp, c, v)).outcome === 'done';
});
await check('S23 un visuel déjà utilisé reste choisissable après son échéance (le ménage ne le prend jamais)', async () => {
  const sp = await space(); const v = await visual(sp); const c1 = await campaign(sp); const c2 = await campaign(sp);
  await use(sp, c1, v);
  await db.query(`update public.visuals set files_expire_at=$2 where id=$1`, [v, at(-DAY)]);
  const again = await use(sp, c1, v);
  const other = await use(sp, c2, v);
  return again.outcome === 'noop' && other.outcome === 'done' && (await claim()).every((x) => x.visual_id !== v);
});
await check('S23 ménage : choisi puis réservé = exclu (jamais réservé, jamais marqué supprimé)', async () => {
  const sp = await space(); const v = await visual(sp, { expire: at(1000) }); const c = await campaign(sp);
  await use(sp, c, v);
  const claimed = await claim(at(DAY));
  const confirmed = await svc(`select public.confirm_visuals_deleted($1::uuid[], $2) n`, [[v], NOW]);
  const row = await vis(v);
  return claimed.every((x) => x.visual_id !== v) && Number(confirmed[0].n) === 0 && row.files_purge_claimed_at === null && row.files_deleted_at === null;
});

// --- Remplacer, revenir à la photo, libérer --------------------------------------------------------------------------------
await check('S23 remplacer : l’ancien visuel est libéré avec 7 jours NEUFS (p_now + 7 j), plus utilisé', async () => {
  const sp = await space(); const v1 = await visual(sp, { expire: at(DAY) }); const v2 = await visual(sp); const c = await campaign(sp);
  await use(sp, c, v1);
  const later = at(3 * DAY);
  const r = await use(sp, c, v2, later);
  const old = await vis(v1);
  return r.outcome === 'done' && r.released_visual_id === v1 && old.used_in_campaign === false
    && Date.parse(old.files_expire_at) === Date.parse(later) + 7 * DAY && (await vis(v2)).used_in_campaign === true && (await camp(c)).visual_id === v2;
});
await check('S23 revenir à la photo (null) : visual_id nul, ancien visuel libéré', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  await use(sp, c, v);
  const r = await use(sp, c, null);
  return r.outcome === 'done' && r.released_visual_id === v && (await camp(c)).visual_id === null && (await vis(v)).used_in_campaign === false;
});
await check('S23 null sur une campagne sans visuel : noop', async () => {
  const sp = await space(); const c = await campaign(sp);
  return (await use(sp, c, null)).outcome === 'noop';
});
await check('S23 libération refusée tant qu’une AUTRE campagne utilise l’ancien visuel', async () => {
  const sp = await space(); const v1 = await visual(sp); const v2 = await visual(sp); const c1 = await campaign(sp); const c2 = await campaign(sp);
  await use(sp, c1, v1); await use(sp, c2, v1);
  const r = await use(sp, c1, v2);
  const old = await vis(v1);
  return r.outcome === 'done' && r.released_visual_id === null && old.used_in_campaign === true && Date.parse(old.files_expire_at) === Date.parse(at(7 * DAY));
});
await check('S23 libération refusée tant qu’une publicité (ads.visual_id) utilise l’ancien visuel', async () => {
  const sp = await space(); const v1 = await visual(sp); const v2 = await visual(sp); const c = await campaign(sp);
  await use(sp, c, v1);
  await db.query(`insert into public.ads (workspace_id, campaign_id, visual_id) values ($1,$2,$3)`, [sp.ws, c, v1]);
  const r = await use(sp, c, v2);
  return r.released_visual_id === null && (await vis(v1)).used_in_campaign === true;
});
await check('S23 échange en deux temps de deux campagnes : chaque visuel retrouve sa place, aucun n’est perdu', async () => {
  const sp = await space(); const v1 = await visual(sp); const v2 = await visual(sp); const a = await campaign(sp); const b = await campaign(sp);
  await use(sp, a, v1); await use(sp, b, v2);
  const r1 = await use(sp, a, v2);
  const r2 = await use(sp, b, v1);
  return r1.outcome === 'done' && r2.outcome === 'done' && (await camp(a)).visual_id === v2 && (await camp(b)).visual_id === v1
    && (await vis(v1)).used_in_campaign === true && (await vis(v2)).used_in_campaign === true;
});
await check('S23 supprimer une campagne brouillon libère son visuel (7 jours) s’il n’est plus utilisé', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  await use(sp, c, v);
  await db.query(`delete from public.campaigns where id=$1`, [c]);
  const row = await vis(v);
  return row.used_in_campaign === false && Date.parse(row.files_expire_at) > Date.now();
});
await check('S23 supprimer une campagne ne libère pas un visuel qu’une autre campagne utilise', async () => {
  const sp = await space(); const v = await visual(sp); const c1 = await campaign(sp); const c2 = await campaign(sp);
  await use(sp, c1, v); await use(sp, c2, v);
  await db.query(`delete from public.campaigns where id=$1`, [c1]);
  return (await vis(v)).used_in_campaign === true;
});
await check('S23 supprimer un espace entier (cascade) ne plante pas', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  await use(sp, c, v);
  await db.query(`delete from public.workspaces where id=$1`, [sp.ws]);
  return (await q(`select 1 from public.visuals where id=$1`, [v])).length === 0;
});

// --- Gardes de la base (écritures directes) --------------------------------------------------------------------------------
await check('S23 écriture directe : campagne ↔ visuel d’un autre espace refusée (23514)', async () => {
  const a = await space(); const b = await space(); const vb = await visual(b); const c = await campaign(a);
  return fails(() => db.query(`update public.campaigns set visual_id=$2 where id=$1`, [c, vb]), /23514|même espace/);
});
await check('S23 écriture directe : campagne ↔ visuel supprimé ou réservé refusée (23514)', async () => {
  const sp = await space(); const c = await campaign(sp);
  const v1 = await visual(sp); const v2 = await visual(sp);
  await db.query(`update public.visuals set files_deleted_at=$2 where id=$1`, [v1, NOW]);
  await db.query(`update public.visuals set files_purge_claimed_at=$2 where id=$1`, [v2, NOW]);
  return (await fails(() => db.query(`update public.campaigns set visual_id=$2 where id=$1`, [c, v1]), /23514|fichiers/))
    && (await fails(() => db.query(`update public.campaigns set visual_id=$2 where id=$1`, [c, v2]), /23514|fichiers/));
});

// --- Droits ----------------------------------------------------------------------------------------------------------------
await check('S23 droits : ni anon, ni authenticated ne peuvent appeler le choix ni la libération (public et private)', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  for (const role of ['anon', 'authenticated']) {
    for (const fn of ['public', 'private']) {
      const ok = await denied(() => as(role, sp.owner, (tx) =>
        tx.query(`select * from ${fn}.use_visual_in_campaign($1,$2,$3,$4)`, [sp.ws, c, v, NOW])));
      if (!ok) return false;
    }
  }
  return (await camp(c)).visual_id === null;
});
await check('S23 droits : authenticated ne peut pas écrire campaigns.visual_id lui-même (colonne non accordée)', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  return denied(() => as('authenticated', sp.owner, (tx) => tx.query(`update public.campaigns set visual_id=$2 where id=$1`, [c, v])));
});
await check('S23 droits : authenticated ne peut pas écrire used_in_campaign ni files_expire_at', async () => {
  const sp = await space(); const v = await visual(sp);
  return (await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`update public.visuals set used_in_campaign=true where id=$1`, [v]))))
    && (await denied(() => as('authenticated', sp.owner, (tx) => tx.query(`update public.visuals set files_expire_at=null where id=$1`, [v]))));
});
await check('S23 RLS : un éditeur marque son visuel « choisi » ; un lecteur et un autre espace ne changent rien (refus)', async () => {
  const a = await space(); const b = await space(); const v = await visual(a);
  const upd = (sub) => as('authenticated', sub, async (tx) => (await tx.query(`update public.visuals set chosen=true where id=$1 returning id`, [v])).rows.length);
  const viewer = await upd(a.viewer);
  const stranger = await upd(b.owner);
  const editor = await upd(a.editor);
  return viewer === 0 && stranger === 0 && editor === 1 && (await vis(v)).chosen === true;
});
await check('S23 « chosen » : la base refuse de choisir un visuel supprimé (55000), même par la route directe', async () => {
  const sp = await space(); const v = await visual(sp);
  await db.query(`update public.visuals set files_deleted_at=$2 where id=$1`, [v, NOW]);
  const err = await as('authenticated', sp.owner, (tx) => tx.query(`update public.visuals set chosen=true where id=$1`, [v])).then(() => null, (e) => e);
  return err !== null && err.code === '55000' && (await vis(v)).chosen === false;
});
await check('S23 « chosen » : la base refuse de choisir un visuel réservé par le ménage (55000)', async () => {
  const sp = await space(); const v = await visual(sp, { expire: at(-1000) });
  await claim();
  const err = await as('authenticated', sp.owner, (tx) => tx.query(`update public.visuals set chosen=true where id=$1`, [v])).then(() => null, (e) => e);
  return err !== null && err.code === '55000' && (await vis(v)).chosen === false;
});
await check('S23 « chosen » : la base refuse un visuel échu non utilisé (55000)', async () => {
  const sp = await space(); const v = await visual(sp, { expire: '2020-01-01T00:00:00Z' });
  const err = await as('authenticated', sp.owner, (tx) => tx.query(`update public.visuals set chosen=true where id=$1`, [v])).then(() => null, (e) => e);
  return err !== null && err.code === '55000';
});
await check('S23 « chosen » : décocher reste possible sur un visuel supprimé', async () => {
  const sp = await space(); const v = await visual(sp);
  await db.query(`update public.visuals set chosen=true where id=$1`, [v]);
  await db.query(`update public.visuals set files_deleted_at=$2 where id=$1`, [v, NOW]);
  const n = await as('authenticated', sp.owner, async (tx) => (await tx.query(`update public.visuals set chosen=false where id=$1 returning id`, [v])).rows.length);
  return n === 1;
});

// --- 0030 : version attendue, remplacement par une photo après la publication, copie d'une campagne ---------------------------
const photo = async (sp, type = 'image') =>
  (await one(`insert into public.sources (workspace_id,type,file_path) values ($1,$2,'x.jpg') returning id`, [sp.ws, type])).id;
const publish = async (c) => { for (const s of ['publishing', 'in_review', 'active']) await db.query(`update public.campaigns set status=$2 where id=$1`, [c, s]); };
const useV = async (sp, c, v, ver, now = NOW) =>
  (await svc(`select * from public.use_visual_in_campaign($1,$2,$3,$4,$5)`, [sp.ws, c, v, now, ver]))[0];
const swap = async (sp, c, s, now = NOW) =>
  (await svc(`select * from public.replace_visual_with_photo($1,$2,$3,$4)`, [sp.ws, c, s, now]))[0];

await check('S23 0030 version attendue : une version périmée répond stale_version et n’écrit rien', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  const ver = (await camp(c)).version;
  const r = await useV(sp, c, v, ver + 5);
  const after = await camp(c);
  return r.outcome === 'stale_version' && r.version === null && after.visual_id === null && after.version === ver && (await vis(v)).used_in_campaign === false;
});
await check('S23 0030 version attendue : la bonne version passe, et sans version (nul) l’appel garde son sens', async () => {
  const sp = await space(); const v1 = await visual(sp); const v2 = await visual(sp); const c = await campaign(sp);
  const ver = (await camp(c)).version;
  const a = await useV(sp, c, v1, ver);
  const b = await useV(sp, c, v2, null);
  return a.outcome === 'done' && b.outcome === 'done' && (await camp(c)).visual_id === v2;
});
await check('S23 0030 une seule signature de use_visual_in_campaign (pas de surcharge ambiguë pour PostgREST)', async () => {
  const n = await one(`select count(*)::int n from pg_proc p join pg_namespace s on s.oid=p.pronamespace
                        where p.proname='use_visual_in_campaign' and s.nspname in ('public','private')`);
  return n.n === 2;
});
await check('S23 0030 la version attendue n’est pas écrasée par un appel authenticated (refus)', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  return denied(() => as('authenticated', sp.owner, (tx) =>
    tx.query(`select * from public.use_visual_in_campaign($1,$2,$3,$4,$5)`, [sp.ws, c, v, NOW, 1])));
});

await check('S23 0030 remplacer le visuel IA d’une campagne publiée par une photo : visuel, publicités et photo en une transaction', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp); const s = await photo(sp);
  await use(sp, c, v);
  await db.query(`insert into public.ads (workspace_id, campaign_id, visual_id) values ($1,$2,$3),($1,$2,$3)`, [sp.ws, c, v]);
  await publish(c);
  const ver = (await camp(c)).version;
  const r = await swap(sp, c, s);
  const cp = await camp(c); const ads = await q(`select visual_id from public.ads where campaign_id=$1`, [c]);
  const vv = await vis(v);
  return r.outcome === 'done' && r.released_visual_ids.length === 1 && r.released_visual_ids[0] === v && r.version === ver + 1
    && cp.visual_id === null && cp.visual_source_id === s && ads.every((a) => a.visual_id === null)
    && vv.used_in_campaign === false && Date.parse(vv.files_expire_at) === Date.parse(NOW) + 7 * DAY;
});
await check('S23 0030 remplacer : idempotent (même photo = noop, version inchangée)', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp); const s = await photo(sp);
  await use(sp, c, v); await publish(c);
  await swap(sp, c, s);
  const ver = (await camp(c)).version;
  const r = await swap(sp, c, s);
  return r.outcome === 'noop' && (await camp(c)).version === ver;
});
await check('S23 0030 remplacer : le visuel encore utilisé par une autre campagne n’est pas libéré', async () => {
  const sp = await space(); const v = await visual(sp); const c1 = await campaign(sp); const c2 = await campaign(sp); const s = await photo(sp);
  await use(sp, c1, v); await use(sp, c2, v); await publish(c1);
  const r = await swap(sp, c1, s);
  const vv = await vis(v);
  return r.outcome === 'done' && r.released_visual_ids.length === 0 && vv.used_in_campaign === true && (await camp(c2)).visual_id === v;
});
await check('S23 0030 remplacer : refus (campagne autre espace, photo autre espace ou non image) sans rien écrire', async () => {
  const a = await space(); const b = await space(); const v = await visual(a); const c = await campaign(a); const sOther = await photo(b);
  const sVideo = await photo(a, 'website');
  await use(a, c, v); await publish(c);
  const r1 = await swap(b, c, await photo(b));
  const r2 = await swap(a, c, sOther);
  const r3 = await swap(a, c, sVideo);
  const cp = await camp(c);
  return r1.outcome === 'campaign_not_found' && r2.outcome === 'source_not_found' && r3.outcome === 'source_not_found'
    && cp.visual_id === v && cp.visual_source_id === null && (await vis(v)).used_in_campaign === true;
});
await check('S23 0030 remplacer : refusé à authenticated (propriétaire compris) et à anon', async () => {
  const sp = await space(); const c = await campaign(sp); const s = await photo(sp);
  const call = (role) => as(role, sp.owner, (tx) => tx.query(`select * from public.replace_visual_with_photo($1,$2,$3,$4)`, [sp.ws, c, s, NOW]));
  return (await denied(() => call('authenticated'))) && (await denied(() => call('anon')));
});

await check('S23 0030 copie : un simple insert avec visual_id garde le visuel et le marque utilisé, même après sa libération', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp);
  await use(sp, c, v);
  await db.query(`update public.visuals set used_in_campaign=false, files_expire_at=$2 where id=$1`, [v, at(7 * DAY)]); // libéré entre-temps
  const copy = (await one(`insert into public.campaigns (workspace_id,name,created_by,visual_id) values ($1,'Copie',$2,$3) returning id`, [sp.ws, sp.owner, v])).id;
  const vv = await vis(v);
  return (await camp(copy)).visual_id === v && vv.used_in_campaign === true;
});
await check('S23 0030 copie : jamais d’un visuel réservé par le ménage, supprimé ou d’un autre espace', async () => {
  const a = await space(); const b = await space();
  const vr = await visual(a); const vd = await visual(a); const vo = await visual(b);
  await db.query(`update public.visuals set files_purge_claimed_at=$2 where id=$1`, [vr, NOW]);
  await db.query(`update public.visuals set files_deleted_at=$2 where id=$1`, [vd, NOW]);
  const ins = (v) => () => db.query(`insert into public.campaigns (workspace_id,name,created_by,visual_id) values ($1,'Copie',$2,$3)`, [a.ws, a.owner, v]);
  return (await fails(ins(vr), /23514|même espace/)) && (await fails(ins(vd), /23514|même espace/)) && (await fails(ins(vo), /23514|même espace/));
});
await check('S23 0030 copie puis libération : le visuel utilisé par la copie n’est pas libéré par le remplacement de l’original', async () => {
  const sp = await space(); const v = await visual(sp); const c = await campaign(sp); const s = await photo(sp);
  await use(sp, c, v); await publish(c);
  await db.query(`insert into public.campaigns (workspace_id,name,created_by,visual_id) values ($1,'Copie',$2,$3)`, [sp.ws, sp.owner, v]);
  const r = await swap(sp, c, s);
  return r.outcome === 'done' && r.released_visual_ids.length === 0 && (await vis(v)).used_in_campaign === true;
});

// --- Solde (lecture existante, sans nouvelle fonction) ---------------------------------------------------------------------
await check('S23 solde : tout membre (même lecteur) lit le solde de son espace, jamais celui d’un autre', async () => {
  const a = await space(); const b = await space();
  await db.query(`insert into public.credit_ledger (workspace_id,bucket,kind,amount) values ($1,'purchased','purchase',40)`, [a.ws]);
  const read = (sub, ws) => as('authenticated', sub, async (tx) =>
    (await tx.query(`select coalesce(sum(balance),0)::int t from public.credit_balances where workspace_id=$1`, [ws])).rows[0].t);
  return (await read(a.viewer, a.ws)) === 40 && (await read(a.editor, a.ws)) === 40 && (await read(b.owner, a.ws)) === 0;
});

console.log(results.join('\n'));
console.log(`\n${pass} réussis, ${fail} échoués`);
process.exit(fail === 0 ? 0 : 1);
