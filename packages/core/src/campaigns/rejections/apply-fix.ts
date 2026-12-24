// POST …/rejections/{id}/apply-fix : « Appliquer la correction et republier » (APPFLOW §12, EC-CAMP-07).
//
// Remplace le texte refusé par la correction du Modérateur. Depuis S18b, la publicité refusée est MODIFIÉE chez Meta (nouvelle création
// rattachée à la même publicité, `rejected → in_review`) : elle garde son identifiant et ses statistiques. Seulement si elle n'existe plus
// chez Meta (supprimée, archivée), la campagne est republiée par le chemin habituel (`publishCampaign` : `rejected → publishing`,
// tâche `campaign.publish`). Conséquences voulues :
//  - AUCUN quota de campagnes n'est décompté ni retenu : aucun point d'accroche n'est transmis et `publishCampaign` ne retient
//    rien quand des textes de remplacement sont fournis (la campagne a déjà été décomptée, TR-PLA-09) ;
//  - c'est une écriture chez Meta qui peut dépenser : bloquée tant que la publication réelle n'est pas activée (interrupteur
//    `PUBEKA_META_PUBLISH`), sauf avec la fausse Meta ; jamais relancée d'office (EC-META-05) ; `Idempotency-Key` obligatoire ;
//  - AVANT d'écrire quoi que ce soit, le statut de la campagne est RELU chez Meta (lecture seule) : si elle n'est plus refusée
//    (le client a pu gagner son appel et elle diffuse), la correction est refusée (409 `no_longer_rejected`) ; la tâche relit
//    encore avant de supprimer et de créer (voir run-publication.ts) ;
//  - le texte n'est écrit que quand Meta l'a accepté (ou avec le passage en « publication ») : en cas de refus, rien n'a bougé ;
//  - le refus n'est marqué « corrigé » que quand Meta a reçu la correction.
//
// Refus PARTIEL d'un test A/B (EC-META-06) : la campagne continue avec l'autre publicité, donc elle n'est pas « refusée » et ne
// repart pas en publication. Choisir la publicité à corriger viendra avec les visuels (S23) : on le dit (409 `partial_rejection`).
import { isFixableCopyField } from '@pubeka/agents';
import { AppError } from '@pubeka/contracts';
import { calendarDateIn } from '@pubeka/shared';
import type { MemberCtx } from '../../context';
import { assertRole, assertWritable } from '../../workspaces/guards';
import { applyChanges } from '../modify/apply-changes';
import { checkCampaignFields } from '../campaign-fields';
import { copySchema, readJson, type AdCopy } from '../campaign-schemas';
import { nextCampaignStatus } from '../campaign-state';
import { toCampaignView, type CampaignView } from '../campaign-view';
import { loadCostContext } from '../cost-context';
import {
  prepareRemote,
  readMetaStatus,
  resumeOnMeta,
  type CampaignControlDeps,
} from '../publish/campaign-control';
import { loadPublishInputs } from '../publish/load-inputs';
import { assertPageInPlan } from '../publish/page-guard';
import { classifyPreviousCampaign } from '../publish/previous-campaign';
import { assertMetaPublishEnabled } from '../publish/publish-switch';
import { publishCampaign } from '../publish/publish-campaign';
import { loadPublishRow } from '../publish/publish-row';
import type { PublishCampaignDeps, PublishRow } from '../publish/publish-types';
import { isPartial, loadRejectionRow, readStoredReport } from './rejection-view';

function conflict(reason: string, extra: Record<string, unknown> = {}): AppError {
  return new AppError('conflict', { meta: { reason, ...extra } });
}

export interface ApplyFixInput {
  /** `Idempotency-Key` de la requête : une clé = une republication, jamais deux. */
  idempotencyKey: string;
}

/** Publication (tâche, interrupteur), lecture du statut et modification de la publicité chez Meta. */
export interface RejectionFixDeps extends PublishCampaignDeps {
  meta: CampaignControlDeps;
}

/** La publicité refusée existe encore chez Meta : on la MODIFIE (même publicité, mêmes statistiques), Meta la réexamine. */
async function modifyRefusedAd(
  ctx: MemberCtx,
  campaign: PublishRow,
  copy: AdCopy,
  input: ApplyFixInput,
  deps: RejectionFixDeps,
  paused: boolean,
): Promise<CampaignView> {
  const workspaceId = ctx.workspace.id;
  const inputs = await loadPublishInputs(ctx.db, workspaceId, campaign, ctx.now());
  await assertPageInPlan({ svc: ctx.svc, workspaceId }, inputs.page, campaign.page_id);
  const today = calendarDateIn(ctx.now(), ctx.user.timezone);
  if (campaign.end_date !== null && campaign.end_date < today)
    throw new AppError('validation_failed', {
      errors: [
        { field: 'end_date', code: 'invalid_value', message: 'La date de fin est déjà passée.' },
      ],
    });
  checkCampaignFields(
    {
      objective: campaign.objective,
      destination: campaign.destination,
      dailyBudgetUsdCents: campaign.daily_budget_usd_cents,
      startDate: campaign.start_date,
      endDate: campaign.end_date,
      copy,
      targeting: {},
      geo: {},
    },
    new Set(['copy']),
    today,
  );
  const remote = await prepareRemote(ctx, campaign, deps.meta);
  const updated = await applyChanges(ctx, campaign, inputs, { copy }, remote, deps.meta, {
    onReview: { publish_idempotency_key: input.idempotencyKey },
    ...(paused ? { beforeReview: () => resumeOnMeta(deps.meta, remote) } : {}),
  });
  return toCampaignView(updated, await loadCostContext(ctx));
}

export async function applyRejectionFix(
  ctx: MemberCtx,
  campaignId: string,
  rejectionId: string,
  input: ApplyFixInput,
  deps: RejectionFixDeps,
): Promise<CampaignView> {
  assertRole(ctx, ['owner', 'editor']);
  assertWritable(ctx);
  // Republier = écrire chez Meta : même interrupteur que la publication.
  assertMetaPublishEnabled(deps);

  const workspaceId = ctx.workspace.id;
  const campaign = await loadPublishRow(ctx.db, workspaceId, campaignId);
  const rejection = await loadRejectionRow(ctx.db, workspaceId, campaignId, rejectionId);

  const retryable = campaign.status === 'rejected' || campaign.status === 'error';
  if (campaign.publish_idempotency_key === input.idempotencyKey) {
    // Rejeu de la même clé après une correction partie : on rend l'état actuel, jamais une deuxième republication.
    if (!retryable) return toCampaignView(campaign, await loadCostContext(ctx));
    // La même clé sur une campagne encore refusée est celle d'une AUTRE publication (l'originale) : jamais réutilisable ici.
    throw new AppError('idempotency_key_reused');
  }
  if (rejection.fixed_and_republished) throw conflict('already_fixed');

  if (rejection.explain_status !== 'ready') {
    throw conflict('rejection_not_explained', { explain_status: rejection.explain_status });
  }
  const report = readStoredReport(rejection.report);
  if (report === null) throw conflict('rejection_not_explained', { explain_status: 'failed' });

  if (isPartial(rejection, { campaignStatus: campaign.status, variant: null })) {
    throw conflict('partial_rejection', { status: campaign.status });
  }
  if (!report.can_fix) throw conflict('fix_not_applicable', { cause: 'product_not_allowed' });
  const fix = report.fix;
  if (fix === null) throw conflict('fix_not_applicable', { cause: 'no_fix' });
  if (!isFixableCopyField(fix.field)) {
    // Visuel ou page de destination : le client la corrige lui-même (« Modifier moi-même »).
    throw conflict('fix_not_applicable', { cause: 'field_not_text', field: fix.field });
  }
  if (!retryable || !nextCampaignStatus(campaign.status, 'publish').ok) {
    throw conflict('invalid_transition', { status: campaign.status });
  }

  const current = readJson(copySchema, campaign.copy, {});
  const copy: AdCopy = { ...current, [fix.field]: fix.suggested };

  // Meta fait foi : la publicité doit y être toujours refusée (ou en pause). Sinon (appel gagné, elle diffuse ou est en vérification),
  // on ne touche à rien. Une lecture en échec est une erreur claire, rien n'est écrit.
  if (campaign.meta_campaign_id !== null) {
    const remote = await readMetaStatus(ctx, campaignId, deps.meta);
    const state = classifyPreviousCampaign(remote);
    if (state === 'live') throw conflict('no_longer_rejected', { raw_status: remote.rawStatus });
    if (state === 'removable')
      return modifyRefusedAd(ctx, campaign, copy, input, deps, remote.status === 'paused');
  }

  // Aucun point d'accroche de quota : une republication après refus ne décompte rien (EC-CAMP-07).
  const republished = await publishCampaign(
    ctx,
    campaignId,
    { idempotencyKey: input.idempotencyKey, acceptLiability: false, copy },
    { jobs: deps.jobs, metaPublishEnabled: deps.metaPublishEnabled },
  );
  // `publishCampaign` rend l'état actuel SANS republier quand la clé est celle d'une publication précédente : on ne dit jamais
  // « republiée » si la campagne n'est pas repartie.
  if (republished.status !== 'publishing') throw new AppError('idempotency_key_reused');
  return republished;
}
