// Dépendances des cas d'usage « visuels » : celles des générations, plus la passerelle IA (le Designer, texte seulement),
// le réglage des modèles et la mise en file des envois. `core` ne connaît ni HTTP ni Trigger.dev.
import type { AgentConfigSource, AgentKeyStore, AgentRunRecord, AiGateway } from '@pubeka/agents';
import type { Json } from '@pubeka/db';
import type { JobEnqueuer } from '../analysis/deps';
import type { CutoutDeps } from './cutout';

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
