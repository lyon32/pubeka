// Modifier une publicité déjà lancée, sans la supprimer ni la recréer (S18b).
// Documentation lue le 24/12/2026 :
//  - une création publicitaire ne se modifie pas (sauf son nom et son statut) : on en crée une nouvelle, puis on la rattache à la même
//    publicité avec `creative={"creative_id":…}` :
//    https://developers.facebook.com/documentation/ads-commerce/marketing-api/asyncrequests
//  - changer le ciblage ou le contenu relance l'examen de Meta ; changer le budget ou le calendrier, non :
//    https://www.facebook.com/business/help/204798856225114
//
// Aucun renvoi automatique (SECURITY_NOTES EC-META-05) : après une réponse perdue, on LIT ce que Meta montre. Si la modification y est,
// elle est acquise ; sinon l'erreur d'origine remonte et la personne décide. Toutes les valeurs envoyées sont absolues : redemander la
// même modification ne la cumule jamais.
import { z } from 'zod';
import type { PlatformCampaignRefs, PlatformUpdateResult, PublishPatch } from '../types';
import { planChanges, sendChanges, type CampaignChanges } from './campaign-actions';
import { buildCreativePayload, creativeContext, mediaItemsOf } from './create-campaign';
import type { UploadedMedia } from './creative';
import { isAmbiguousMetaFailure, MetaValidationError } from './errors';
import type { GraphClient } from './graph';
import { uploadMediaItem, type UploadOptions } from './media-upload';

export interface ModifyCampaignDeps {
  graph: GraphClient;
  upload: UploadOptions;
}

const text = z.string().optional();
const keyed = z.array(z.looseObject({ key: z.coerce.string(), radius: z.number().optional() }));
const adsetSchema = z.looseObject({
  daily_budget: z.coerce.number().optional(),
  end_time: text,
  targeting: z
    .looseObject({
      age_min: z.number().optional(),
      age_max: z.number().optional(),
      genders: z.array(z.number()).optional(),
      geo_locations: z
        .looseObject({
          countries: z.array(z.string()).optional(),
          cities: keyed.optional(),
          regions: keyed.optional(),
          geo_markets: keyed.optional(),
        })
        .optional(),
    })
    .optional(),
});
const adSchema = z.looseObject({
  creative: z
    .looseObject({
      id: text,
      image_hash: text,
      object_story_spec: z
        .looseObject({ link_data: z.looseObject({ image_hash: text }).optional() })
        .optional(),
    })
    .optional(),
});
const createdSchema = z.looseObject({ id: z.string().min(1) });

type Targeting = NonNullable<CampaignChanges['adset']['targeting']>;
type RemoteTargeting = NonNullable<z.infer<typeof adsetSchema>['targeting']>;

const same = (a: readonly string[], b: readonly string[]): boolean =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/** Même zone, même âge, même genre ? Meta ajoute ses propres champs (nom, pays…) : on ne compare que ce qu'on a envoyé. */
function sameTargeting(wanted: Targeting, remote: RemoteTargeting | undefined): boolean {
  if (remote === undefined) return false;
  const geo = remote.geo_locations ?? {};
  const places = (items: { key: string; radius?: number | undefined }[] | undefined): string[] =>
    (items ?? []).map((item) => `${item.key}:${String(item.radius ?? '')}`);
  const keys = (items: { key: string }[] | undefined): string[] =>
    (items ?? []).map((item) => item.key);
  return (
    same(wanted.geo_locations.countries ?? [], geo.countries ?? []) &&
    same(places(wanted.geo_locations.cities), places(geo.cities)) &&
    same(keys(wanted.geo_locations.regions), keys(geo.regions)) &&
    same(keys(wanted.geo_locations.geo_markets), keys(geo.geo_markets)) &&
    wanted.age_min === remote.age_min &&
    wanted.age_max === remote.age_max &&
    same((wanted.genders ?? []).map(String), (remote.genders ?? []).map(String))
  );
}

/** Meta montre-t-il déjà ces changements ? Une lecture impossible vaut « non confirmé ». */
async function changesApplied(
  graph: GraphClient,
  accessToken: string,
  refs: PlatformCampaignRefs,
  changes: CampaignChanges,
): Promise<boolean> {
  try {
    if (changes.name !== undefined) {
      const raw = await graph.get(refs.campaignId, { access_token: accessToken, fields: 'name' });
      if (z.looseObject({ name: text }).parse(raw).name !== changes.name) return false;
    }
    const { daily_budget: budget, end_time: end, targeting } = changes.adset;
    if (budget === undefined && end === undefined && targeting === undefined) return true;
    if (!refs.adsetId) return false;
    const adset = adsetSchema.parse(
      await graph.get(refs.adsetId, {
        access_token: accessToken,
        fields: 'daily_budget,end_time,targeting',
      }),
    );
    return (
      (budget === undefined || adset.daily_budget === budget) &&
      (end === undefined || Date.parse(adset.end_time ?? '') === Date.parse(end)) &&
      (targeting === undefined || sameTargeting(targeting, adset.targeting))
    );
  } catch {
    return false;
  }
}

async function readCreative(
  graph: GraphClient,
  accessToken: string,
  adId: string,
): Promise<{ id: string | null; imageHash: string | null }> {
  const raw = await graph.get(adId, {
    access_token: accessToken,
    fields: 'creative{id,image_hash,object_story_spec}',
  });
  const creative = adSchema.parse(raw).creative;
  return {
    id: creative?.id ?? null,
    imageHash: creative?.object_story_spec?.link_data?.image_hash ?? creative?.image_hash ?? null,
  };
}

async function replaceCreative(
  deps: ModifyCampaignDeps,
  accessToken: string,
  refs: PlatformCampaignRefs,
  { spec, keepImage }: NonNullable<PublishPatch['creative']>,
): Promise<string> {
  const { graph } = deps;
  const adId = refs.adId;
  if (!adId) throw new MetaValidationError('La publicité est introuvable.');
  const context = creativeContext(spec);

  let uploaded: UploadedMedia[] = [];
  let used = spec;
  if (keepImage) {
    // La photo d'origine a pu expirer chez Pubeka : l'image déjà acceptée par Meta est réutilisée par son empreinte.
    const { imageHash } = await readCreative(graph, accessToken, adId);
    if (imageHash === null)
      throw new MetaValidationError(
        "L'image actuelle de la publicité est introuvable. Choisissez une photo.",
      );
    uploaded = [{ type: 'image', hash: imageHash }];
    used = { ...spec, creative: { ...spec.creative, mediaType: 'image' } };
  } else {
    const items = mediaItemsOf(spec);
    if (items.length === 0 && spec.creative.mediaType !== 'none')
      throw new MetaValidationError('Choisissez une photo.');
    for (const item of items)
      uploaded.push(
        await uploadMediaItem(graph, context.adAccountId, accessToken, item, deps.upload),
      );
  }

  const { creativePayload, inline } = await buildCreativePayload(
    graph,
    accessToken,
    used,
    context,
    uploaded,
  );
  if (inline)
    throw new MetaValidationError(
      'Le contenu de ce format de publicité ne se modifie pas. Dupliquez la campagne.',
    );

  const auth = { access_token: accessToken };
  const creativeId = createdSchema.parse(
    await graph.post(`${context.adAccountId}/adcreatives`, creativePayload, auth),
  ).id;
  try {
    await graph.post(adId, { creative: { creative_id: creativeId } }, auth);
  } catch (error) {
    if (isAmbiguousMetaFailure(error)) {
      const current = await readCreative(graph, accessToken, adId).catch(() => null);
      if (current?.id === creativeId) return creativeId;
      throw error; // Non confirmé : la nouvelle création reste, Meta peut encore l'appliquer.
    }
    // Refus net : la publicité garde son contenu, la création inutilisée est retirée.
    await graph.delete(creativeId, auth).catch(() => undefined);
    throw error;
  }
  return creativeId;
}

export async function modifyCampaign(
  deps: ModifyCampaignDeps,
  accessToken: string,
  refs: PlatformCampaignRefs,
  patch: PublishPatch,
): Promise<PlatformUpdateResult> {
  const changes = await planChanges(deps.graph, accessToken, refs, patch);
  try {
    await sendChanges(deps.graph, accessToken, refs, changes);
  } catch (error) {
    if (
      !isAmbiguousMetaFailure(error) ||
      !(await changesApplied(deps.graph, accessToken, refs, changes))
    )
      throw error;
  }
  if (patch.creative === undefined) return { creativeId: null };
  return { creativeId: await replaceCreative(deps, accessToken, refs, patch.creative) };
}
