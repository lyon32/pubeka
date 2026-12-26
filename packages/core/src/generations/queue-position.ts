// Position d'une génération dans la file du fournisseur : un visuel = une tentative = une position. La génération affiche la PLUS
// PETITE (le premier visuel à sortir). Règle unique, partagée par la reprise (`sweepStuck`) et la lecture de la page.
export function smallestPosition(positions: readonly (number | null)[]): number | null {
  let best: number | null = null;
  for (const p of positions) if (p !== null && (best === null || p < best)) best = p;
  return best;
}
