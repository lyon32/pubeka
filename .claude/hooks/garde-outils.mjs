// PreToolUse (Skill, mcp__*) : liste fermée, pour ne pas remplir le contexte avec des outils inutiles.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decision, estLance, lireEntree } from './commun.mjs';

export const liste = JSON.parse(readFileSync(new URL('./outils-autorises.json', import.meta.url), 'utf8'));

/** `dejaCharges` : compétences déjà appelées par ce même agent. */
export function juger(outil, entree, { sousAgent = false, dejaCharges = [] } = {}) {
  const hors = (quoi) => ({
    valeur: sousAgent ? 'deny' : 'ask',
    raison: `${quoi} est hors de la liste fermée de Pubeka (.claude/hooks/outils-autorises.json).`,
  });
  if (outil === 'Skill') {
    const nom = String(entree?.skill ?? '');
    if (!liste.skills.includes(nom)) return hors(`La compétence « ${nom} »`);
    if (dejaCharges.includes(nom))
      return { valeur: 'deny', raison: `« ${nom} » est déjà chargée : relis-la plus haut au lieu de la recharger.` };
    if (sousAgent && dejaCharges.length >= liste.maxSkillsParAgent)
      return { valeur: 'deny', raison: `${liste.maxSkillsParAgent} compétences au maximum par mission : travaille avec celles déjà chargées.` };
    return null;
  }
  const serveur = outil.match(/^mcp__(.+?)__/)?.[1];
  if (serveur === undefined) return null;
  const permis = liste.mcp.some((m) => (m.endsWith('_') ? serveur.startsWith(m) : serveur === m));
  return permis ? null : hors(`L’outil MCP « ${outil} »`);
}

if (estLance(import.meta.url)) {
  const e = lireEntree();
  const nom = String(e.tool_name ?? '');
  const sousAgent = e.agent_id !== undefined;
  // Seul un sous-agent est compté : la conversation principale peut avoir été résumée et devoir relire.
  const dossier = path.join(os.tmpdir(), 'pubeka-agents');
  const cle = `${e.session_id}-${e.agent_id}`.replaceAll(/[^\w-]/g, '_');
  const memoire = path.join(dossier, `${cle}.json`);
  let dejaCharges = [];
  if (nom === 'Skill' && sousAgent) {
    try {
      dejaCharges = JSON.parse(readFileSync(memoire, 'utf8'));
    } catch {
      // Première compétence de cet agent.
    }
  }
  const verdict = juger(nom, e.tool_input, { sousAgent, dejaCharges });
  if (verdict) decision(verdict.valeur, verdict.raison);
  else if (nom === 'Skill' && sousAgent) {
    mkdirSync(dossier, { recursive: true });
    writeFileSync(memoire, JSON.stringify([...dejaCharges, e.tool_input.skill]));
  }
}
