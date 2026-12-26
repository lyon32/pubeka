// Position dans la file (TR-PRF-07) avec le modèle d'ESSAI F : la position baisse, puis le travail démarre, puis les visuels
// arrivent. Le même numéro s'affiche dans le bandeau et sur chaque visuel. Le serveur ne relit le fournisseur qu'au plus toutes
// les 10 s : on ne suppose pas de voir chaque valeur, seulement qu'aucune ne remonte. Aucun appel payant.
import { expect, test } from '@playwright/test';
import { checkScreen, generateWith, pick, startRun, type Locale, type Theme } from './visuals-kit';

const VARIANTS: { theme: Theme; locale: Locale }[] = [
  { theme: 'light', locale: 'fr' },
  { theme: 'dark', locale: 'en' },
];

for (const { theme, locale } of VARIANTS) {
  test(`position dans la file : même numéro partout, elle ne remonte jamais, puis les visuels arrivent (${theme}/${locale}) TR-PRF-07`, async ({
    page,
  }, info) => {
    const run = await startRun(page, { credits: 40, theme, locale });
    await generateWith(run, 'F');
    const banner = page.getByRole('status');
    const queued = pick(
      run,
      /En file · (?:position (\d+)|première place)/,
      /In queue · (?:position (\d+)|next up)/,
    );
    const numberIn = (text: string): number | null => {
      const found = queued.exec(text);
      return found === null ? null : Number(found[1] ?? '1');
    };

    await expect(banner).toHaveText(queued, { timeout: 45_000 });
    const first = numberIn((await banner.textContent()) ?? '');
    expect(first).not.toBeNull();
    const label = (n: number): string =>
      n === 1
        ? pick(run, 'En file · première place', 'In queue · next up')
        : pick(run, `En file · position ${String(n)}`, `In queue · position ${String(n)}`);
    // Le même numéro sur chacun des 3 visuels (le bandeau ajoute l’estimation, d’où l’égalité exacte sur les seuls visuels).
    await expect(page.getByText(label(first ?? 0), { exact: true })).toHaveCount(3);
    await checkScreen(run, 'position');

    // Les numéros vus ne remontent jamais ; à la fin, les 3 visuels sont prêts.
    const seen: number[] = [first ?? 0];
    await expect
      .poll(
        async () => {
          const n = numberIn((await banner.textContent()) ?? '');
          if (n !== null) seen.push(n);
          return page.getByRole('img', { name: /(Visuel|Visual) \d/ }).count();
        },
        { timeout: 90_000, intervals: [500] },
      )
      .toBe(3);
    for (let i = 1; i < seen.length; i += 1) expect(seen[i]).toBeLessThanOrEqual(seen[i - 1] ?? 0);
    // Valeurs lues, pour le compte-rendu : avec 3 places à 2 s et une relecture serveur toutes les 10 s, la baisse n'est pas
    // toujours visible (la file est vidée avant la 2e lecture) ; on exige seulement qu'aucune valeur ne remonte.
    info.annotations.push({ type: 'positions-lues', description: [...new Set(seen)].join(',') });
    await expect(
      page.getByText(pick(run, 'Tes 3 visuels sont prêts.', 'Your 3 visuals are ready.')),
    ).toBeVisible();
    await checkScreen(run, 'position-livre');
  });
}
