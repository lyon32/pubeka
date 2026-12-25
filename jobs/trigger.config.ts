import type { TriggerConfig } from '@trigger.dev/sdk';
import { resolveProjectRef } from './src/project-ref';

// Configuration Trigger.dev v4 (https://trigger.dev/docs/config/config-file). Le projet vient de la variable
// TRIGGER_PROJECT_REF (préproduction : `pubeka-staging` ; production ensuite, CI_CD §4), avec une valeur par défaut
// non secrète pour l'indexation distante (src/project-ref.ts).
// `trigger.dev init` n'est jamais lancé (LLD §2.1).
// La CLI évalue ce fichier avant de lire `jobs/.env` : sur un poste de développement on le lit ici (Node 24).
if (process.env.TRIGGER_PROJECT_REF === undefined) {
  try {
    process.loadEnvFile('.env');
  } catch {
    // Pas de jobs/.env (CI, indexation distante) : la valeur par défaut de src/project-ref.ts s'applique.
  }
}
const project = resolveProjectRef(process.env.TRIGGER_PROJECT_REF);

// Objet simple vérifié par `satisfies` : `defineConfig` ne fait que rendre son argument, mais l'importer charge tout le SDK
// (environ 500 fichiers) à chaque lecture de ce fichier. La CLI accepte les deux formes (`configPlugin`, CLI 4.6.4).
export default {
  project,
  // `schedules/` : les tâches planifiées de la facturation (S19b). `tasks/` : toutes les autres.
  dirs: ['./src/tasks', './src/schedules'],
  runtime: 'node-24',
  // Une tâche de fond ne dépasse pas 15 minutes (secondes) ; les générations vidéo longues passent par webhook.
  maxDuration: 900,
  // Le seul nouvel essai automatique est celui du moteur des agents ; une tâche qui dépense (paiement, génération,
  // publication) ne se relance jamais d'elle-même (SECURITY_NOTES EC-META-05) : aucune relance par défaut.
  // Le rendu des calques (S22) utilise `sharp` (binaire natif) et `satori` (WebAssembly) : ils ne se regroupent pas dans le paquet, ils
  // sont installés tels quels dans l'image d'exécution (https://trigger.dev/docs/config/config-file#external, « Any packages that install
  // or build a native binary or use WebAssembly (WASM) should be added to external … sharp »).
  build: { external: ['sharp', 'satori'] },
  retries: { enabledInDev: false, default: { maxAttempts: 1 } },
} satisfies TriggerConfig;
