// Règles de l'étape « Visuel » : textes proposés (jamais inventés) et visuels choisissables.
import { describe, expect, it } from 'vitest';
import type { Visual } from '../generation/api';
import { initialCopyOf, pickability } from './visual-model';

const analysis = {
  questions: [
    { id: 'q-city', input: 'text' },
    { id: 'q-phone', input: 'phone' },
  ],
  answers: [
    { question_id: 'q-city', answer: 'Douala' },
    { question_id: 'q-phone', answer: ' +237 690 12 34 56 ' },
  ],
};

describe('Textes proposés pour le visuel', () => {
  it('prend le titre de la proposition choisie et le numéro donné par le client, rien d’autre', () => {
    expect(initialCopyOf('Baskets à prix doux', analysis)).toEqual({
      headline: 'Baskets à prix doux',
      contact: '+237 690 12 34 56',
    });
  });

  it('champ inconnu = vide : ni prix, ni promo, ni bouton inventés', () => {
    const copy = initialCopyOf(null, { questions: [], answers: [] });
    expect(copy).toEqual({});
    expect(Object.keys(initialCopyOf('  ', null))).toEqual([]);
  });

  it('une réponse vide au numéro ne donne pas de contact', () => {
    expect(
      initialCopyOf('Titre', {
        questions: [{ id: 'q', input: 'phone' }],
        answers: [{ question_id: 'q', answer: '  ' }],
      }),
    ).toEqual({ headline: 'Titre' });
  });
});

const base: Visual = {
  id: 'v',
  kind: 'image',
  status: 'ready',
  formats: { '4:5': 'https://files.test/v.png' },
  chosen: false,
  used_in_campaign: false,
  files_expire_at: null,
  created_at: '2026-12-25T10:00:00Z',
  model_id: null,
  spec_version: 1,
  rev: 1,
  layers: [],
  overflow: [],
};

describe('Visuel choisissable', () => {
  it('prêt, 4:5 présent, texte qui tient : oui', () => {
    expect(pickability(base)).toBe('ok');
  });
  it.each([
    ['vidéo', { kind: 'video' as const }, 'video'],
    ['supprimé', { status: 'expired' as const }, 'expired'],
    ['sans rendu 4:5', { formats: { '1:1': 'x' } }, 'no_render'],
    [
      'texte qui déborde',
      { overflow: [{ role: 'price', reason: 'too_long' as const, min_font_px: 18 }] },
      'overflow',
    ],
  ])('%s : non', (_name, over, expected) => {
    expect(pickability({ ...base, ...over })).toBe(expected);
  });
});
