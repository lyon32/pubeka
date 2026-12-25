// `pnpm test:hooks` : chaque garde-fou a au moins un cas bloqué et un cas permis.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { juger as commande } from './garde-commandes.mjs';
import { juger as fichier } from './garde-fichiers.mjs';
import { juger as outil, liste } from './garde-outils.mjs';
import { sessionDe } from './reprise.mjs';
import { dossiersDeTravail, paquetDe, relaisManquant } from './verifie-fin.mjs';
import { AGENTS } from './commun.mjs';

const ici = path.dirname(fileURLToPath(import.meta.url));
const hook = (nom, entree) => {
  const r = spawnSync(process.execPath, [path.join(ici, nom)], { input: JSON.stringify(entree), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout === '' ? null : JSON.parse(r.stdout);
};
const depot = (nomBranche) => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'pubeka-hook-'));
  const g = (...a) => assert.equal(spawnSync('git', a, { cwd: d }).status, 0, a.join(' '));
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');
  g('config', 'commit.gpgsign', 'false');
  mkdirSync(path.join(d, 'supabase/migrations'), { recursive: true });
  writeFileSync(path.join(d, 'supabase/migrations/0001_a.sql'), 'select 1;');
  g('add', '.');
  g('commit', '-q', '-m', 'base');
  g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  if (nomBranche !== 'main') g('checkout', '-q', '-b', nomBranche);
  return d;
};

test('commandes : interdites', () => {
  const refus = [
    'git push --force origin main',
    'git push origin HEAD:main',
    'git push origin +feat/x:refs/heads/main',
    'git -C ../x push origin main',
    'cd x && git commit --no-verify -m "a"',
    'git commit -nm "a"',
    'gh workflow run release.yml',
    'pnpm exec vercel deploy --prod',
    'pnpm exec trigger deploy',
    'gh pr merge 12 --squash --admin',
    'git push --all origin',
    'git push --mirror',
    'vercel deploy --target production',
    'vercel promote abc',
    'gh api -X PUT repos/a/b/pulls/12/merge',
    'gh api -X POST repos/a/b/actions/workflows/release.yml/dispatches',
  ];
  for (const c of refus) assert.equal(commande(c)?.valeur, 'deny', c);
  assert.equal(commande('git push', { brancheCourante: 'main' })?.valeur, 'deny');
  assert.equal(commande('supabase db push')?.valeur, 'ask');
});

test('commandes : permises', () => {
  const permis = [
    'git push -u origin feat/s21-medias',
    'git push --force-with-lease origin feat/s21-medias',
    'git commit -m "docs: rappeler que --no-verify est interdit"',
    "git commit -F - <<'EOF'\nne jamais faire git push origin main\nEOF",
    'gh workflow run scheduled.yml',
    'pnpm exec trigger deploy --env staging',
    'git merge origin/main',
    'grep -n "git push origin main" docs/a.md',
    'supabase db reset',
    'gh api repos/a/b/pulls/12',
    'vercel deploy',
  ];
  for (const c of permis) assert.equal(commande(c, { brancheCourante: 'feat/s21' }), null, c);
});

test('commandes : fusion seulement si la CI est verte', () => {
  const vues = [];
  const ciVerte = (n, r) => (vues.push([n, r]), n === '12');
  assert.equal(commande('gh pr merge 12 --squash', { ciVerte }), null);
  assert.equal(commande('gh pr merge --squash 13 -R a/b', { ciVerte })?.valeur, 'deny');
  assert.deepEqual(vues, [['12', undefined], ['13', 'a/b']]);
});

test('fichiers : migration de main, générés, couleurs, garde-fous', () => {
  const existe = (r) => r.endsWith('0001_a.sql');
  assert.equal(fichier('supabase/migrations/0001_a.sql', { existe })?.valeur, 'deny');
  assert.equal(fichier('supabase/migrations/0002_b.sql', { existe }), null);
  assert.equal(fichier('packages/db/src/database.types.ts')?.valeur, 'deny');
  assert.equal(fichier('pnpm-lock.yaml')?.valeur, 'deny');
  assert.equal(fichier('packages/ui/src/styles/theme.css', { texte: '--panel: #fff;' })?.valeur, 'ask');
  assert.equal(fichier('packages/ui/src/styles/theme.css', { texte: '--space-4: 1rem;' }), null);
  assert.equal(fichier('.claude/hooks/commun.mjs', { sousAgent: true })?.valeur, 'deny');
  assert.equal(fichier('packages/core/src/index.ts', { sousAgent: true }), null);
});

test('fichiers : le script lit vraiment le dépôt', () => {
  const d = depot('feat/s21-x');
  try {
    const appel = (f) => hook('garde-fichiers.mjs', { cwd: d, tool_input: { file_path: path.join(d, f), content: 'x' } });
    assert.equal(appel('supabase/migrations/0001_a.sql').hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(appel('supabase/migrations/0002_b.sql'), null);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('outils : liste fermée, trois compétences au plus, jamais deux fois', () => {
  assert.equal(outil('Skill', { skill: 'postgresql' }, { sousAgent: true }), null);
  assert.equal(outil('Skill', { skill: 'seo-audit' }, { sousAgent: true })?.valeur, 'deny');
  assert.equal(outil('Skill', { skill: 'seo-audit' })?.valeur, 'ask');
  assert.equal(outil('Skill', { skill: 'postgresql' }, { sousAgent: true, dejaCharges: ['postgresql'] })?.valeur, 'deny');
  assert.equal(outil('Skill', { skill: 'postgresql' }, { sousAgent: true, dejaCharges: ['a', 'b', 'c'] })?.valeur, 'deny');
  assert.equal(outil('mcp__rea__open_binary', {}, { sousAgent: true })?.valeur, 'deny');
  assert.equal(outil('mcp__ccd_turn__update_plan', {}), null);
  assert.equal(outil('mcp__Claude_Browser__navigate', {}, { sousAgent: true }), null);
  assert.equal(outil('Bash', {}), null);
});

test('reprise : session de la branche', () => {
  assert.equal(sessionDe('feat/s18b-modifier'), 'S18b');
  assert.equal(sessionDe('feat/s21-medias'), 'S21');
  assert.equal(sessionDe('chore/dev-agentique'), null);
  assert.equal(sessionDe('fix/saspay'), null);
});

test('fin : relais exigé des agents du dépôt seulement', () => {
  assert.equal(relaisManquant('controleur', 'Verdict : coche possible'), true);
  assert.equal(relaisManquant('controleur', 'Verdict…\nPasse à : chef-de-projet-journal — cocher'), false);
  assert.equal(relaisManquant('Explore', 'trouvé'), false);
  assert.equal(paquetDe('packages/core/src/a/b.ts', (d) => d === 'packages/core'), 'packages/core');
  assert.equal(paquetDe('scripts/x.mjs', () => false), '.');
});

test('fin : bloque trois fois, puis rend la main ; muet sur main', () => {
  const d = depot('feat/s21-x');
  const m = depot('main');
  try {
    for (const dossier of [d, m]) writeFileSync(path.join(dossier, 'a.ts'), 'const a=1');
    const appel = (cwd) => hook('verifie-fin.mjs', { cwd, session_id: 's', hook_event_name: 'Stop' });
    for (let i = 0; i < 3; i++) assert.equal(appel(d).decision, 'block');
    const fin = appel(d);
    assert.equal(fin.decision, undefined);
    assert.match(fin.systemMessage, /NON vérifié/);
    assert.equal(appel(m), null);
  } finally {
    rmSync(d, { recursive: true, force: true });
    rmSync(m, { recursive: true, force: true });
  }
});

test('fin : contrôle le dossier où l’agent a travaillé, pas celui du chef de projet', () => {
  const chef = depot('feat/chef');
  const codeur = path.join(chef, '.claude/worktrees/codeur');
  const hors = mkdtempSync(path.join(os.tmpdir(), 'pubeka-hors-'));
  const historique = path.join(hors, 'agent.jsonl');
  const outils = (...liste) =>
    writeFileSync(
      historique,
      ['pas du json', ...liste.map(([name, input]) => JSON.stringify({ cwd: chef, message: { content: [{ type: 'tool_use', name, input }] } }))].join('\n'),
    );
  const agent = (id) =>
    hook('verifie-fin.mjs', {
      cwd: chef,
      session_id: 's',
      hook_event_name: 'SubagentStop',
      agent_id: id,
      agent_type: 'correcteur-bugs',
      agent_transcript_path: historique,
      last_assistant_message: 'Passe à : controleur — relire',
    });
  try {
    writeFileSync(path.join(chef, '.git/info/exclude'), '.claude/\n');
    assert.equal(spawnSync('git', ['worktree', 'add', '-q', '-b', 'fix/codeur', codeur], { cwd: chef }).status, 0);
    const msys = codeur.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, l) => `/${l.toLowerCase()}`);

    // Rouge chez le codeur, propre chez le chef : bloqué, quel que soit l'outil d'écriture.
    writeFileSync(path.join(codeur, 'a.ts'), 'const a=1');
    outils(['Edit', { file_path: path.join(codeur, 'a.ts') }]);
    assert.equal(agent('1').decision, 'block');
    outils(['Bash', { command: `cd "${msys}" && sed -i s/a/b/ a.ts` }]);
    assert.equal(agent('2').decision, 'block');
    outils(['Bash', { command: 'cd .claude/worktrees/codeur; git commit -m x' }]);
    assert.equal(agent('3').decision, 'block');
    outils(['Bash', { command: `git -C "${codeur}" commit -m x` }]);
    assert.equal(agent('4').decision, 'block');
    // Sans trace d'un autre dossier, ou sans historique lisible : le dossier du chef, comme avant.
    outils(['Bash', { command: 'ls' }]);
    assert.equal(agent('5'), null);
    rmSync(historique);
    assert.equal(agent('6'), null);

    // Le chef reste contrôlé, et aussi pour ce qu'il a écrit dans un autre dossier.
    outils(['Edit', { file_path: path.join(codeur, 'a.ts') }]);
    const stop = () => hook('verifie-fin.mjs', { cwd: chef, session_id: 's', hook_event_name: 'Stop', transcript_path: historique });
    assert.equal(stop().decision, 'block');
    outils(['Bash', { command: `cd "${msys}" && git log` }]);
    assert.equal(stop(), null);

    // Propre chez le codeur, rouge chez le chef : le codeur n'est pas bloqué pour le travail d'un autre.
    rmSync(path.join(codeur, 'a.ts'));
    writeFileSync(path.join(chef, 'b.ts'), 'const b=1');
    outils(['Write', { file_path: path.join(codeur, 'a.ts') }]);
    assert.equal(agent('7'), null);
    assert.equal(stop().decision, 'block');
    // Un dossier qui n'appartient pas au dépôt ne détourne jamais le contrôle.
    outils(['Write', { file_path: path.join(hors, 'c.ts') }]);
    assert.equal(agent('8').decision, 'block');
    // Une commande dans le dossier de départ, puis un passage ou une écriture ailleurs : le dossier de départ reste contrôlé.
    outils(['Bash', { command: 'sed -i s/a/b/ b.ts' }], ['Bash', { command: `cd "${msys}" && ls` }]);
    assert.equal(agent('9').decision, 'block');
    outils(['Bash', { command: `sed -i s/a/b/ b.ts; cd "${msys}"` }], ['Edit', { file_path: path.join(codeur, 'a.ts') }]);
    assert.equal(agent('10').decision, 'block');
    // Un simple réglage avant `cd` n'est pas un travail dans le dossier de départ.
    outils(['Bash', { command: `export PATH="/x:$PATH" A=1; cd "${msys}" && ls` }]);
    assert.equal(agent('11'), null);
    // Une commande lancée DANS un réglage est bien un travail.
    outils(['Bash', { command: `A=$(./ecrit.sh); cd "${msys}" && ls` }]);
    assert.equal(agent('12').decision, 'block');
    // Une très longue commande ne ralentit pas la lecture (expression régulière sans retour en arrière exponentiel).
    outils(['Bash', { command: `${'a='.repeat(5000)} x; ${'git '.repeat(5000)}${'\n'.repeat(50_000)}` }]);
    const debut = Date.now();
    dossiersDeTravail(historique, chef);
    assert.ok(Date.now() - debut < 5000, 'lecture trop lente');
  } finally {
    rmSync(chef, { recursive: true, force: true });
    rmSync(hors, { recursive: true, force: true });
  }
});

test('fiches : chaque agent est cadré et ses compétences sont dans la liste', () => {
  for (const a of AGENTS) {
    const t = readFileSync(path.join(ici, '../agents', `${a}.md`), 'utf8');
    for (const titre of ['Mission', 'Objectifs', 'Pouvoirs', 'Boucle de travail', 'Fautes graves', 'Compte-rendu'])
      assert.ok(new RegExp(`^## .*${titre}`, 'm').test(t), `${a} : section ${titre}`);
    assert.ok(/^maxTurns: \d+$/m.test(t), `${a} : maxTurns`);
    assert.ok(t.includes('Passe à : '), `${a} : relais`);
    // Une compétence citée hors liste serait refusée en pleine mission.
    for (const [, nom] of (t.match(/^## 6\. Compétences\n(.+)/m)?.[1] ?? '').matchAll(/`([a-z0-9-]+)`/g))
      assert.ok(liste.skills.includes(nom), `${a} : ${nom} hors liste`);
    const bloc = t.match(/^skills:\n((?: {2}- .+\n)*)/m)?.[1] ?? '';
    const prechargees = [...bloc.matchAll(/- (\S+)/g)].map((x) => x[1]);
    assert.ok(prechargees.length <= 2, `${a} : 2 compétences préchargées au plus`);
    for (const s of prechargees) assert.ok(liste.skills.includes(s), `${a} : ${s} hors liste`);
  }
});
