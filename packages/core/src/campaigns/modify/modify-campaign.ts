// POST …/campaigns/{id}/update : modifier une publicité DÉJÀ LANCÉE sans la recréer (S18b, onglet Réglages).
//
// Modifiables : nom, budget par jour, date de fin, textes, image (parmi les photos de l'analyse), zone. Figés : objectif, destination,
// Page, compte publicitaire et date de début (dupliquer la campagne). Un brouillon se modifie par `PATCH` (update-campaign.ts).
//
// Deux confirmations sont exigées PAR LE SERVEUR, jamais seulement par l'écran :
//  - `confirm_spend` quand la dépense prévue augmente (budget relevé ou date de fin repoussée) ;
//  - `confirm_review` quand Meta va réexaminer la publicité (textes, image ou zone).
import { AppError, type FieldError } from '@pubeka/contracts';
import { calendarDateIn } from '@pubeka/shared';
import type { MemberCtx } from '../../context';
import { assertRole, assertWritable } from '../../workspaces/guards';
import { checkCampaignFields } from '../campaign-fields';
import {
  copySchema,
  geoSchema,
  readJson,
  targetingSchema,
  type AdCopy,
  type Geo,
} from '../campaign-schemas';
import type { CampaignStatus } from '../campaign-state';
import { toCampaignView, type CampaignView } from '../campaign-view';
import { loadCostContext } from '../cost-context';
import { prepareRemote, type CampaignControlDeps } from '../publish/campaign-control';
import { loadPhotos, loadPublishInputs, type PublishInputs } from '../publish/load-inputs';
import { assertPageInPlan } from '../publish/page-guard';
import { loadPublishRow } from '../publish/publish-row';
import type { PublishRow } from '../publish/publish-types';
import { assertMetaPublishEnabled } from '../publish/publish-switch';
import { loadCampaignAds } from '../rejections/review-ads';
import {
  applyChanges,
  changedFields,
  conflict,
  REVIEWED_FIELDS,
  type CampaignChanges,
} from './apply-changes';

export interface ModifyCampaignInput {
  version: number;
  name?: string | undefined;
  daily_budget_usd_cents?: number | undefined;
  end_date?: string | undefined;
  geo?: Geo | undefined;
  copy?: Pick<AdCopy, 'primary_text' | 'headline' | 'description'> | undefined;
  /** Une photo de l'analyse de cette campagne. */
  visual_source_id?: string | undefined;
  confirm_spend?: boolean | undefined;
  confirm_review?: boolean | undefined;
}

const MODIFIABLE: readonly CampaignStatus[] = ['in_review', 'active', 'paused', 'rejected'];

function invalid(errors: FieldError[]): AppError {
  return new AppError('validation_failed', { errors });
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const places = (geo: Geo): unknown => [geo.countries ?? [], geo.cities ?? []];

/** Ce qui change vraiment : une valeur identique n'est ni envoyée ni soumise à confirmation. */
async function diff(
  ctx: MemberCtx,
  row: PublishRow,
  inputs: PublishInputs,
  input: ModifyCampaignInput,
): Promise<CampaignChanges> {
  const copy = readJson(copySchema, row.copy, {});
  const geo = readJson(geoSchema, row.geo, {});
  const changes: CampaignChanges = {};
  if (input.name !== undefined && input.name !== row.name) changes.name = input.name;
  if (
    input.daily_budget_usd_cents !== undefined &&
    input.daily_budget_usd_cents !== row.daily_budget_usd_cents
  )
    changes.dailyBudgetUsdCents = input.daily_budget_usd_cents;
  if (input.end_date !== undefined && input.end_date !== row.end_date)
    changes.endDate = input.end_date;
  if (input.geo !== undefined && !sameJson(places(input.geo), places(geo))) changes.geo = input.geo;
  if (input.copy !== undefined) {
    const merged: AdCopy = { ...copy, ...input.copy };
    if (
      merged.primary_text !== copy.primary_text ||
      (merged.headline ?? '') !== (copy.headline ?? '') ||
      (merged.description ?? '') !== (copy.description ?? '')
    )
      changes.copy = merged;
  }
  if (input.visual_source_id !== undefined && input.visual_source_id !== inputs.visual?.sourceId) {
    const photos = await loadPhotos(ctx.db, ctx.workspace.id, inputs.sourceIds);
    const photo = photos.find((p) => p.sourceId === input.visual_source_id);
    if (photo === undefined)
      throw invalid([
        {
          field: 'visual_source_id',
          code: 'not_found',
          message: 'Choisis une des photos de cette campagne.',
        },
      ]);
    if (photo.expiresAt !== null && photo.expiresAt <= ctx.now())
      throw new AppError('gone', { meta: { reason: 'visual_expired' } });
    changes.visual = photo;
  }
  return changes;
}

function assertAllowed(ctx: MemberCtx, row: PublishRow, changes: CampaignChanges): void {
  const today = calendarDateIn(ctx.now(), ctx.user.timezone);
  if (changes.endDate !== undefined && changes.endDate < today)
    throw invalid([
      { field: 'end_date', code: 'invalid_value', message: 'La date de fin est déjà passée.' },
    ]);
  const changed = new Set<string>();
  if (changes.dailyBudgetUsdCents !== undefined) changed.add('daily_budget_usd_cents');
  if (changes.endDate !== undefined) changed.add('end_date');
  if (changes.geo !== undefined) changed.add('geo');
  if (changes.copy !== undefined) changed.add('copy');
  checkCampaignFields(
    {
      objective: row.objective,
      destination: row.destination,
      dailyBudgetUsdCents: changes.dailyBudgetUsdCents ?? row.daily_budget_usd_cents,
      startDate: row.start_date,
      endDate: changes.endDate ?? row.end_date,
      copy: changes.copy ?? readJson(copySchema, row.copy, {}),
      targeting: readJson(targetingSchema, row.targeting, {}),
      geo: changes.geo ?? readJson(geoSchema, row.geo, {}),
    },
    changed,
    today,
  );
}

function assertConfirmed(
  row: PublishRow,
  changes: CampaignChanges,
  input: ModifyCampaignInput,
): void {
  const errors: FieldError[] = [];
  const spendsMore =
    (changes.dailyBudgetUsdCents ?? 0) > (row.daily_budget_usd_cents ?? 0) ||
    (changes.endDate !== undefined && changes.endDate > (row.end_date ?? ''));
  if (spendsMore && input.confirm_spend !== true)
    errors.push({
      field: 'confirm_spend',
      code: 'required',
      message: 'Confirme la hausse de la dépense prévue.',
    });
  if (
    changedFields(changes).some((field) => REVIEWED_FIELDS.includes(field)) &&
    input.confirm_review !== true
  )
    errors.push({
      field: 'confirm_review',
      code: 'required',
      message: 'Confirme que Meta va réexaminer la publicité.',
    });
  if (errors.length > 0) throw invalid(errors);
}

export async function modifyPublishedCampaign(
  ctx: MemberCtx,
  campaignId: string,
  input: ModifyCampaignInput,
  deps: CampaignControlDeps,
): Promise<CampaignView> {
  assertRole(ctx, ['owner', 'editor']);
  assertWritable(ctx);
  // Écrire chez Meta peut relever la dépense : même interrupteur que la publication.
  assertMetaPublishEnabled(deps);

  const workspaceId = ctx.workspace.id;
  const row = await loadPublishRow(ctx.db, workspaceId, campaignId);
  const inputs = await loadPublishInputs(ctx.db, workspaceId, row, ctx.now());
  if (!MODIFIABLE.includes(row.status))
    throw conflict('not_modifiable', { status: row.status, current_version: row.version });
  // EC-CAMP-09 : la Page n'est plus dans la formule, la campagne continue mais ne se modifie plus.
  await assertPageInPlan({ svc: ctx.svc, workspaceId }, inputs.page, row.page_id);
  if (input.version !== row.version)
    throw conflict('stale_version', { current_version: row.version });

  const changes = await diff(ctx, row, inputs, input);
  const fields = changedFields(changes);
  if (fields.length === 0)
    throw invalid([{ field: 'body', code: 'required', message: 'Aucun champ à modifier.' }]);
  assertAllowed(ctx, row, changes);
  assertConfirmed(row, changes, input);
  // Test A/B : les textes et l'image diffèrent par publicité ; choisir laquelle modifier viendra avec les visuels (S23).
  if (
    (fields.includes('copy') || fields.includes('visual')) &&
    (await loadCampaignAds(ctx.svc, workspaceId, campaignId)).length > 1
  )
    throw conflict('multiple_ads', { current_version: row.version });

  const remote = await prepareRemote(ctx, row, deps);
  const updated = await applyChanges(ctx, row, inputs, changes, remote, deps);
  return toCampaignView(updated, await loadCostContext(ctx));
}
