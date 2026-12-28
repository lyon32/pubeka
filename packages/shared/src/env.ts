// Seul point de lecture des variables d'environnement (ENV_SETUP §1.12, CONVENTIONS §6.10).
// Quatre règles : 1. variable obligatoire absente ou mal formée → refus, avec son nom et
// jamais sa valeur ; 2. PUBEKA_FAKE_PROVIDERS refusée en production ; 3. SasPay : adresse officielle
// de l'environnement et clé assortie (`saspayEnvProblems`) ; 4. tout NEXT_PUBLIC_ hors liste est refusé.
import { z } from 'zod';

export const APP_ENVS = ['development', 'preview', 'production'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

/** Seules variables autorisées à être publiques (lisibles par le navigateur). */
export const PUBLIC_ENV_NAMES = [
  'NEXT_PUBLIC_APP_ENV',
  'NEXT_PUBLIC_SITE_URL',
  'NEXT_PUBLIC_APP_URL',
  'NEXT_PUBLIC_CAPTCHA_SITE_KEY',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SENTRY_DSN',
  'NEXT_PUBLIC_POSTHOG_KEY',
  'NEXT_PUBLIC_POSTHOG_HOST',
] as const;

const FAKE_PROVIDERS = ['meta', 'saspay', 'media', 'ai', 'email'] as const;

/**
 * SasPay : c'est l'ADRESSE qui choisit l'environnement, pas la clé (docs.saspay.me/api-reference/introduction). Une clé `sk_test_`
 * envoyée à l'adresse réelle débite du vrai argent : seules ces deux adresses existent, comparées exactement après `new URL`.
 */
export const SASPAY_SANDBOX_URL = 'https://sandbox-api.saspay.me/api/v1';
export const SASPAY_LIVE_URL = 'https://api.saspay.me/api/v1';

export interface SaspayEnvInput {
  readonly appEnv: string;
  readonly apiUrl: string | undefined;
  readonly secretKey: string | undefined;
}

/**
 * Règles croisées de SasPay (TR-SEC-05), sans jamais citer une valeur reçue. Hors production : seule l'adresse de test et `sk_test_`.
 * Production : seule l'adresse réelle et `sk_live_`. Une clé sans adresse, ou l'inverse, est refusée.
 */
export function saspayEnvProblems(
  input: SaspayEnvInput,
): readonly { name: string; reason: string }[] {
  const { apiUrl, secretKey } = input;
  if (apiUrl === undefined && secretKey === undefined) return [];
  const problems: { name: string; reason: string }[] = [];
  const isProduction = input.appEnv === 'production';
  if (secretKey === undefined) {
    problems.push({ name: 'SASPAY_SECRET_KEY', reason: 'obligatoire avec SASPAY_API_URL' });
  } else if (isProduction && secretKey.startsWith('sk_test_')) {
    problems.push({ name: 'SASPAY_SECRET_KEY', reason: 'clé de test interdite en production' });
  } else if (!isProduction && secretKey.startsWith('sk_live_')) {
    problems.push({
      name: 'SASPAY_SECRET_KEY',
      reason: 'clé de production interdite hors production',
    });
  }
  if (apiUrl === undefined) {
    problems.push({ name: 'SASPAY_API_URL', reason: 'obligatoire avec SASPAY_SECRET_KEY' });
  } else if (!isExactUrl(apiUrl, isProduction ? SASPAY_LIVE_URL : SASPAY_SANDBOX_URL)) {
    problems.push({
      name: 'SASPAY_API_URL',
      reason: `adresse non autorisée ici : seule ${isProduction ? SASPAY_LIVE_URL : SASPAY_SANDBOX_URL} est acceptée`,
    });
  }
  return problems;
}

/** `PUBEKA_FAKE_PROVIDERS` vaut `all`, ou une liste qui contient `saspay` : aucun appel au vrai SasPay. */
export function isSaspayFake(list: string | undefined): boolean {
  if (list === undefined) return false;
  return list === 'all' || list.split(',').some((p) => p.trim() === 'saspay');
}

/**
 * Dès que la clé SasPay est présente et que SasPay n'est pas un faux, `PAYMENT_ALERT_EMAIL` est obligatoire : sans elle, la personne
 * n'est jamais prévenue d'un argent reçu sans activation (EC-PAY-04, EC-PAY-05), ni le client dont la montée arrive trop tard.
 * Le message nomme la variable, jamais une valeur.
 */
export function paymentAlertProblems(input: {
  readonly secretKey: string | undefined;
  readonly fakeProviders: string | undefined;
  readonly alertEmail: string | undefined;
}): readonly { name: string; reason: string }[] {
  if (input.secretKey === undefined || isSaspayFake(input.fakeProviders)) return [];
  return input.alertEmail === undefined
    ? [{ name: 'PAYMENT_ALERT_EMAIL', reason: 'obligatoire avec SASPAY_SECRET_KEY' }]
    : [];
}

/** Vrai si `value`, une fois lue par `new URL`, est exactement `expected` (https, sans identifiants, port, paramètre ni fragment). */
export function isExactUrl(value: string, expected: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === 'https:' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.href === expected
    );
  } catch {
    return false;
  }
}

const url = z.url({ protocol: /^https?$/ });
const text = z.string().min(1);
const optionalText = text.optional();

const fakeProviders = z
  .string()
  .min(1)
  .refine(
    (v) =>
      v === 'all' ||
      v.split(',').every((p) => (FAKE_PROVIDERS as readonly string[]).includes(p.trim())),
    { error: 'all, ou une liste parmi meta,saspay,media,ai,email' },
  );

const jsonObject = z.string().refine(
  (v) => {
    try {
      const parsed: unknown = JSON.parse(v);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
    } catch {
      return false;
    }
  },
  { error: 'objet JSON' },
);

const encryptionKeys = z.string().refine(
  (v) => {
    try {
      const parsed: unknown = JSON.parse(v);
      return z
        .record(
          z.string().min(1),
          z.base64().refine((k) => Buffer.from(k, 'base64').length === 32),
        )
        .refine((o) => Object.keys(o).length > 0)
        .safeParse(parsed).success;
    } catch {
      return false;
    }
  },
  { error: 'objet JSON { identifiant: clé de 32 octets en base64 }' },
);

/** Champs de l'environnement : repris tels quels par les sous-ensembles des tâches de fond (`job-env.ts`). */
export const ENV_FIELDS = {
  // 1.1 Application et domaines
  NEXT_PUBLIC_APP_ENV: z.enum(APP_ENVS),
  NEXT_PUBLIC_SITE_URL: url,
  NEXT_PUBLIC_APP_URL: url,
  SITE_HOSTS: text,
  ADMIN_PATH: z.string().regex(/^[A-Za-z0-9]{32}$/, '32 lettres ou chiffres'),
  APP_SIGNING_SECRET: z
    .base64()
    .refine((v) => Buffer.from(v, 'base64').length >= 32, '32 octets en base64'),
  NEXT_PUBLIC_CAPTCHA_SITE_KEY: optionalText,
  PUBLIC_WEBHOOK_BASE_URL: url.optional(),
  PUBEKA_JOB_DISPATCH: z.enum(['trigger', 'inline']).default('trigger'),
  PUBEKA_FAKE_PROVIDERS: fakeProviders.optional(),
  // Dossier d'issues du faux SasPay pour le parcours P4 (S25) : refusé en production, sans effet sans faux SasPay.
  PUBEKA_FAKE_SASPAY_DIR: optionalText,
  // Interrupteur de la publication RÉELLE chez Meta : seule la valeur exacte `enabled` l'autorise. Non forcé ici, y compris en
  // production : il reste désactivé tant que le chef de projet ne le règle pas (ENV_SETUP §1.1).
  PUBEKA_META_PUBLISH: z.string().optional(),
  // Interrupteur des générations RÉELLES (chaque envoi coûte chez fal ou Higgsfield) : seule la valeur exacte `enabled` l'autorise.
  PUBEKA_MEDIA_GENERATE: z.string().optional(),
  // 1.2 Supabase
  NEXT_PUBLIC_SUPABASE_URL: url,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: z.string().startsWith('sb_publishable_'),
  SUPABASE_URL: url.optional(),
  SUPABASE_SECRET_KEY: z.string().startsWith('sb_secret_'),
  // 1.3 Chiffrement des jetons
  TOKEN_ENCRYPTION_KEYS: encryptionKeys,
  TOKEN_ENCRYPTION_ACTIVE_KEY_ID: text,
  // 1.4 Meta
  META_APP_ID: z.string().regex(/^\d+$/).optional(),
  META_APP_SECRET: z
    .string()
    .regex(/^[0-9a-f]{32}$/i)
    .optional(),
  META_LOGIN_CONFIG_ID: z.string().regex(/^\d+$/).optional(),
  META_GRAPH_API_VERSION: z
    .string()
    .regex(/^v\d+\.\d+$/)
    .optional(),
  META_WEBHOOK_VERIFY_TOKEN: optionalText,
  // 1.5 SasPay
  SASPAY_API_URL: url.optional(),
  SASPAY_SECRET_KEY: z
    .string()
    .regex(/^sk_(test|live)_.+$/)
    .optional(),
  SASPAY_WEBHOOK_SECRET: optionalText,
  // 1.6 IA texte (passerelle OpenRouter, décision D-2 du 15/10/2026) et lecture des sources
  OPENROUTER_API_KEY: optionalText,
  OPENROUTER_DATA_COLLECTION: z.enum(['allow', 'deny']).optional(),
  AGENT_MODELS: jsonObject.optional(),
  JINA_API_KEY: optionalText,
  // 1.7 Images et vidéos
  FAL_KEY: optionalText,
  HF_KEY: optionalText,
  HIGGSFIELD_WEBHOOK_SECRET: optionalText,
  ARK_API_KEY: optionalText,
  BYTEPLUS_WEBHOOK_SECRET: optionalText,
  // 1.8 E-mails
  RESEND_API_KEY: z.string().startsWith('re_').optional(),
  RESEND_WEBHOOK_SECRET: z.string().startsWith('whsec_').optional(),
  EMAIL_FROM_NOTIFICATIONS: optionalText,
  EMAIL_FROM_SUPPORT: optionalText,
  // Adresse de la personne qui gère Pubeka : elle reçoit l'alerte d'un paiement reçu mais non activé (S25). Jamais écrite en dur.
  PAYMENT_ALERT_EMAIL: z.email().optional(),
  // 1.9 Trigger.dev
  TRIGGER_SECRET_KEY: z.string().startsWith('tr_').optional(),
  TRIGGER_PROJECT_REF: z.string().startsWith('proj_').optional(),
  // 1.10 Suivi
  NEXT_PUBLIC_SENTRY_DSN: url.optional(),
  SENTRY_DSN: url.optional(),
  NEXT_PUBLIC_POSTHOG_KEY: optionalText,
  NEXT_PUBLIC_POSTHOG_HOST: url.optional(),
};

const EnvSchema = z.object(ENV_FIELDS).superRefine((env, ctx) => {
  const isProduction = env.NEXT_PUBLIC_APP_ENV === 'production';
  const fail = (name: string, message: string): void => {
    ctx.addIssue({ code: 'custom', path: [name], message });
  };
  if (!env.TOKEN_ENCRYPTION_KEYS.includes(`"${env.TOKEN_ENCRYPTION_ACTIVE_KEY_ID}"`)) {
    fail('TOKEN_ENCRYPTION_ACTIVE_KEY_ID', 'absente de TOKEN_ENCRYPTION_KEYS');
  }
  if (env.PUBEKA_JOB_DISPATCH === 'trigger' && env.TRIGGER_SECRET_KEY === undefined) {
    fail('TRIGGER_SECRET_KEY', 'obligatoire quand PUBEKA_JOB_DISPATCH=trigger');
  }
  if (isProduction && env.PUBEKA_FAKE_PROVIDERS !== undefined) {
    fail('PUBEKA_FAKE_PROVIDERS', 'interdite en production');
  }
  if (isProduction && env.PUBEKA_FAKE_SASPAY_DIR !== undefined) {
    fail('PUBEKA_FAKE_SASPAY_DIR', 'interdite en production');
  }
  if (isProduction && env.PUBEKA_JOB_DISPATCH === 'inline') {
    fail('PUBEKA_JOB_DISPATCH', 'inline interdit en production');
  }
  for (const p of saspayEnvProblems({
    appEnv: env.NEXT_PUBLIC_APP_ENV,
    apiUrl: env.SASPAY_API_URL,
    secretKey: env.SASPAY_SECRET_KEY,
  })) {
    fail(p.name, p.reason);
  }
  for (const p of paymentAlertProblems({
    secretKey: env.SASPAY_SECRET_KEY,
    fakeProviders: env.PUBEKA_FAKE_PROVIDERS,
    alertEmail: env.PAYMENT_ALERT_EMAIL,
  })) {
    fail(p.name, p.reason);
  }
});

export type Env = z.infer<typeof EnvSchema>;

/** Erreur de démarrage : nomme chaque variable fautive, sans jamais montrer sa valeur. */
export class EnvError extends Error {
  constructor(readonly problems: readonly { name: string; reason: string }[]) {
    super(
      `Variables d'environnement invalides : ${problems
        .map((p) => `${p.name} (${p.reason})`)
        .join(', ')}`,
    );
    this.name = 'EnvError';
  }
}

export type EnvSource = Record<string, string | undefined>;

/** Une valeur vide vaut une variable absente (fichiers .env.example recopiés). */
export function cleanEnvSource(source: EnvSource): EnvSource {
  const cleaned: EnvSource = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && value !== '') cleaned[name] = value;
  }
  return cleaned;
}

/** Problèmes de validation d'une variable : son nom et la raison, jamais la valeur reçue. */
export function envProblemsOf(
  issues: readonly z.core.$ZodIssue[],
  cleaned: EnvSource,
): { name: string; reason: string }[] {
  return issues.map((issue) => {
    const name = String(issue.path[0] ?? '(racine)');
    const isMissing = issue.code === 'invalid_type' && cleaned[name] === undefined;
    return { name, reason: isMissing ? 'obligatoire' : formatReason(issue) };
  });
}

export function parseEnv(source: EnvSource): Env {
  const cleaned = cleanEnvSource(source);

  const problems: { name: string; reason: string }[] = [];
  const allowedPublic: readonly string[] = PUBLIC_ENV_NAMES;
  for (const name of Object.keys(cleaned)) {
    if (name.startsWith('NEXT_PUBLIC_') && !allowedPublic.includes(name)) {
      problems.push({ name, reason: 'NEXT_PUBLIC_ non autorisée : jamais de secret public' });
    }
  }

  const result = EnvSchema.safeParse(cleaned);
  if (!result.success) problems.push(...envProblemsOf(result.error.issues, cleaned));
  if (problems.length > 0 || !result.success) throw new EnvError(problems);
  return result.data;
}

function formatReason(issue: z.core.$ZodIssue): string {
  return issue.code === 'custom' ? issue.message : `forme invalide (${issue.code})`;
}

let cached: Env | undefined;

/** Variables du processus, validées une fois. */
export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}
