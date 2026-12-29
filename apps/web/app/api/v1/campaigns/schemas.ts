// Schémas Zod stricts des routes « campagnes » (SECURITY_NOTES §3.1 : champ inconnu → 400). Les formes viennent de `core`
// (une seule définition) ; les règles chiffrées (budget, dates, longueurs en points de code) sont dans `checkCampaignFields`.
import {
  copySchema,
  DESTINATIONS,
  geoSchema,
  OBJECTIVES,
  targetingSchema,
  trackingSchema,
} from '@pubeka/core';
import { z } from 'zod';

export const createCampaignSchema = z.strictObject({
  analysis_id: z.uuid(),
  page_id: z.uuid().optional(),
  platform: z.literal('meta'),
});

export const updateCampaignSchema = z.strictObject({
  name: z.string().min(1).max(200).optional(),
  objective: z.enum(OBJECTIVES).optional(),
  destination: z.enum(DESTINATIONS).optional(),
  geo: geoSchema.optional(),
  targeting: targetingSchema.optional(),
  // Aucun minimum ici : un budget sous 1 $ est un `422 budget_too_low`, pas un 400 (SECURITY_NOTES §3.2).
  daily_budget_usd_cents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  start_date: z.string().max(10).optional(),
  end_date: z.string().max(10).optional(),
  copy: copySchema.optional(),
  tracking: trackingSchema.optional(),
  ab_test: z.boolean().optional(),
  // Choisir le visuel IA (`null` : retour à la photo) : seul avec `version`, sinon 400 (revérifié par le cas d'usage).
  visual_id: z.uuid().nullable().optional(),
  version: z.number().int().min(1),
});

/** Modifier une publicité déjà lancée (S18b) : seulement ce qui se modifie chez Meta. Objectif, Page, début… sont refusés (400). */
export const modifyCampaignSchema = z.strictObject({
  version: z.number().int().min(1),
  name: z.string().trim().min(1).max(200).optional(),
  daily_budget_usd_cents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  end_date: z.string().max(10).optional(),
  geo: geoSchema.optional(),
  copy: copySchema.pick({ primary_text: true, headline: true, description: true }).optional(),
  visual_source_id: z.uuid().optional(),
  confirm_spend: z.boolean().optional(),
  confirm_review: z.boolean().optional(),
});

/** Retenir une proposition : la version du brouillon lue par le client (verrou optimiste, EC-TEAM-08). */
export const chooseProposalSchema = z.strictObject({
  version: z.number().int().min(1),
});

/** Publier : la clause de responsabilité et, facultatif, le total affiché à l'écran (EC-CAMP-05). Champ inconnu → 400. */
export const publishSchema = z.strictObject({
  accept_liability: z.boolean(),
  expected_ad_account_id: z.uuid().optional(),
  confirmed_total: z
    .strictObject({
      amount_minor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      currency: z.string().regex(/^[A-Z]{3}$/),
    })
    .optional(),
});

/** Relancer : `recover` (campagne arrêtée, version lue) ou `copy` (nouveau brouillon). Champ inconnu → 400. */
export const relaunchSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('recover'), version: z.number().int().min(1) }),
  z.strictObject({ mode: z.literal('copy'), visual_mode: z.enum(['same', 'similar', 'change']) }),
]);

/** Liste des campagnes : filtres et pagination (champ inconnu → 400). `limit` est revérifié par le cas d'usage (1 à 100). */
export const listCampaignsQuery = z.strictObject({
  status: z.string().max(20).optional(),
  page_id: z.uuid().optional(),
  pause_reason: z.string().max(20).optional(),
  limit: z.coerce.number().int().optional(),
  cursor: z.string().max(200).optional(),
});

/** Statistiques : période en dates AAAA-MM-JJ (revérifiées et bornées à 366 jours par le cas d'usage). */
export const statsQuery = z.strictObject({
  from: z.string().max(10).optional(),
  to: z.string().max(10).optional(),
});

/** Tableau de bord : `week` ou `month` (revérifié par le cas d'usage). */
export const overviewQuery = z.strictObject({
  range: z.string().max(10).optional(),
  page_id: z.uuid().optional(),
});

/** Actions sans paramètre (`pause-all`, `resume-all`) : le corps est l'objet vide, tout champ en trop est refusé (400). */
export const emptyBodySchema = z.strictObject({});
