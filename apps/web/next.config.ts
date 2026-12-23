import type { NextConfig } from 'next';
import { withSentryConfig } from '@sentry/nextjs/config';
import createNextIntlPlugin from 'next-intl/plugin';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Paquets internes publiés en TypeScript source (exports vers src/index.ts).
  transpilePackages: [
    '@pubeka/db',
    '@pubeka/shared',
    '@pubeka/contracts',
    '@pubeka/i18n',
    '@pubeka/ui',
  ],
};

// Sans routage par la langue : la langue vient du profil ou du cookie (i18n/request.ts).
const withNextIntl = createNextIntlPlugin('./i18n/request.ts');

// Sentry : sans SENTRY_AUTH_TOKEN (poste local, CI sans secret), aucun envoi de source maps ;
// sans NEXT_PUBLIC_SENTRY_DSN, le SDK reste inactif. Le jeton n'est lu que dans l'environnement du build.
export default withSentryConfig(withNextIntl(nextConfig), {
  org: process.env.SENTRY_ORG ?? 'lyxo',
  project: process.env.SENTRY_PROJECT ?? 'pubeka',
  silent: !process.env.CI,
  telemetry: false,
});
