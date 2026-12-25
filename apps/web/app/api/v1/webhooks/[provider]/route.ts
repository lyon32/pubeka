// POST /api/v1/webhooks/{provider} : fin de génération chez fal ou Higgsfield (API_SPEC §12, TR-SEC-04, EC-CRED-05, EC-CRED-06).
// 1. signature sur le corps BRUT, avant toute lecture du JSON (fal : ED25519 ; Higgsfield : Standard Webhooks) ;
// 2. la tentative est retrouvée par le `request_id` du corps signé ; l'adresse (`attempt`) ne sert que pour un envoi sans `request_id` ;
// 3. le résultat est ENREGISTRÉ, puis la copie des fichiers est mise en file : la réponse ne dépend jamais d'un téléchargement ;
// 4. une fois le résultat enregistré, jamais de 5xx : un échec de mise en file est rattrapé par `media.sweep`.
// Tentative inconnue : 404 chez fal (fal réessaie environ une heure), 503 chez Higgsfield (un 4xx y est définitif, un 5xx est relancé
// pendant 2 h). byteplus et resend : 404 jusqu'à leur session. La route statique `webhooks/meta` reste prioritaire (Next.js).
import { AppError } from '@pubeka/contracts';
import { enqueueCollect, onProviderResult, resolveWebhookAttempt } from '@pubeka/core';
import { createLogger, isUuid } from '@pubeka/shared';
import { z } from 'zod';
import { api } from '../../../../../server/http/routes';
import { mediaJobs, mediaRuntime } from '../../generations/services';

const logger = createLogger({ base: { module: 'webhook-media' } });

export const POST = api(
  {
    auth: 'webhook',
    provider: 'dynamic',
    rateLimit: 'none',
    query: z.record(z.string(), z.string()),
  },
  async (ctx, { params, query, rawBody, headers }) => {
    const provider = params.provider;
    if (provider !== 'fal' && provider !== 'higgsfield') throw new AppError('not_found');
    const runtime = mediaRuntime();

    // 1. Signature d'abord : rien n'est lu avant.
    const verified = await runtime.verifyWebhook(provider, headers, rawBody);
    if (!verified.ok) throw new AppError('webhook_signature_invalid');

    // 2. Forme : un corps signé mais illisible est journalisé et ignoré (200), comme Meta.
    const webhook = runtime.parseWebhook(provider, rawBody);
    if (webhook === null) {
      logger.warn('Webhook média : corps signé mais illisible, ignoré', {
        requestId: ctx.requestId,
        provider,
      });
      return { status: 200, body: { status: 'ignored' } };
    }

    // 3. La tentative : `request_id` du corps signé d'abord, adresse seulement pour un envoi sans identifiant connu.
    const attemptParam = query.attempt;
    const ref = await resolveWebhookAttempt(
      runtime.deps,
      provider,
      webhook,
      attemptParam !== undefined && isUuid(attemptParam) ? attemptParam : null,
    );
    if (ref === null) {
      throw provider === 'fal'
        ? new AppError('not_found')
        : new AppError('provider_unavailable', { meta: { reason: 'attempt_unknown' } });
    }

    // 4. Enregistrement seulement, puis copie en arrière-plan.
    const outcome = await onProviderResult(runtime.deps, ref, webhook);
    if (outcome.collect) {
      const queued = await enqueueCollect(mediaJobs(), ref, (error) => {
        logger.warn('Webhook média : copie non mise en file, la reprise s’en charge', {
          requestId: ctx.requestId,
          err: error,
        });
      });
      if (!queued) return { status: 200, body: { status: 'stored' } };
    }
    return { status: 200, body: { status: outcome.stored === 'noop' ? 'duplicate' : 'processed' } };
  },
);
