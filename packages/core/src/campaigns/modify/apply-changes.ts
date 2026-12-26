// Envoi d'une modification à Meta, partagé par « Enregistrer » (onglet Réglages) et par la correction d'un refus (S18b).
//
// Règles :
//  - UNE modification à la fois : `modifying_since` est posé par une écriture gardée par la version lue, AVANT le premier appel. Deux
//    clics, ou deux personnes, n'envoient jamais deux modifications ensemble (EC-TEAM-08, EC-CAMP-01) ;
//  - trois étapes, dans l'ordre : nom, puis budget, date de fin et zone, puis textes et image. Chaque étape acceptée par Meta est
//    enregistrée AUSSITÔT : Pubeka ne montre jamais une valeur que Meta n'a pas confirmée, ni n'oublie une valeur qu'il a acceptée ;
//  - une étape qui échoue arrête tout. L'erreur dit ce qui a déjà été appliqué (`meta.applied`) et si le résultat est incertain
//    (`meta.uncertain`). Le connecteur a déjà LU chez Meta avant de la lever ; rien n'est renvoyé d'office (EC-META-05) ;
//  - textes, image et zone relancent l'examen de Meta (https://www.facebook.com/business/help/204798856225114) : la campagne passe en
//    vérification. En pause, elle y reste : Meta l'examine sans la diffuser.
import { AppError } from '@pubeka/contracts';
import { replaceVisualWithPhoto, type TablesUpdate } from '@pubeka/db';
import { isAmbiguousMetaFailure, toAppError, type PublishPatch } from '@pubeka/platforms';
import { createLogger } from '@pubeka/shared';
import type { MemberCtx } from '../../context';
import { compact, type AdCopy, type Geo } from '../campaign-schemas';
import type { CampaignEvent } from '../campaign-state';
import { metaName } from '../publish/build-spec';
import { buildCampaignSpec } from '../publish/campaign-spec';
import type { CampaignControlDeps, Remote } from '../publish/campaign-control';
import type { PublishInputs, VisualInfo } from '../publish/load-inputs';
import { loadPublishRow } from '../publish/publish-row';
import type { PublishRow } from '../publish/publish-types';
import { applyTransition, recordStatusEvent } from '../publish/transitions';

const logger = createLogger({ base: { module: 'campaign-modify' } });

/** Au-delà, une modification « en cours » vient d'un processus mort : elle ne bloque plus. */
const ABANDONED_AFTER_MS = 5 * 60_000;
const IMAGE_URL_TTL_S = 3600;

/** Valeurs COMPLÈTES après modification (textes fusionnés) ; seules les clés présentes changent. */
export interface CampaignChanges {
  name?: string;
  dailyBudgetUsdCents?: number;
  endDate?: string;
  geo?: Geo;
  copy?: AdCopy;
  visual?: VisualInfo;
}

export type ChangedField = 'name' | 'budget' | 'end_date' | 'geo' | 'copy' | 'visual';
/** Ce que Meta réexamine. */
export const REVIEWED_FIELDS: readonly ChangedField[] = ['geo', 'copy', 'visual'];

export function changedFields(changes: CampaignChanges): ChangedField[] {
  const fields: [ChangedField, unknown][] = [
    ['name', changes.name],
    ['budget', changes.dailyBudgetUsdCents],
    ['end_date', changes.endDate],
    ['geo', changes.geo],
    ['copy', changes.copy],
    ['visual', changes.visual],
  ];
  return fields.flatMap(([field, value]) => (value === undefined ? [] : [field]));
}

export function conflict(reason: string, extra: Record<string, unknown> = {}): AppError {
  return new AppError('conflict', { meta: { reason, ...extra } });
}

/** Réserve la campagne pour cette modification ; quelqu'un d'autre a écrit entre-temps → 409. */
async function claim(ctx: MemberCtx, row: PublishRow): Promise<void> {
  const since = Date.parse(row.modifying_since ?? '');
  if (ctx.now().getTime() - since < ABANDONED_AFTER_MS)
    throw conflict('modification_in_progress', { current_version: row.version });
  const written = await ctx.svc
    .from('campaigns')
    .update({ modifying_since: ctx.now().toISOString() })
    .eq('workspace_id', row.workspace_id)
    .eq('id', row.id)
    .eq('status', row.status)
    .eq('version', row.version)
    .select('id');
  if (written.error !== null) throw new AppError('internal_error', { cause: written.error });
  if (written.data.length > 0) return;
  const latest = await loadPublishRow(ctx.db, row.workspace_id, row.id);
  throw conflict('stale_version', { current_version: latest.version });
}

async function save(
  ctx: MemberCtx,
  row: PublishRow,
  values: TablesUpdate<'campaigns'>,
): Promise<void> {
  const written = await ctx.svc
    .from('campaigns')
    .update(values)
    .eq('workspace_id', row.workspace_id)
    .eq('id', row.id);
  if (written.error !== null) throw new AppError('internal_error', { cause: written.error });
}

interface Step {
  fields: ChangedField[];
  patch: PublishPatch;
  values: TablesUpdate<'campaigns'>;
  /** Photo qui remplace le visuel IA de la campagne : écrite en base APRÈS l'accord de Meta (S23). */
  photoSourceId?: string;
}

/** Tout est lu et vérifié ici, avant le premier envoi : une valeur refusée n'envoie rien du tout. */
async function planSteps(
  ctx: MemberCtx,
  row: PublishRow,
  inputs: PublishInputs,
  changes: CampaignChanges,
  remote: Remote,
  deps: CampaignControlDeps,
): Promise<Step[]> {
  const steps: Step[] = [];
  const fields = changedFields(changes);
  if (changes.name !== undefined) {
    steps.push({
      fields: ['name'],
      // Le nom chez Meta garde la référence de publication : c'est elle qui retrouve la campagne (EC-META-05).
      patch: { name: metaName(changes.name, row.publish_ref ?? '') },
      values: { name: changes.name },
    });
  }
  if (fields.every((field) => field === 'name')) return steps;

  const spec = await buildCampaignSpec({
    svc: ctx.svc,
    connector: deps.connector,
    token: remote.token,
    row: {
      ...row,
      name: changes.name ?? row.name,
      daily_budget_usd_cents: changes.dailyBudgetUsdCents ?? row.daily_budget_usd_cents,
      end_date: changes.endDate ?? row.end_date,
      geo: changes.geo ?? row.geo,
      copy: changes.copy ?? row.copy,
    },
    inputs: { ...inputs, visual: changes.visual ?? inputs.visual },
    now: ctx.now(),
    image: changes.visual === undefined ? null : { ttlSeconds: IMAGE_URL_TTL_S },
  });
  const settings = fields.filter((f) => f === 'budget' || f === 'end_date' || f === 'geo');
  if (settings.length > 0) {
    steps.push({
      fields: settings,
      patch: {
        ...(changes.dailyBudgetUsdCents === undefined
          ? {}
          : { dailyBudgetUsdCents: changes.dailyBudgetUsdCents, account: spec.account }),
        ...(changes.endDate === undefined ? {} : { endDate: changes.endDate }),
        ...(changes.geo === undefined ? {} : { targeting: spec.targeting }),
      },
      values: {
        ...(changes.dailyBudgetUsdCents === undefined
          ? {}
          : { daily_budget_usd_cents: changes.dailyBudgetUsdCents }),
        ...(changes.endDate === undefined ? {} : { end_date: changes.endDate }),
        ...(changes.geo === undefined ? {} : { geo: compact(changes.geo) }),
      },
    });
  }
  const content = fields.filter((f) => f === 'copy' || f === 'visual');
  if (content.length > 0) {
    // Visuel IA remplacé par une photo : `campaigns.visual_id` et `visual_source_id` sont exclusifs, la bascule se fait en une
    // transaction après l'accord de Meta (`replaceVisualWithPhoto`), pas par une écriture directe.
    const photoSourceId = changes.visual?.sourceId ?? null;
    const replacesAi = typeof row.visual_id === 'string' && photoSourceId !== null;
    steps.push({
      fields: content,
      patch: { creative: { spec, keepImage: changes.visual === undefined } },
      values: {
        ...(changes.copy === undefined ? {} : { copy: compact(changes.copy) }),
        ...(changes.visual === undefined || replacesAi ? {} : { visual_source_id: photoSourceId }),
      },
      ...(replacesAi ? { photoSourceId } : {}),
    });
  }
  return steps;
}

async function saveCreative(
  ctx: MemberCtx,
  row: PublishRow,
  adId: string | null,
  creativeId: string,
): Promise<void> {
  if (adId === null) return;
  const written = await ctx.svc
    .from('ads')
    .update({ meta_creative_id: creativeId })
    .eq('workspace_id', row.workspace_id)
    .eq('campaign_id', row.id)
    .eq('meta_ad_id', adId);
  // Meta a accepté : un identifiant de création non rangé ne défait rien, il est journalisé.
  if (written.error !== null)
    logger.error('Création publicitaire non rangée', {
      campaignId: row.id,
      code: written.error.code,
    });
}

/** Écriture en base après l'accord de Meta : au plus deux tentatives, immédiates (la fonction SQL se rejoue sans effet double). */
const REPLACE_ATTEMPTS = 2;

/**
 * Meta a accepté la photo : la base la suit. Jamais de second appel à Meta (EC-META-05) : seule l'écriture EN BASE est retentée, une
 * fois, tout de suite. Si elle échoue encore (ou refuse : `campaign_not_found`, `source_not_found`), la modification s'arrête avec
 * `meta.reason = visual_not_recorded` et `meta.applied` (comme une étape refusée) : Meta a la photo, pas la base, et le journal le dit.
 * La même modification renvoyée rattrape la base.
 */
async function replaceAfterMeta(ctx: MemberCtx, row: PublishRow, sourceId: string): Promise<void> {
  let cause: unknown = null;
  for (let attempt = 1; attempt <= REPLACE_ATTEMPTS; attempt += 1) {
    try {
      const result = await replaceVisualWithPhoto(ctx.svc, {
        workspaceId: row.workspace_id,
        campaignId: row.id,
        sourceId,
        now: ctx.now().toISOString(),
      });
      if (result.outcome === 'done' || result.outcome === 'noop') return;
      // Refus net de la base : une seconde tentative donnerait la même réponse.
      cause = new Error(`replace_visual_with_photo : ${result.outcome}`);
      break;
    } catch (error) {
      cause = error;
    }
  }
  logger.error('Photo acceptée par Meta, base non mise à jour', {
    campaignId: row.id,
    sourceId,
    err: cause,
  });
  throw new AppError('internal_error', { meta: { reason: 'visual_not_recorded' }, cause });
}

function reviewEvent(status: PublishRow['status']): CampaignEvent | null {
  if (status === 'active' || status === 'rejected') return 'modify';
  // Republication ratée, ancienne publicité encore refusée chez Meta : elle repart en examen.
  return status === 'error' ? 'sent' : null;
}

export interface ApplyOptions {
  /** Écrit avec le passage en vérification (clé d'idempotence d'une correction de refus). */
  onReview?: TablesUpdate<'campaigns'>;
  /** Dernier ordre chez Meta avant le changement de statut (remettre en route une publicité en pause). */
  beforeReview?: () => Promise<void>;
}

/** Applique la modification et rend la campagne à jour. `row` doit être la ligne lue juste avant. */
export async function applyChanges(
  ctx: MemberCtx,
  row: PublishRow,
  inputs: PublishInputs,
  changes: CampaignChanges,
  remote: Remote,
  deps: CampaignControlDeps,
  options: ApplyOptions = {},
): Promise<PublishRow> {
  const steps = await planSteps(ctx, row, inputs, changes, remote, deps);
  await claim(ctx, row);

  const applied: ChangedField[] = [];
  let failure: AppError | null = null;
  try {
    for (const step of steps) {
      const result = await deps.connector.updateCampaign(remote.token, remote.refs, step.patch);
      applied.push(...step.fields);
      await save(ctx, row, step.values);
      if (result.creativeId !== null)
        await saveCreative(ctx, row, remote.refs.adId, result.creativeId);
      if (step.photoSourceId !== undefined) await replaceAfterMeta(ctx, row, step.photoSourceId);
    }
    await options.beforeReview?.();
  } catch (error) {
    const cause = toAppError(error);
    failure = new AppError(cause.code, {
      ...cause.opts,
      meta: { ...cause.opts.meta, applied, uncertain: isAmbiguousMetaFailure(error) },
    });
  }

  // Quoi qu'il arrive : la réservation est levée et l'examen déjà relancé chez Meta est montré.
  const reviewed = applied.some((field) => REVIEWED_FIELDS.includes(field));
  const event = reviewed && !(failure && options.beforeReview) ? reviewEvent(row.status) : null;
  let latest: PublishRow | null = null;
  if (event !== null) {
    latest = await applyTransition(ctx.svc, row, event, {
      modifying_since: null,
      publish_error: null,
      ...options.onReview,
    });
    if (latest !== null) await closeRejections(ctx, latest);
  }
  if (latest === null) {
    await save(ctx, row, { modifying_since: null });
    latest = await loadPublishRow(ctx.svc, row.workspace_id, row.id);
  }
  if (applied.length > 0)
    await recordStatusEvent(ctx.svc, latest, latest.status, 'user', {
      event: 'modify',
      reason: applied.join(','),
    });
  if (failure !== null) throw failure;
  return latest;
}

/** La publicité refusée a été modifiée et repart en examen : ses refus ouverts sont traités. */
async function closeRejections(ctx: MemberCtx, row: PublishRow): Promise<void> {
  const fixed = await ctx.svc
    .from('rejections')
    .update({ fixed_and_republished: true })
    .eq('workspace_id', row.workspace_id)
    .eq('campaign_id', row.id)
    .eq('fixed_and_republished', false);
  if (fixed.error !== null)
    logger.error('Refus non marqué corrigé', { campaignId: row.id, code: fixed.error.code });
}
