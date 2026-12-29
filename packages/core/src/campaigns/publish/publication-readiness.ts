// Ce que les écrans « Aperçu » et « Publier » demandent avant le clic (APPFLOW §8.5-8.6) : la photo (adresse signée valable
// 15 minutes, API_SPEC §13), la clause de responsabilité à accepter ou non, l'état de Meta, la Page, et le rayon réellement
// envoyé à Meta pour chaque ville. LECTURE SEULE : tout membre, même en lecture seule de l'espace ; rien n'est modifié.
import { AppError } from '@pubeka/contracts';
import { cityRadiusKm, isMetaSupportedCurrency } from '@pubeka/platforms';
import type { MemberCtx } from '../../context';
import { geoSchema, readJson } from '../campaign-schemas';
import { loadCampaignPhoto, loadPublishInputs } from './load-inputs';
import { loadPublishRow } from './publish-row';

export interface PublicationReadiness {
  liability_required: boolean;
  visual: {
    status: 'ready' | 'missing' | 'expired';
    url: string | null;
    expires_at: string | null;
  };
  /** La photo de l'étape Sources, même quand un visuel IA est choisi ; `null` : absente, expirée ou supprimée. */
  campaign_photo_url: string | null;
  meta: {
    connection: 'ok' | 'expiring' | 'expired' | 'revoked' | 'none';
    ad_account: {
      id: string;
      meta_ad_account_id: string;
      name: string | null;
      currency: string | null;
      /** La monnaie est dans la liste officielle de Meta ; `null` : monnaie pas encore lue. */
      currency_supported: boolean | null;
    } | null;
    /** La campagne n'a pas de compte alors que l'espace en a, et aucun n'est choisi : l'écran dit « Choisis ton compte », pas « aucun compte ». */
    choose_ad_account: boolean;
    payment_method: 'present' | 'missing' | 'unknown';
  };
  page: {
    id: string;
    name: string | null;
    active: boolean;
    lost: boolean;
    /** Droit de publicité (Meta) : `false` bloque ; `null` inconnu. */
    can_advertise: boolean | null;
  } | null;
  cities: { name: string; radius_km: number; effective_radius_km: number }[];
}

/** Durée de l'adresse signée de la photo montrée à l'écran (API_SPEC §13 : 15 minutes). */
const VISUAL_URL_TTL_S = 900;

/** Adresse signée de la photo de la campagne ; `null` si elle n'est plus disponible. */
async function campaignPhotoUrl(ctx: MemberCtx, campaignId: string): Promise<string | null> {
  const photo = await loadCampaignPhoto(ctx.db, ctx.workspace.id, campaignId, ctx.now());
  const path = photo?.path ?? null;
  if (path === null) return null;
  const signed = await ctx.svc.storage.from('sources').createSignedUrl(path, VISUAL_URL_TTL_S);
  return signed.error === null ? signed.data.signedUrl : null;
}

export async function getPublicationReadiness(
  ctx: MemberCtx,
  campaignId: string,
): Promise<PublicationReadiness> {
  const workspaceId = ctx.workspace.id;
  const row = await loadPublishRow(ctx.db, workspaceId, campaignId);
  const inputs = await loadPublishInputs(ctx.db, workspaceId, row, ctx.now());

  const accepted = await ctx.svc
    .from('publish_liability_acceptances')
    .select('workspace_id')
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (accepted.error !== null) throw new AppError('internal_error', { cause: accepted.error });

  let visual: PublicationReadiness['visual'] = { status: 'missing', url: null, expires_at: null };
  const source = inputs.visual;
  if (source !== null) {
    const expired = source.expiresAt !== null && source.expiresAt.getTime() <= ctx.now().getTime();
    visual = { status: 'expired', url: null, expires_at: null };
    // Visuel IA au rendu absent ou au texte qui déborde : aucune image à montrer, la publication la refuserait aussi.
    if (source.defect !== null && !expired)
      visual = { status: 'missing', url: null, expires_at: null };
    else if (!expired) {
      const signed = await ctx.svc.storage
        .from(source.bucket)
        .createSignedUrl(source.filePath, VISUAL_URL_TTL_S);
      // Fichier supprimé ou stockage en panne : la photo est dite indisponible, l'écran reste utilisable.
      if (signed.error === null) {
        visual = {
          status: 'ready',
          url: signed.data.signedUrl,
          expires_at: new Date(ctx.now().getTime() + VISUAL_URL_TTL_S * 1000).toISOString(),
        };
      }
    }
  }

  let chooseAdAccount = false;
  if (inputs.adAccount === null) {
    const accounts = await ctx.db
      .from('ad_accounts')
      .select('id, is_active')
      .eq('workspace_id', workspaceId);
    if (accounts.error !== null) throw new AppError('internal_error', { cause: accounts.error });
    chooseAdAccount = accounts.data.length > 0 && !accounts.data.some((a) => a.is_active);
  }

  const geo = readJson(geoSchema, row.geo, {});
  return {
    liability_required: accepted.data === null,
    visual,
    // Sans visuel IA, l'image de la pub EST la photo : pas de seconde lecture.
    campaign_photo_url:
      row.visual_id === null ? visual.url : await campaignPhotoUrl(ctx, campaignId),
    meta: {
      connection: inputs.connection === null ? 'none' : inputs.connection.status,
      ad_account:
        inputs.adAccount === null
          ? null
          : {
              id: inputs.adAccount.id,
              meta_ad_account_id: inputs.adAccount.metaAdAccountId,
              name: inputs.adAccount.name,
              currency: inputs.adAccount.currency,
              currency_supported:
                inputs.adAccount.currency === null
                  ? null
                  : isMetaSupportedCurrency(inputs.adAccount.currency),
            },
      choose_ad_account: chooseAdAccount,
      payment_method:
        inputs.adAccount?.hasPaymentMethod === true
          ? 'present'
          : inputs.adAccount?.hasPaymentMethod === false
            ? 'missing'
            : 'unknown',
    },
    page:
      inputs.page === null
        ? null
        : {
            id: inputs.page.id,
            name: inputs.page.name,
            active: inputs.page.active,
            lost: inputs.page.lost,
            can_advertise: inputs.page.canAdvertise,
          },
    cities: (geo.cities ?? []).map((city) => ({
      name: city.name,
      radius_km: city.radius_km,
      effective_radius_km: cityRadiusKm(city.radius_km),
    })),
  };
}
