// Aide commune des parcours de publication (publication*.spec.ts) : vérification d'un écran et réponses du serveur simulées.
import { expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { overflowsHorizontally, axeAnalyze, waitForAnimations } from './support';

export async function checkScreen(
  page: Page,
  name: string,
  info: { project: { name: string } },
  theme: string,
) {
  expect(await overflowsHorizontally(page)).toBe(false);
  // Les montants en FCFA viennent d'un taux d'ESSAI posé par les tests : le nom du fichier le dit.
  await page.screenshot({
    path: `../../test-results/captures/${name}-valeurs-essai-${info.project.name}-${theme}.png`,
    fullPage: true,
  });
  const results = await axeAnalyze(page);
  expect(results.violations.map((v) => `${v.id} : ${v.nodes[0]?.target.join(' ') ?? ''}`)).toEqual(
    [],
  );
}

/** Réponses du serveur simulées pour la publication (états que la fausse Meta ne produit pas). */
export async function simulatePublish(
  page: Page,
  reply: { status: number; body: Record<string, unknown> } | 'long',
) {
  await page.addInitScript((r) => {
    const original = window.fetch.bind(window);
    const isPublish = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return init?.method === 'POST' && /\/campaigns\/[^/]+\/publish$/.test(url);
    };
    const isCampaignGet = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return (init?.method ?? 'GET') === 'GET' && /\/campaigns\/[^/]+$/.test(url);
    };
    let publishing: Record<string, unknown> | null = null;
    window.fetch = async (input, init) => {
      if (isPublish(input, init)) {
        if (r === 'long') {
          const real = await original(input, init);
          const body = (await real.clone().json()) as Record<string, unknown>;
          publishing = { ...body, status: 'publishing' };
          return real;
        }
        return new Response(
          JSON.stringify({
            type: 'x',
            title: 'x',
            request_id: 'req_E2E',
            ...r.body,
            status: r.status,
          }),
          {
            status: r.status,
            headers: { 'content-type': 'application/problem+json' },
          },
        );
      }
      if (publishing !== null && isCampaignGet(input, init)) {
        // La publication « dure » : la campagne reste « en publication » (l'écran dit « on vérifie » après 45 s).
        return new Response(JSON.stringify(publishing), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return original(input, init);
    };
  }, reply);
}

/** Comme `checkScreen`, pour une liste OUVERTE : une capture pleine page redimensionnerait la fenêtre et la refermerait. */
export async function checkOpenList(
  page: Page,
  name: string,
  info: { project: { name: string } },
  theme: string,
) {
  expect(await overflowsHorizontally(page)).toBe(false);
  await page.screenshot({
    path: `../../test-results/captures/${name}-valeurs-essai-${info.project.name}-${theme}.png`,
  });
  // Page derrière la liste : masquée par la fenêtre modale de la liste (aria-hidden), ses défauts de structure ne sont qu'un effet de la liste ouverte.
  await waitForAnimations(page);
  const results = await new AxeBuilder({ page }).include('[role="listbox"]').analyze();
  expect(results.violations.map((v) => `${v.id} : ${v.nodes[0]?.target.join(' ') ?? ''}`)).toEqual(
    [],
  );
}
