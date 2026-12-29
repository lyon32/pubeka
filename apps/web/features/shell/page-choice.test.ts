// Règles du menu « Page » (APPFLOW §2.1) : état de chaque Page, Page affichée, clé de l'appareil.
import { describe, expect, it } from 'vitest';
import {
  choiceKey,
  duplicateNames,
  isUsablePage,
  lacksAdsRight,
  pageAvailability,
  resolveCurrentPage,
} from './page-choice';

const page = (
  id: string,
  over: Partial<{
    active: boolean;
    lost: boolean;
    out_of_plan: boolean;
    can_advertise: boolean | null;
  }> = {},
) => ({
  id,
  name: id,
  active: true,
  lost: false,
  out_of_plan: false,
  can_advertise: null as boolean | null,
  ...over,
});

describe('pageAvailability', () => {
  it('active : disponible ; inactive simple : « Pas activée » ; limite atteinte : hors formule ; perdue : perdue', () => {
    expect(pageAvailability(page('a'))).toBe('available');
    expect(pageAvailability(page('a', { active: false }))).toBe('inactive');
    expect(pageAvailability(page('a', { active: false, out_of_plan: true }))).toBe('out_of_plan');
    expect(pageAvailability(page('a', { active: false, lost: true }))).toBe('lost');
  });

  it('EC-META-13 : une Page inactive sans droit de publicité est grisée « pas le droit » ; inconnu (null) ne grise rien', () => {
    expect(pageAvailability(page('a', { active: false, can_advertise: false }))).toBe(
      'no_ads_right',
    );
    expect(isUsablePage(page('a', { active: false, can_advertise: false }))).toBe(false);
    expect(pageAvailability(page('a', { active: false, can_advertise: null }))).toBe('inactive');
    expect(pageAvailability(page('a', { active: false, can_advertise: true }))).toBe('inactive');
  });

  it('EC-META-13 : une Page ACTIVE qui perd le droit reste affichable (ses chiffres restent visibles), l’écran le signale ailleurs', () => {
    const lost = page('a', { can_advertise: false });
    expect(pageAvailability(lost)).toBe('available');
    expect(isUsablePage(lost)).toBe(true);
    expect(lacksAdsRight(lost)).toBe(true);
    expect(lacksAdsRight(page('b', { can_advertise: null }))).toBe(false);
  });

  it('une Page perdue passe avant « pas le droit », elle-même avant « hors formule »', () => {
    expect(pageAvailability(page('a', { active: false, lost: true, can_advertise: false }))).toBe(
      'lost',
    );
    expect(
      pageAvailability(page('a', { active: false, out_of_plan: true, can_advertise: false })),
    ).toBe('no_ads_right');
  });

  it('une Page perdue n’est jamais présentée comme hors formule, même si les deux étaient vrais', () => {
    expect(pageAvailability(page('a', { lost: true, out_of_plan: true }))).toBe('lost');
    expect(isUsablePage(page('a', { lost: true }))).toBe(false);
  });
});

describe('resolveCurrentPage', () => {
  const pages = [
    page('lost', { active: false, lost: true }),
    page('b'),
    page('c'),
    page('out', { active: false, out_of_plan: true }),
  ];
  it('garde la Page retenue si elle est encore utilisable', () => {
    expect(resolveCurrentPage(pages, 'c')?.id).toBe('c');
  });
  it('Page retenue perdue, hors formule ou inconnue : la première Page active, sans message', () => {
    expect(resolveCurrentPage(pages, 'lost')?.id).toBe('b');
    expect(resolveCurrentPage(pages, 'out')?.id).toBe('b');
    expect(resolveCurrentPage(pages, 'disparue')?.id).toBe('b');
    expect(resolveCurrentPage(pages, undefined)?.id).toBe('b');
  });
  it('aucune Page utilisable : rien', () => {
    expect(
      resolveCurrentPage(
        [pages[0], pages[3]].filter((p) => p !== undefined),
        'b',
      ),
    ).toBeNull();
    expect(resolveCurrentPage([], undefined)).toBeNull();
  });
});

describe('mémoire de l’appareil', () => {
  it('une clé par personne et par espace (appareil partagé)', () => {
    expect(choiceKey('u1', 'w1')).not.toBe(choiceKey('u2', 'w1'));
    expect(choiceKey('u1', 'w1')).not.toBe(choiceKey('u1', 'w2'));
  });
  it('deux Pages au même nom sont repérées', () => {
    expect([...duplicateNames([{ name: 'Awa' }, { name: 'Awa' }, { name: 'Bo' }])]).toEqual([
      'Awa',
    ]);
  });
});
