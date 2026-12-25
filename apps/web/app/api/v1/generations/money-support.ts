// Ménage des fichiers avec les dépendances d'exécution réelles de l'application (stockage local, faux fournisseurs).
import { purgeExpiredVisuals as purge } from '@pubeka/core';
import { mediaRuntime } from './services';

export function purgeExpiredVisuals(): Promise<{ purged: number; failed: number }> {
  return purge(
    { requestId: 'int', svc: undefined as never, now: () => new Date() },
    mediaRuntime().deps,
  );
}
