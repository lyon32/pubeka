// Instruction libre sur un visuel : le Designer (mode edit, TEXTE seulement) classe la demande. Aucun appel image, aucun crédit, aucune
// modification : la sortie dit quoi faire (`layer_edit` → `applyLayerEdit`, `scene_edit` → `startSceneEdit`, ou une question).
import {
  AgentRunError,
  designerEditAgent,
  designerEditInputSchema,
  runAgent,
  type DesignerEditOutput,
} from '@pubeka/agents';
import { AppError } from '@pubeka/contracts';
import type { MemberCtx } from '../context';
import { journalAgentRun } from '../agent-journal';
import { assertCanEdit, loadEditable } from './editable';
import type { VisualDeps } from './visual-deps';

export async function classifyEdit(
  ctx: MemberCtx,
  deps: VisualDeps,
  visualId: string,
  instruction: string,
): Promise<DesignerEditOutput> {
  assertCanEdit(ctx);
  const current = await loadEditable(ctx, deps, visualId);
  const input = designerEditInputSchema.safeParse({
    output_language: ctx.user.locale,
    instruction,
    layers: current.layers.map((layer) => ({
      role: layer.role,
      text: layer.role === 'logo' ? null : layer.text,
    })),
    brand: {
      colors: [current.spec.brand.primary_hex, current.spec.brand.accent_hex]
        .filter((hex): hex is string => hex !== null)
        .map((hex) => ({ hex })),
    },
  });
  if (!input.success) throw new AppError('validation_failed');
  const summary = {
    business_id: ctx.workspace.id,
    language: ctx.user.locale,
    layers: current.layers.length,
  };
  const journal = async (run: Parameters<NonNullable<VisualDeps['journal']>>[0]) =>
    deps.journal === undefined
      ? journalAgentRun(ctx.svc, run, summary, ctx.workspace.id)
      : deps.journal(run, summary, ctx.workspace.id);
  try {
    const config = await deps.configs.get('designer');
    const result = await runAgent(designerEditAgent(config, input.data), input.data, {
      workspaceId: ctx.workspace.id,
      gateway: deps.gateway,
      ...(deps.keys === undefined ? {} : { keys: deps.keys }),
    });
    await journal(result.run);
    return result.output;
  } catch (error) {
    if (error instanceof AgentRunError) await journal(error.run);
    throw error;
  }
}
