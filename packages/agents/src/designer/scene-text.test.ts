import { describe, expect, it } from 'vitest';
import { sceneTextProblem } from './schema';

// TR-MED-01 : aucun texte à afficher dans la scène. Les scènes banales passent, tout ce qui ressemble à du texte (prix, numéro,
// date, promotion, code de couleur) est refusé. En cas de doute, refuser.
const ACCEPTED = [
  'Warm studio shot, 4k, soft light',
  'ultra detailed render in 8K resolution',
  'A wooden table with 3 plates and two glasses',
  '2 cups of coffee on a marble counter',
  'Five oranges and 4 lemons in a ceramic bowl',
  '12 candles arranged in a circle',
  'the background 20 % darker than the product',
  'make the shadow 20% darker and the light 10% warmer',
  'Backdrop 30% lighter, cream tones',
  'a 15 percent brighter window light',
  '35mm lens, f/1.8, 4k, golden hour',
  'Product centered, empty space on the left for text, 4k',
  'a bottle next to 2 leaves, no text',
  '1 plate with 6 olives',
  '3 sunflowers in a clay vase',
];

const REFUSED = [
  'Price tag 5000 FCFA on the box',
  'a sign saying 5 000 F',
  '500 FCFA',
  '3 FCFA',
  '2 dollars on the table',
  '10 euros note beside the cup',
  '$5 banner',
  '5$ only',
  '€20 sticker',
  '20€',
  '3 naira coins',
  '4k FCFA',
  '4k xaf',
  'Call 0612345678 now',
  'phone +221 77 123 45 67',
  '6 12 34 56 78',
  '12/10/2026',
  '25 December',
  '3 March',
  'on 2026-12-25',
  '20% off',
  '-20 %',
  '−20%',
  'save 20 % today',
  '3 for 2',
  '2 for 1 deal',
  '1 free with every order',
  '50 % discount',
  '20% off darker',
  '#ff0000 background',
  'colour #fff',
  'rgb(255, 0, 0)',
  'the text "Hello" on the cup',
  'write SALE on the wall',
  'a poster on the wall',
  'a 3 label cluster with labels',
  '3 signs on the road',
  'logo of the brand',
  '2026',
  '1234',
  '4.5 plates',
  '3rd plate',
  '10 000 people',
  '2 pm',
  '10 hours',
  '3 days only',
  '5 stars rating',
  'Open 24/7',
];

describe('TR-MED-01 filtre du texte de scène : scènes banales acceptées', () => {
  it.each(ACCEPTED)('accepte « %s »', (scene) => {
    expect(sceneTextProblem(scene)).toBeNull();
  });
});

describe('TR-MED-01 filtre du texte de scène : texte à afficher refusé', () => {
  it.each(REFUSED)('refuse « %s »', (scene) => {
    expect(sceneTextProblem(scene)).not.toBeNull();
  });
});
