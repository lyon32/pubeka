// Agent 3 : Designer visuel, mode edit. Il classe la demande du client (texte de calque, fond, ou ambiguë) ; il n'appelle jamais
// de modèle d'image et ne modifie rien lui-même : le code applique le patch. L'instruction est un texte du client : nettoyée de
// toute consigne adressée à une IA (TR-SEC-07), et si elle l'est, seule une question de clarification est acceptée.
import { applyAgentConfig } from '../runtime/types';
import type { AgentConfig, AgentDefinition, ChatMessage } from '../runtime/types';
import { detectInjection } from '../runtime/untrusted';
import { DESIGNER_REMOVED } from './agent';
import { DESIGNER_EDIT_PROMPT_V2 } from './prompt-v2';
import {
  designerEditInputSchema,
  designerEditOutputSchemaFor,
  type DesignerEditOutput,
  type ParsedDesignerEditInput,
} from './schema';

export const DESIGNER_EDIT_PROMPT_VERSION = 'designer@2:edit';
export const DESIGNER_EDIT_MAX_OUTPUT_TOKENS = 800;

export interface PreparedDesignerEditMessage {
  message: Record<string, unknown>;
  injectionSuspected: boolean;
}

export function prepareDesignerEditMessage(
  input: ParsedDesignerEditInput,
): PreparedDesignerEditMessage {
  let suspected = false;
  const clean = (value: string): string => {
    if (!detectInjection(value).suspicious) return value;
    suspected = true;
    return DESIGNER_REMOVED;
  };
  const message = {
    output_language: input.output_language,
    instruction: clean(input.instruction),
    layers: input.layers.map((layer) => ({
      role: layer.role,
      text: layer.text === null ? null : clean(layer.text),
    })),
    brand: {
      colors: input.brand.colors.map((c) => ({
        hex: c.hex,
        ...(c.name === undefined ? {} : { name: clean(c.name) }),
      })),
    },
  };
  return { message, injectionSuspected: suspected };
}

export function buildDesignerEditMessages(input: ParsedDesignerEditInput): ChatMessage[] {
  return [
    { role: 'system', content: DESIGNER_EDIT_PROMPT_V2 },
    { role: 'user', content: JSON.stringify(prepareDesignerEditMessage(input).message) },
  ];
}

export function designerEditAgent(
  config: AgentConfig,
  input: ParsedDesignerEditInput,
): AgentDefinition<ParsedDesignerEditInput, DesignerEditOutput> {
  return applyAgentConfig(
    {
      name: 'designer',
      promptVersion: DESIGNER_EDIT_PROMPT_VERSION,
      model: config.model,
      temperature: config.temperature,
      maxOutputTokens: DESIGNER_EDIT_MAX_OUTPUT_TOKENS,
      inputSchema: designerEditInputSchema,
      outputSchema: designerEditOutputSchemaFor(input),
      buildMessages: buildDesignerEditMessages,
    },
    config,
  );
}
