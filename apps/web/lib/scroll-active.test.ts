import { describe, expect, it } from 'vitest';
import { scrollLeftToShow } from './scroll-active';

const box = (left: number, right: number) => ({ left, right });

describe('barre d’onglets : l’onglet actif est entièrement visible à l’ouverture', () => {
  it('onglet caché à droite : la barre défile jusqu’à lui', () => {
    expect(scrollLeftToShow(box(0, 358), box(300, 420), 0)).toBe(62);
  });
  it('onglet caché à gauche : la barre revient en arrière', () => {
    expect(scrollLeftToShow(box(0, 358), box(-80, 20), 200)).toBe(120);
  });
  it('onglet déjà visible : rien ne bouge', () => {
    expect(scrollLeftToShow(box(0, 358), box(10, 120), 0)).toBe(0);
  });
});
