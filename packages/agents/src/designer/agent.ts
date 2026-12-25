// Agent 3 : Designer visuel, mode generate (docs/agents/03-designer-visuel.md). Il décide de la direction artistique et de la
// mise en page ; il ne génère JAMAIS de texte : le code pose le texte, le logo et le produit détouré. Le modèle n'est JAMAIS écrit
// ici : il vient du réglage (`AgentConfig`, S13).
//
// Contenu non fiable (R8, TR-SEC-07) : le profil, les réponses, le brief et l'inspiration sont encadrés par `wrapUntrusted` ; les textes de `copy`
// (écrits par le client) sont nettoyés de toute consigne adressée à une IA (`detectInjection`) et le cas est signalé. Les textes
// de `copy` restent LITTÉRAUX : un calque doit les recopier au caractère près, le code le vérifie.
import { applyAgentConfig } from '../runtime/types';
import type { AgentConfig, AgentDefinition, ChatMessage } from '../runtime/types';
import { detectInjection, wrapUntrusted } from '../runtime/untrusted';
import { DESIGNER_PROMPT_V3 } from './prompt-v3';
import {
  designerInputSchema,
  designerOutputSchemaFor,
  type DesignerOutput,
  type ParsedDesignerInput,
} from './schema';

export const DESIGNER_PROMPT_VERSION = 'designer@3';
/** Trois à cinq visuels de quelques lignes chacun tiennent largement dans cette limite. */
export const DESIGNER_MAX_OUTPUT_TOKENS = 3500;
export const DESIGNER_REMOVED = '[retiré : consigne suspecte]';

export interface PreparedDesignerMessage {
  message: Record<string, unknown>;
  /** Vrai si une consigne suspecte a été retirée d'un texte du client ou repérée dans une donnée libre. */
  injectionSuspected: boolean;
}

export function prepareDesignerMessage(input: ParsedDesignerInput): PreparedDesignerMessage {
  let suspected = false;
  const clean = (value: string): string => {
    if (!detectInjection(value).suspicious) return value;
    suspected = true;
    return DESIGNER_REMOVED;
  };
  const watch = (value: string): string => {
    if (detectInjection(value).suspicious) suspected = true;
    return wrapUntrusted(value);
  };
  const { copy } = input;
  const message = {
    output_language: input.output_language,
    count: input.count,
    format: input.format,
    profile: watch(JSON.stringify(input.profile)),
    brand: {
      colors: input.brand.colors.map((c) => ({
        hex: c.hex,
        ...(c.name === undefined ? {} : { name: clean(c.name) }),
      })),
      tone: input.brand.tone === null ? null : clean(input.brand.tone),
    },
    copy:
      copy === null
        ? null
        : Object.fromEntries(
            Object.entries(copy).flatMap(([key, value]) =>
              value === undefined ? [] : [[key, clean(value)]],
            ),
          ),
    product: input.product,
    answers: watch(JSON.stringify(input.answers)),
    visual_brief: input.visual_brief === null ? null : watch(input.visual_brief),
    inspiration: input.inspiration === null ? null : watch(JSON.stringify(input.inspiration)),
  };
  return { message, injectionSuspected: suspected };
}

export function buildDesignerMessages(input: ParsedDesignerInput): ChatMessage[] {
  return [
    { role: 'system', content: DESIGNER_PROMPT_V3 },
    { role: 'user', content: JSON.stringify(prepareDesignerMessage(input).message) },
  ];
}

/** Définition de l'agent pour UNE entrée : le schéma de sortie connaît la copie, le nombre de visuels et les photos. */
export function designerAgent(
  config: AgentConfig,
  input: ParsedDesignerInput,
): AgentDefinition<ParsedDesignerInput, DesignerOutput> {
  return applyAgentConfig(
    {
      name: 'designer',
      promptVersion: DESIGNER_PROMPT_VERSION,
      model: config.model,
      temperature: config.temperature,
      maxOutputTokens: DESIGNER_MAX_OUTPUT_TOKENS,
      inputSchema: designerInputSchema,
      outputSchema: designerOutputSchemaFor(input),
      buildMessages: buildDesignerMessages,
    },
    config,
  );
}
