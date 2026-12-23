import * as Sentry from '@sentry/nextjs';
import { sentryOptions } from './lib/sentry-options';

Sentry.init(sentryOptions);

// Suivi des navigations côté navigateur.
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
