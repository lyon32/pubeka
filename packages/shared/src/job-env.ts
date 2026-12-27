// Variables d'environnement MINIMALES des tâches de fond planifiées sur Trigger.dev (S16b). `getEnv()` exige toutes les variables
// obligatoires de l'application (ADMIN_PATH, APP_SIGNING_SECRET, clé publiable Supabase…) : sur Trigger.dev, où il faut recopier
// chaque variable à la main, c'est inutilement lourd et expose plus de secrets que nécessaire. Chaque tâche ne valide donc que ce
// qu'elle lit, avec les MÊMES règles de forme que l'application (`ENV_FIELDS`). L'erreur nomme la variable fautive, jamais sa valeur.
import { z } from 'zod';
import {
  cleanEnvSource,
  ENV_FIELDS,
  envProblemsOf,
  EnvError,
  paymentAlertProblems,
  saspayEnvProblems,
  type EnvSource,
} from './env';

function parseSubset<S extends z.ZodType>(
  schema: S,
  source: EnvSource,
  extra: (data: z.infer<S>) => { name: string; reason: string }[] = () => [],
): z.infer<S> {
  const cleaned = cleanEnvSource(source);
  const result = schema.safeParse(cleaned);
  if (!result.success) throw new EnvError(envProblemsOf(result.error.issues, cleaned));
  const problems = extra(result.data);
  if (problems.length > 0) throw new EnvError(problems);
  return result.data;
}

// ---- fx.refresh : l'adresse et la clé secrète de Supabase, rien d'autre --------------------------------------------------------

const fxRefreshSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: ENV_FIELDS.NEXT_PUBLIC_SUPABASE_URL,
  SUPABASE_URL: ENV_FIELDS.SUPABASE_URL,
  SUPABASE_SECRET_KEY: ENV_FIELDS.SUPABASE_SECRET_KEY,
});
export type FxRefreshEnv = z.infer<typeof fxRefreshSchema>;
export const FX_REFRESH_ENV_NAMES = Object.keys(
  fxRefreshSchema.shape,
) as readonly (keyof FxRefreshEnv)[];

export function parseFxRefreshEnv(source: EnvSource = process.env): FxRefreshEnv {
  return parseSubset(fxRefreshSchema, source);
}

// ---- Tâches qui parlent à Meta : Supabase, chiffrement des jetons, Meta ---------------------------------------------------------

const META_JOB_FIELDS = {
  NEXT_PUBLIC_APP_ENV: ENV_FIELDS.NEXT_PUBLIC_APP_ENV,
  NEXT_PUBLIC_SUPABASE_URL: ENV_FIELDS.NEXT_PUBLIC_SUPABASE_URL,
  SUPABASE_URL: ENV_FIELDS.SUPABASE_URL,
  SUPABASE_SECRET_KEY: ENV_FIELDS.SUPABASE_SECRET_KEY,
  TOKEN_ENCRYPTION_KEYS: ENV_FIELDS.TOKEN_ENCRYPTION_KEYS,
  TOKEN_ENCRYPTION_ACTIVE_KEY_ID: ENV_FIELDS.TOKEN_ENCRYPTION_ACTIVE_KEY_ID,
  META_APP_ID: ENV_FIELDS.META_APP_ID,
  META_APP_SECRET: ENV_FIELDS.META_APP_SECRET,
  META_LOGIN_CONFIG_ID: ENV_FIELDS.META_LOGIN_CONFIG_ID,
  META_GRAPH_API_VERSION: ENV_FIELDS.META_GRAPH_API_VERSION,
  PUBEKA_FAKE_PROVIDERS: ENV_FIELDS.PUBEKA_FAKE_PROVIDERS,
};

interface EnvProblem {
  name: string;
  reason: string;
}

// Mêmes règles croisées que `getEnv()` pour ce qui touche ces variables.

function fakeProvidersProblems(env: {
  NEXT_PUBLIC_APP_ENV: string;
  PUBEKA_FAKE_PROVIDERS?: string | undefined;
}): EnvProblem[] {
  return env.NEXT_PUBLIC_APP_ENV === 'production' && env.PUBEKA_FAKE_PROVIDERS !== undefined
    ? [{ name: 'PUBEKA_FAKE_PROVIDERS', reason: 'interdite en production' }]
    : [];
}

function metaJobProblems(env: CampaignMetaEnv): EnvProblem[] {
  const activeKeyKnown = env.TOKEN_ENCRYPTION_KEYS.includes(
    `"${env.TOKEN_ENCRYPTION_ACTIVE_KEY_ID}"`,
  );
  return [
    ...(activeKeyKnown
      ? []
      : [{ name: 'TOKEN_ENCRYPTION_ACTIVE_KEY_ID', reason: 'absente de TOKEN_ENCRYPTION_KEYS' }]),
    ...fakeProvidersProblems(env),
  ];
}

// campaign.sync-status, campaign.sync-stats (lecture seule) et campaign.lock-pause (la pause arrête la dépense) : l'interrupteur
// `PUBEKA_META_PUBLISH` n'est volontairement PAS lu. Même réglé, ces tâches ne peuvent donc ni créer ni activer une campagne réelle.
const campaignMetaSchema = z.object(META_JOB_FIELDS);
export type CampaignMetaEnv = z.infer<typeof campaignMetaSchema>;
export const CAMPAIGN_META_ENV_NAMES = Object.keys(
  campaignMetaSchema.shape,
) as readonly (keyof CampaignMetaEnv)[];

export function parseCampaignMetaEnv(source: EnvSource = process.env): CampaignMetaEnv {
  return parseSubset(campaignMetaSchema, source, metaJobProblems);
}

// campaign.reconcile et campaign.publish : les mêmes, plus l'interrupteur de publication réelle.
const campaignReconcileSchema = z.object({
  ...META_JOB_FIELDS,
  PUBEKA_META_PUBLISH: ENV_FIELDS.PUBEKA_META_PUBLISH,
});
export type CampaignReconcileEnv = z.infer<typeof campaignReconcileSchema>;
export const CAMPAIGN_RECONCILE_ENV_NAMES = Object.keys(
  campaignReconcileSchema.shape,
) as readonly (keyof CampaignReconcileEnv)[];

export function parseCampaignReconcileEnv(source: EnvSource = process.env): CampaignReconcileEnv {
  return parseSubset(campaignReconcileSchema, source, metaJobProblems);
}

// ---- campaign.explain-rejections : Supabase et la passerelle IA, aucun secret de Meta ni de chiffrement -------------------------

const campaignExplainSchema = z.object({
  NEXT_PUBLIC_APP_ENV: ENV_FIELDS.NEXT_PUBLIC_APP_ENV,
  NEXT_PUBLIC_SUPABASE_URL: ENV_FIELDS.NEXT_PUBLIC_SUPABASE_URL,
  SUPABASE_URL: ENV_FIELDS.SUPABASE_URL,
  SUPABASE_SECRET_KEY: ENV_FIELDS.SUPABASE_SECRET_KEY,
  OPENROUTER_API_KEY: ENV_FIELDS.OPENROUTER_API_KEY,
  OPENROUTER_DATA_COLLECTION: ENV_FIELDS.OPENROUTER_DATA_COLLECTION,
  AGENT_MODELS: ENV_FIELDS.AGENT_MODELS,
  PUBEKA_FAKE_PROVIDERS: ENV_FIELDS.PUBEKA_FAKE_PROVIDERS,
});
export type CampaignExplainEnv = z.infer<typeof campaignExplainSchema>;
export const CAMPAIGN_EXPLAIN_ENV_NAMES = Object.keys(
  campaignExplainSchema.shape,
) as readonly (keyof CampaignExplainEnv)[];

export function parseCampaignExplainEnv(source: EnvSource = process.env): CampaignExplainEnv {
  return parseSubset(campaignExplainSchema, source, fakeProvidersProblems);
}

// ---- media.submit, media.collect, media.sweep, media.cleanup : Supabase, adresse de l'application, clés des fournisseurs ----------
// Aucun secret de Meta ni de chiffrement ; les secrets de webhook restent côté site (la signature est vérifiée par la route).

const mediaJobSchema = z.object({
  NEXT_PUBLIC_APP_ENV: ENV_FIELDS.NEXT_PUBLIC_APP_ENV,
  NEXT_PUBLIC_APP_URL: ENV_FIELDS.NEXT_PUBLIC_APP_URL,
  NEXT_PUBLIC_SUPABASE_URL: ENV_FIELDS.NEXT_PUBLIC_SUPABASE_URL,
  SUPABASE_URL: ENV_FIELDS.SUPABASE_URL,
  SUPABASE_SECRET_KEY: ENV_FIELDS.SUPABASE_SECRET_KEY,
  FAL_KEY: ENV_FIELDS.FAL_KEY,
  HF_KEY: ENV_FIELDS.HF_KEY,
  PUBEKA_FAKE_PROVIDERS: ENV_FIELDS.PUBEKA_FAKE_PROVIDERS,
  PUBEKA_MEDIA_GENERATE: ENV_FIELDS.PUBEKA_MEDIA_GENERATE,
});
export type MediaJobEnv = z.infer<typeof mediaJobSchema>;
export const MEDIA_JOB_ENV_NAMES = Object.keys(
  mediaJobSchema.shape,
) as readonly (keyof MediaJobEnv)[];

export function parseMediaJobEnv(source: EnvSource = process.env): MediaJobEnv {
  return parseSubset(mediaJobSchema, source, fakeProvidersProblems);
}

// ---- Tâche des paiements (S25, EC-PAY-02) : Supabase, SasPay et l'envoi d'e-mails ; aucun secret de Meta, de chiffrement ni de webhook ----
// Mêmes règles croisées que l'application : l'adresse choisit l'environnement, une clé de test n'atteint jamais l'adresse réelle.

const paymentJobSchema = z.object({
  NEXT_PUBLIC_APP_ENV: ENV_FIELDS.NEXT_PUBLIC_APP_ENV,
  NEXT_PUBLIC_SUPABASE_URL: ENV_FIELDS.NEXT_PUBLIC_SUPABASE_URL,
  SUPABASE_URL: ENV_FIELDS.SUPABASE_URL,
  SUPABASE_SECRET_KEY: ENV_FIELDS.SUPABASE_SECRET_KEY,
  SASPAY_API_URL: ENV_FIELDS.SASPAY_API_URL,
  SASPAY_SECRET_KEY: ENV_FIELDS.SASPAY_SECRET_KEY,
  // Reçus et alertes non partis, repris par la tâche : le même envoi que le site.
  RESEND_API_KEY: ENV_FIELDS.RESEND_API_KEY,
  EMAIL_FROM_NOTIFICATIONS: ENV_FIELDS.EMAIL_FROM_NOTIFICATIONS,
  PAYMENT_ALERT_EMAIL: ENV_FIELDS.PAYMENT_ALERT_EMAIL,
  PUBEKA_FAKE_PROVIDERS: ENV_FIELDS.PUBEKA_FAKE_PROVIDERS,
});
export type PaymentJobEnv = z.infer<typeof paymentJobSchema>;
export const PAYMENT_JOB_ENV_NAMES = Object.keys(
  paymentJobSchema.shape,
) as readonly (keyof PaymentJobEnv)[];

export function parsePaymentJobEnv(source: EnvSource = process.env): PaymentJobEnv {
  return parseSubset(paymentJobSchema, source, (env) => [
    ...fakeProvidersProblems(env),
    ...saspayEnvProblems({
      appEnv: env.NEXT_PUBLIC_APP_ENV,
      apiUrl: env.SASPAY_API_URL,
      secretKey: env.SASPAY_SECRET_KEY,
    }),
    ...paymentAlertProblems({
      secretKey: env.SASPAY_SECRET_KEY,
      fakeProviders: env.PUBEKA_FAKE_PROVIDERS,
      alertEmail: env.PAYMENT_ALERT_EMAIL,
    }),
  ]);
}
