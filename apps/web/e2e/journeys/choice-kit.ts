// Aides des parcours « Pages et équipe gardées » (S25, décisions du 28/12/2026) : faux SasPay piloté par fichier, webhook signé, données
// d'espace préparées dans la base LOCALE (Pages, publicités vivantes). Jamais un vrai service : pile locale, fausse Meta, faux SasPay.
// Le pilotage du faux est celui de `p4.spec.ts` (voir son en-tête) : écriture ATOMIQUE de `<checkoutId>.json`, webhook signé HMAC-SHA256.
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { checkScreen, type Theme } from './billing-kit';
import AxeBuilder from '@axe-core/playwright';
import { overflowsHorizontally, serviceRest, waitForAnimations } from './support';

const OUTCOMES = resolve(process.cwd(), '../../test-results/saspay-outcomes');
const WEBHOOK_URL = 'http://127.0.0.1:5173/api/v1/webhooks/saspay';
const APP_HOST = 'app.localhost:5173';

export interface PaymentRow {
  id: string;
  purpose: 'subscription' | 'upgrade' | 'credits';
  plan_code: string | null;
  status: 'pending' | 'succeeded' | 'failed' | 'expired' | 'manual';
  provider_checkout_id: string | null;
  pages_outcome: string | null;
  members_outcome: string | null;
}

export async function rows<T>(path: string): Promise<T[]> {
  const response = await serviceRest(path);
  if (!response.ok) throw new Error(`Lecture ${path} : ${String(response.status)}.`);
  return (await response.json()) as T[];
}

/**
 * Le faux SasPay vit dans la MÉMOIRE du serveur : une session d'un serveur précédent lui est inconnue. On met ces paiements encore ouverts à
 * l'écart avant les tests (base locale seulement). Sur une base neuve (la CI), il n'y en a aucun.
 * Seuls les paiements CRÉÉS AVANT le démarrage de ce processus de test sont touchés : le serveur des parcours est lancé avant les testeurs,
 * donc un paiement ouvert par un autre testeur de la même exécution (jamais plus d'un ici : `workers: 1`) est postérieur et reste intact.
 */
export async function setAsideOldPayments(): Promise<void> {
  const response = await serviceRest(
    `payments?status=in.(pending,expired,failed)&provider_checkout_id=not.is.null&created_at=lt.${new Date(performance.timeOrigin).toISOString()}`,
    {
      method: 'PATCH',
      body: JSON.stringify({
        status: 'manual',
        review_reason: 'parcours : session d’un serveur précédent',
      }),
    },
  );
  if (!response.ok)
    throw new Error(`Paiements anciens non mis à l’écart (${String(response.status)}).`);
}

export async function lastPayment(workspaceId: string): Promise<PaymentRow> {
  const all = await rows<PaymentRow>(
    `payments?workspace_id=eq.${workspaceId}&select=id,purpose,plan_code,status,provider_checkout_id,pages_outcome,members_outcome&order=created_at.asc`,
  );
  const last = all.at(-1);
  if (last === undefined) throw new Error('Aucun paiement créé.');
  return last;
}

/** La page SasPay n'existe pas : le navigateur y est envoyé (https, hôte SasPay) et reçoit une page vide. */
export async function trapSaspayPage(page: Page): Promise<void> {
  await page.route(/^https:\/\/pay\.saspay\.test\//, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Page SasPay (faux)</h1>' }),
  );
}

/** « Le client a payé » : le faux SasPay répond `success` pour cette session. Rend l'identifiant de transaction (unique par appel). */
export function setSuccess(payment: PaymentRow): string {
  const checkoutId = payment.provider_checkout_id;
  if (checkoutId === null) throw new Error('Le paiement n’a pas de session SasPay.');
  const transactionId = `tx_choice_${randomUUID().replaceAll('-', '')}`;
  mkdirSync(OUTCOMES, { recursive: true });
  const temporary = join(OUTCOMES, `${checkoutId}.${randomUUID()}.tmp`);
  writeFileSync(temporary, JSON.stringify({ outcome: 'success', transactionId }));
  renameSync(temporary, join(OUTCOMES, `${checkoutId}.json`));
  return transactionId;
}

/** Le webhook `transaction.success`, signé comme dans la documentation SasPay avec le secret de TEST de la configuration. */
export async function deliver(request: APIRequestContext, transactionId: string): Promise<number> {
  const secret = process.env.P4_WEBHOOK_SECRET;
  if (secret === undefined || secret === '') throw new Error('P4_WEBHOOK_SECRET absent (config).');
  const body = JSON.stringify({
    event: 'transaction.success',
    data: {
      id: transactionId,
      reference: `TXN-${transactionId}`,
      type: 'PAIEMENT',
      status: 'SUCCESS',
      currency: 'XAF',
      country: 'CM',
      network: 'fake_network',
    },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  const response = await request.post(WEBHOOK_URL, {
    data: body,
    headers: {
      host: APP_HOST,
      'content-type': 'application/json',
      'x-webhook-signature': signature,
      'x-webhook-timestamp': timestamp,
      'x-webhook-event': 'transaction.success',
    },
  });
  return response.status();
}

/** Le client a payé : webhook signé, puis on attend l'ÉTAT en base (jamais une durée). */
export async function payAndConfirm(
  request: APIRequestContext,
  workspaceId: string,
  payment: PaymentRow,
): Promise<void> {
  expect(await deliver(request, setSuccess(payment))).toBe(200);
  await expect
    .poll(async () => (await lastPayment(workspaceId)).status, { timeout: 20_000 })
    .toBe('succeeded');
}

export const verificationUrl = (payment: PaymentRow) =>
  `/abonnement/verification?payment=${payment.id}`;

// ---- Données d'espace -------------------------------------------------------------------------------------------------------------

export interface SeededPage {
  id: string;
  name: string;
}

/** Une Page en base (active ou non), identifiant Meta unique. */
export async function seedPage(
  workspaceId: string,
  name: string,
  active: boolean,
): Promise<SeededPage> {
  const response = await serviceRest('pages', {
    method: 'POST',
    body: JSON.stringify({
      workspace_id: workspaceId,
      meta_page_id: String(400_000_000_000 + randomInt(0, 99_999_999_999)),
      name,
      active,
    }),
  });
  if (!response.ok) throw new Error(`Page non écrite (${String(response.status)}).`);
  const created = (await response.json()) as { id: string }[];
  const id = created[0]?.id;
  if (id === undefined) throw new Error('Page de test non créée.');
  return { id, name };
}

/**
 * Une publicité qui diffuse (statut `active`) sur une Page. Une campagne naît en brouillon : elle suit les transitions permises par la
 * base (brouillon, publication, examen, diffusion), comme le serveur. Pas chez la fausse Meta : réservée aux contrôles qui ne l'appellent pas.
 */
export async function seedLiveCampaign(
  workspaceId: string,
  pageId: string,
  name: string,
): Promise<string> {
  const response = await serviceRest('campaigns', {
    method: 'POST',
    body: JSON.stringify({ workspace_id: workspaceId, page_id: pageId, name }),
  });
  if (!response.ok) throw new Error(`Campagne non écrite (${String(response.status)}).`);
  const created = (await response.json()) as { id: string }[];
  const id = created[0]?.id;
  if (id === undefined) throw new Error('Campagne de test non créée.');
  const metaId = String(500_000_000_000 + randomInt(0, 99_999_999_999));
  for (const status of ['publishing', 'in_review', 'active']) {
    const step = await serviceRest(`campaigns?id=eq.${id}`, {
      method: 'PATCH',
      body: JSON.stringify(
        status === 'in_review' ? { status, meta_campaign_id: metaId } : { status },
      ),
    });
    if (!step.ok) throw new Error(`Campagne ${status} non écrite : ${await step.text()}`);
  }
  return id;
}

export interface PageState {
  name: string | null;
  active: boolean;
}

export const pagesOf = (workspaceId: string) =>
  rows<PageState>(`pages?workspace_id=eq.${workspaceId}&select=name,active&order=name.asc`);

export const membersOf = (workspaceId: string) =>
  rows<{ profile_id: string; role: string }>(
    `workspace_members?workspace_id=eq.${workspaceId}&select=profile_id,role`,
  );

// ---- Captures ---------------------------------------------------------------------------------------------------------------------

/**
 * Capture d'un écran CLAIR puis SOMBRE (le thème se change sur la page même, sans la recharger : une fenêtre ouverte reste ouverte),
 * sans défilement horizontal et sans violation axe, puis remet le thème clair. La largeur vient du projet (390 ou 1280 px).
 * `dialog` : une fenêtre est ouverte ; la capture est celle de l'écran visible (la fenêtre entière) et axe ne lit que la fenêtre (le fond,
 * sous le voile, n'est pas lisible par la personne et fausse le calcul des contrastes ; il a ses propres captures sans fenêtre).
 */
export async function shoot(
  page: Page,
  name: string,
  info: { project: { name: string } },
  options: { dialog?: boolean } = {},
): Promise<void> {
  const themes: Theme[] = ['light', 'dark'];
  for (const theme of themes) {
    await page.evaluate((value) => {
      // Le thème vit sur la racine (fenêtres) ET sur l'enveloppe de la page : les deux changent, comme `DocumentSync` et la mise en page.
      for (const element of document.querySelectorAll('[data-theme]'))
        element.setAttribute('data-theme', value);
    }, theme);
    // Les transitions de couleur démarrent à l'image suivante : on laisse le navigateur peindre deux images, puis `waitForAnimations` les attend.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve();
            });
          });
        }),
    );
    if (options.dialog !== true) {
      await checkScreen(page, name, info, theme);
      continue;
    }
    await waitForAnimations(page);
    expect(await overflowsHorizontally(page), `défilement horizontal : ${name}`).toBe(false);
    await page.screenshot({
      path: `../../test-results/captures/${name}-${info.project.name}-${theme}.png`,
    });
    const results = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
    expect(
      results.violations.map((v) => `${v.id} : ${v.nodes[0]?.target.join(' ') ?? ''}`),
      `axe : ${name} (${theme})`,
    ).toEqual([]);
  }
  await page.evaluate(() => {
    for (const element of document.querySelectorAll('[data-theme]'))
      element.setAttribute('data-theme', 'light');
  });
}
