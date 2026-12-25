// Fausses dépendances du Designer (TESTING §6) : fausse IA, aucun réseau, aucune dépense. Servent aux tests, y compris ceux
// d'intégration, qui n'ont pas le droit d'importer `@pubeka/agents` directement (LLD §3).
import {
  EnvAgentConfigSource,
  FakeAiGateway,
  type AgentRunRecord,
  type FakeAiGatewayOptions,
} from '@pubeka/agents';
import type { JobEnqueuer } from '../analysis/deps';
import type { GenerationDeps } from '../generations/ports';
import { fakeDesignerOutput } from './fake-designer';
import type { VisualDeps } from './visual-deps';

export interface FakeDesignRun {
  deps: VisualDeps;
  /** Appels reçus (`calls`) : leur nombre prouve la dépense de l'IA. */
  gateway: FakeAiGateway;
  /** Tâches mises en file : (nom, charge, clé). */
  enqueued: { taskId: string; payload: unknown; key: string; queue: string | undefined }[];
  runs: AgentRunRecord[];
}

/** `gatewayOptions: { dynamicFixtures: {} }` retire la fausse sortie : l'IA est « absente » (panne). */
export function fakeDesignDeps(
  base: GenerationDeps,
  gatewayOptions: FakeAiGatewayOptions = {},
  overrides: Partial<VisualDeps> = {},
): FakeDesignRun {
  const gateway = new FakeAiGateway({
    dynamicFixtures: { designer: fakeDesignerOutput },
    ...gatewayOptions,
  });
  const enqueued: FakeDesignRun['enqueued'] = [];
  const runs: AgentRunRecord[] = [];
  const jobs: JobEnqueuer = {
    enqueue(taskId, payload, key, options) {
      enqueued.push({ taskId, payload, key, queue: options?.queue });
      return Promise.resolve();
    },
  };
  return {
    gateway,
    enqueued,
    runs,
    deps: {
      ...base,
      gateway,
      configs: new EnvAgentConfigSource(undefined),
      jobs,
      sleep: () => Promise.resolve(),
      journal: (run) => {
        runs.push(run);
        return Promise.resolve(null);
      },
      ...overrides,
    },
  };
}
