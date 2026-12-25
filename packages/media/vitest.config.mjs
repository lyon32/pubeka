import { defineConfig } from 'vitest/config';

// Seuils de TESTING §4.1 : 95 % des lignes et 90 % des branches sur pricing.ts et router.ts.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/pricing.ts', 'src/router.ts', 'src/layers/*.ts'],
      reporter: ['text', 'json-summary'],
      thresholds: {
        'src/pricing.ts': { lines: 95, branches: 90 },
        'src/router.ts': { lines: 95, branches: 90 },
        'src/layers/**': { lines: 90, branches: 80 },
      },
    },
  },
});
