// TanStack Query v5 (LLD §7.2) : un client par navigateur, un par requête côté serveur.
import { MutationCache, QueryClient, environmentManager } from '@tanstack/react-query';
import { ApiError, isPageLost } from './api';

export const STALE_MS = 30_000;

function makeQueryClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    // Une écriture refusée parce que la Page est perdue chez Meta : on relit les Pages (et le choix avant paiement) pour que l'écran
    // montre l'état réel, partout, sans que chaque écran y pense.
    mutationCache: new MutationCache({
      onError: (error) => {
        if (!isPageLost(error)) return;
        void client.invalidateQueries({ queryKey: ['meta', 'pages'] });
        void client.invalidateQueries({
          predicate: (query) => query.queryKey[0] === 'ws' && query.queryKey[2] === 'plan-choice',
        });
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: STALE_MS,
        // Une erreur du client (4xx) ne se réessaie pas : seule une panne réseau ou 5xx le mérite.
        retry: (count, error) =>
          count < 2 && !(error instanceof ApiError && error.status >= 400 && error.status < 500),
      },
    },
  });
  return client;
}

let browserClient: QueryClient | undefined;

export function getQueryClient(): QueryClient {
  if (environmentManager.isServer()) return makeQueryClient();
  browserClient ??= makeQueryClient();
  return browserClient;
}

/** Vide le cache (déconnexion : LLD §7.5). */
export function clearQueryCache(): void {
  browserClient?.clear();
}
