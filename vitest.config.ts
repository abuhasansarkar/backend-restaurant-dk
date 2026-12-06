import { defineConfig } from 'vitest/config';

// Run through `npm test` (scripts/vitest.mjs) on Windows: it fixes the drive-letter casing issue.
export default defineConfig({
  test: {
    env: { NODE_ENV: 'test' },
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          env: { NODE_ENV: 'test' },
        },
      },
      {
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          env: { NODE_ENV: 'test' },
          // Real PostGIS + Redis via Testcontainers (Docker required). First run pulls images.
          testTimeout: 30_000,
          hookTimeout: 240_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
