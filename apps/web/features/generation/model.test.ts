// Coûts et clés d'idempotence du panneau « Créer un visuel » (APPFLOW §9.1, §9.5). Fonctions pures.
import { describe, expect, it } from 'vitest';
import {
  cheaperAffordable,
  creditsAfter,
  creditsMissing,
  daysLeft,
  isEditable,
  textEdits,
  undoEdits,
  makeKeyKeeper,
  pollDelay,
  readyCount,
  refundedLabelCredits,
  settledCount,
  totalCredits,
  type ModelLite,
} from './model';

const model = (id: string, standard: number, high: number): ModelLite => ({
  id,
  levels: [
    { level: 'standard', credits: standard },
    { level: 'high', credits: high },
  ],
});

describe('TR-MEDIA-COST : coût selon la qualité', () => {
  it('multiplie le coût par visuel du niveau choisi par le nombre de visuels', () => {
    const m = model('a', 4, 9);
    expect(totalCredits(m, 'standard', 3)).toBe(12);
    expect(totalCredits(m, 'high', 3)).toBe(27);
  });
  it('un niveau absent du modèle ne coûte rien de deviné : null', () => {
    expect(
      totalCredits({ id: 'x', levels: [{ level: 'standard', credits: 2 }] }, 'high', 3),
    ).toBeNull();
  });
});

describe('TR-MEDIA-BALANCE : solde', () => {
  it('crédits restants après, jamais négatifs', () => {
    expect(creditsAfter(30, 12)).toBe(18);
    expect(creditsAfter(5, 12)).toBe(0);
  });
  it('« Il te manque X crédits »', () => {
    expect(creditsMissing(5, 12)).toBe(7);
    expect(creditsMissing(12, 12)).toBe(0);
  });
  it('propose un modèle moins cher seulement s’il existe et reste dans le solde', () => {
    const models = [model('big', 10, 20), model('mid', 6, 12), model('cheap', 2, 4)];
    expect(cheaperAffordable(models, 'standard', 3, 10, 30)?.id).toBe('cheap');
    expect(cheaperAffordable([model('big', 10, 20)], 'standard', 3, 10, 30)).toBeNull();
    // aucun modèle ne tient dans le solde : pas de bouton
    expect(cheaperAffordable(models, 'standard', 3, 1, 30)).toBeNull();
  });
});

describe('EC-IDEMP : un clic = une génération', () => {
  it('la même action renvoyée garde la même clé ; une autre action en prend une nouvelle', () => {
    let n = 0;
    const keeper = makeKeyKeeper(() => `k${String(++n)}`);
    expect(keeper.keyFor({ a: 1 })).toBe('k1');
    expect(keeper.keyFor({ a: 1 })).toBe('k1');
    expect(keeper.keyFor({ a: 2 })).toBe('k2');
  });
  it('après un succès, une nouvelle demande identique (« 3 autres ») reçoit une clé neuve', () => {
    let n = 0;
    const keeper = makeKeyKeeper(() => `k${String(++n)}`);
    keeper.keyFor({ a: 1 });
    keeper.release();
    expect(keeper.keyFor({ a: 1 })).toBe('k2');
  });
});

describe('TR-MEDIA-POLL : rythme d’interrogation', () => {
  it('2 s la première minute, 5 s ensuite, adresses renouvelées en état final', () => {
    expect(pollDelay('queued', 5_000)).toBe(2_000);
    expect(pollDelay('running', 61_000)).toBe(5_000);
    expect(pollDelay('completed', 5_000)).toBe(12 * 60_000);
    expect(pollDelay('canceled', 5_000)).toBe(12 * 60_000);
  });
  it('sans réponse encore : 2 s', () => {
    expect(pollDelay(undefined, 0)).toBe(2_000);
  });
});

describe('TR-MEDIA-SLOTS : visuel affiché avant les autres', () => {
  it('un slot prêt est montré pendant que les autres attendent', () => {
    const slots = [
      { slot: 0, state: 'ready' as const, visual_id: 'v0' },
      { slot: 1, state: 'running' as const, visual_id: null },
      { slot: 2, state: 'waiting' as const, visual_id: null },
    ];
    expect(readyCount(slots)).toBe(1);
    expect(settledCount(slots)).toBe(1);
  });
  it('crédits rendus : on ne compte que ce que le serveur annonce', () => {
    expect(refundedLabelCredits(undefined)).toBe(0);
    expect(refundedLabelCredits(4)).toBe(4);
  });
});

describe('TR-MEDIA-EXPIRY : expiration affichée', () => {
  const now = new Date('2026-12-25T12:00:00Z');
  it('jours restants, arrondis au dessus ; null sans échéance', () => {
    expect(daysLeft('2026-12-27T11:00:00Z', now)).toBe(2);
    expect(daysLeft('2026-12-25T13:00:00Z', now)).toBe(1);
    expect(daysLeft(null, now)).toBeNull();
  });
});

describe('TR-MEDIA-EDIT : modification des textes', () => {
  it('ne renvoie que les champs changés ; vide = rien à envoyer', () => {
    const layers = [
      { role: 'headline', text: 'Promo' },
      { role: 'price', text: '5 000' },
      { role: 'logo' },
    ];
    expect(textEdits(layers, { headline: 'Promo', price: '6 000' })).toEqual([
      { role: 'price', op: 'set_text', value: '6 000' },
    ]);
    expect(textEdits(layers, { headline: 'Promo' })).toEqual([]);
  });
  it('Annuler renvoie l’inverse exact', () => {
    const before = [{ role: 'price', text: '5 000' }];
    expect(undoEdits(before, [{ role: 'price', op: 'set_text', value: '6 000' }])).toEqual([
      { role: 'price', op: 'set_text', value: '5 000' },
    ]);
  });
  it('v0 : jamais modifiable', () => {
    expect(isEditable({ spec_version: 0, status: 'ready' })).toBe(false);
    expect(isEditable({ spec_version: 1, status: 'ready' })).toBe(true);
    expect(isEditable({ spec_version: 1, status: 'expired' })).toBe(false);
  });
});
