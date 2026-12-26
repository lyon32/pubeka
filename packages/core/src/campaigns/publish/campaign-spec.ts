// D'une ligne `campaigns` à la demande complète envoyée à Meta : monnaie du compte, zone résolue, photo signée. Partagé par la tâche de
// publication (S16) et par la modification d'une publicité déjà lancée (S18b). Lectures seulement ; rien ne vient du navigateur.
import { AppError } from '@pubeka/contracts';
import { unwrap, type ServiceClient } from '@pubeka/db';
import {
  assertValidCampaign,
  toAppError,
  type PlatformToken,
  type PublishSpec,
} from '@pubeka/platforms';
import {
  copySchema,
  geoSchema,
  readJson,
  targetingSchema,
  trackingSchema,
} from '../campaign-schemas';
import { loadAccountCurrency } from './account-rate';
import { buildPublishSpec } from './build-spec';
import { unusableVisualError, type PublishInputs, type VisualInfo } from './load-inputs';
import { resolveLocations, type LocationFinder } from './locations';
import type { PublishRow } from './publish-types';

async function ownerCountry(svc: ServiceClient, workspaceId: string): Promise<string | null> {
  const ws = unwrap<{ owner_id: string } | null>(
    await svc.from('workspaces').select('owner_id').eq('id', workspaceId).maybeSingle(),
  );
  if (ws === null) return null;
  const profile = unwrap<{ country_code: string | null } | null>(
    await svc.from('profiles').select('country_code').eq('id', ws.owner_id).maybeSingle(),
  );
  return profile?.country_code ?? null;
}

/** Adresse signée de la photo : Meta la télécharge pendant la création (hôte du stockage de Pubeka seulement, anti-SSRF). */
async function signedPhotoUrl(
  svc: ServiceClient,
  visual: VisualInfo | null,
  ttlSeconds: number,
): Promise<string> {
  if (visual === null) {
    throw new AppError('validation_failed', {
      errors: [
        { field: 'visual', code: 'required', message: 'Ajoute une photo : la pub en a besoin.' },
      ],
    });
  }
  const unusable = unusableVisualError(visual);
  if (unusable !== null) throw unusable;
  const signed = await svc.storage.from(visual.bucket).createSignedUrl(visual.filePath, ttlSeconds);
  if (signed.error !== null) {
    // Fichier supprimé entre la route et la tâche : le même 410 que la route (EC-CAMP-06).
    throw new AppError('gone', { meta: { reason: 'visual_expired' }, cause: signed.error });
  }
  return signed.data.signedUrl;
}

export interface CampaignSpecInput {
  svc: ServiceClient;
  connector: LocationFinder;
  token: PlatformToken;
  row: PublishRow;
  inputs: PublishInputs;
  now: Date;
  /** `null` : la publicité garde l'image que Meta a déjà (modification des textes). */
  image: { ttlSeconds: number } | null;
}

export async function buildCampaignSpec(input: CampaignSpecInput): Promise<PublishSpec> {
  const { svc, row, inputs } = input;
  if (inputs.page === null || inputs.adAccount === null) throw new AppError('meta_not_connected');
  const account = await loadAccountCurrency(svc, inputs.adAccount.currency, input.now);
  const geo = readJson(geoSchema, row.geo, {});
  const locations = await resolveLocations(
    input.connector,
    input.token,
    geo,
    await ownerCountry(svc, row.workspace_id),
  );
  const spec = buildPublishSpec({
    campaign: {
      name: row.name,
      objective: row.objective,
      destination: row.destination,
      optimization_goal: row.optimization_goal,
      geo,
      targeting: readJson(targetingSchema, row.targeting, {}),
      daily_budget_usd_cents: row.daily_budget_usd_cents,
      start_date: row.start_date,
      end_date: row.end_date,
      copy: readJson(copySchema, row.copy, {}),
      tracking: readJson(trackingSchema, row.tracking, null),
    },
    ref: row.publish_ref ?? '',
    page: inputs.page,
    adAccount: inputs.adAccount,
    account,
    website: inputs.business.website,
    mediaUrl:
      input.image === null
        ? null
        : await signedPhotoUrl(svc, inputs.visual, input.image.ttlSeconds),
    locations,
  });
  try {
    assertValidCampaign(spec);
  } catch (error) {
    throw toAppError(error);
  }
  return spec;
}
