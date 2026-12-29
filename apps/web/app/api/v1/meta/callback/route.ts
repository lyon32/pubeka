// GET /api/v1/meta/callback : retour de la fenêtre Facebook. Toujours une redirection vers
// l'application (APPFLOW §6.1) ; sans session, 401. Le `state` est vérifié par le cas d'usage.
import { completeMetaConnect } from '@pubeka/core';
import { z } from 'zod';
import { api } from '../../../../../server/http/routes';
import { metaDeps } from '../meta-services';

// Aucun paramètre ne peut provoquer un 400 : Meta renvoie parfois `error_code` et `error_message`
// sans `state` (refus avant l'écran d'accord). Une valeur absente, vide ou trop longue vaut
// « absente » ; le cas d'usage refuse alors la connexion sans rien échanger ni écrire.
const optional = (max: number) => z.string().min(1).max(max).optional().catch(undefined);

const CallbackQuery = z.object({
  state: optional(2048),
  code: optional(2048),
  error: optional(200),
  error_code: z.string().regex(/^\d{1,12}$/).optional().catch(undefined),
});

export const GET = api(
  { auth: 'user', rateLimit: 'read', query: CallbackQuery },
  async (ctx, { query }) => {
    const result = await completeMetaConnect(
      ctx,
      {
        state: query.state,
        code: query.code,
        error: query.error,
        metaRefused: query.error_code !== undefined,
      },
      metaDeps(),
    );
    return { status: 302, location: result.location };
  },
);
