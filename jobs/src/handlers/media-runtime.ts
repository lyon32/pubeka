import { createMediaRuntime, type MediaRuntime } from '@pubeka/core';
import { createServiceClient } from '@pubeka/db';
import { createRequestId, parseMediaJobEnv } from '@pubeka/shared';
import type { ServiceCtx } from '@pubeka/core';

// Contexte commun des tâches `media.*` : sous-ensemble minimal de variables (shared/job-env.ts), client service, fournisseurs.
// Sans clé d'un fournisseur, son modèle est « indisponible » (jamais un plantage) ; seule une variable invalide est une erreur.
export function mediaTaskContext(now: () => Date): { ctx: ServiceCtx; runtime: MediaRuntime } {
  const env = parseMediaJobEnv();
  const svc = createServiceClient({
    url: env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL,
    secretKey: env.SUPABASE_SECRET_KEY,
  });
  return {
    ctx: { requestId: createRequestId(), svc, now },
    runtime: createMediaRuntime(env, svc, now),
  };
}
