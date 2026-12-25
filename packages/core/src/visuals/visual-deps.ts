// Dépendances des cas d'usage « visuels » : celles des générations, plus la passerelle IA (le Designer, texte seulement),
// le réglage des modèles et la mise en file des envois. `core` ne connaît ni HTTP ni Trigger.dev.
import {
  createAiGateway,
  EnvAgentConfigSource,
  type AgentConfigSource,
  type AgentKeyStore,
  type AgentRunRecord,
  type AiGateway,
  type FakeAiGatewayOptions,
} from '@pubeka/agents';
import type { Json } from '@pubeka/db';
import type { Env } from '@pubeka/shared';
import type { JobEnqueuer } from '../analysis/deps';
import type { GenerationDeps } from '../generations/ports';
import type { CutoutDeps } from './cutout';
import { fakeDesignerOutput } from './fake-designer';

export interface VisualDeps extends CutoutDeps {
  gateway: AiGateway;
  configs: AgentConfigSource;
  keys?: AgentKeyStore;
  jobs: JobEnqueuer;
  /** Journal `agent_runs` ; absent : écrit dans la base (`journalAgentRun`). Remplaçable en test. */
  journal?: (
    run: AgentRunRecord,
    summary: NonNullable<Json>,
    workspaceId: string,
  ) => Promise<unknown>;
}

export type VisualEnv = Pick<
  Env,
  'PUBEKA_FAKE_PROVIDERS' | 'OPENROUTER_API_KEY' | 'OPENROUTER_DATA_COLLECTION' | 'AGENT_MODELS'
>;

/**
 * Construit les dépendances du Designer depuis l'environnement. Avec `PUBEKA_FAKE_PROVIDERS` contenant `ai`, la fausse passerelle
 * est servie (aucune dépense) et répond avec un design calculé depuis la requête.
 */
export function createVisualDeps(
  media: GenerationDeps,
  env: VisualEnv,
  jobs: JobEnqueuer,
  fake: FakeAiGatewayOptions = {},
): VisualDeps {
  return {
    ...media,
    gateway: createAiGateway(env, { dynamicFixtures: { designer: fakeDesignerOutput }, ...fake }),
    configs: new EnvAgentConfigSource(env.AGENT_MODELS),
    jobs,
  };
}
