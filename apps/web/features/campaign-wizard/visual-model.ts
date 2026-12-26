// Règles de l'étape « Visuel » (APPFLOW §8.4), sans interface : textes proposés au Designer et visuels choisissables.
import type { TEXT_ROLES, Visual } from '../generation/api';

type TextRole = (typeof TEXT_ROLES)[number];

export interface AnalysisAnswers {
  questions: readonly { id: string; input: string }[];
  answers: readonly { question_id: string; answer: string }[];
}

/**
 * Textes proposés pour le visuel : UNIQUEMENT le titre de la proposition choisie et le numéro donné par le client à l'étape
 * Questions. Prix, promo, bouton : jamais inventés, donc vides. Tout reste modifiable dans le formulaire.
 */
export function initialCopyOf(
  headline: string | null | undefined,
  analysis: AnalysisAnswers | null,
): Partial<Record<TextRole, string>> {
  const copy: Partial<Record<TextRole, string>> = {};
  const title = headline?.trim();
  if (title !== undefined && title !== '') copy.headline = title;
  if (analysis !== null) {
    const phone = analysis.questions.find((q) => q.input === 'phone');
    const answer = analysis.answers.find((a) => a.question_id === phone?.id)?.answer.trim();
    if (answer !== undefined && answer !== '') copy.contact = answer;
  }
  return copy;
}

export type Pickability = 'ok' | 'video' | 'expired' | 'no_render' | 'overflow';

/** Un visuel du catalogue peut-il devenir l'image de la pub ? Le serveur le revérifie (410) ; ici on évite le clic perdu. */
export function pickability(visual: Visual): Pickability {
  if (visual.kind === 'video') return 'video';
  if (visual.status === 'expired') return 'expired';
  if (visual.formats['4:5'] === undefined) return 'no_render';
  if (visual.overflow.length > 0) return 'overflow';
  return 'ok';
}
