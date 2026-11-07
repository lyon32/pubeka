import type * as Sentry from '@sentry/nextjs';

type DataCollection = NonNullable<NonNullable<Parameters<typeof Sentry.init>[0]>['dataCollection']>;

// Réglages Sentry communs au navigateur, au serveur Node.js et à l'Edge.
// Le DSN vient de l'environnement ; sans DSN, Sentry reste inactif (aucun envoi).
// Aucune donnée personnelle n'est envoyée : tout ce qui identifie ou détaille une requête est coupé.
// (Le SDK 11 remplace `sendDefaultPii` par `dataCollection`.)
const dataCollection: DataCollection = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
};

const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

export const sentryOptions = {
  dsn,
  enabled: Boolean(dsn),
  environment: process.env.NEXT_PUBLIC_APP_ENV,
  tracesSampleRate: 0.1,
  dataCollection,
};
