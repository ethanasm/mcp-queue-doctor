import { defineConfig } from 'vitest/config';

/**
 * Integration suite: boots real pg-boss against a real Postgres.
 *
 * Separated from the unit config so `npm test` stays database-free and fast.
 * Skips itself entirely when QUEUE_DOCTOR_TEST_DATABASE_URL is unset, so a
 * contributor without Postgres is never blocked.
 */
export default defineConfig({
  test: {
    include: ['test/integration/**/*.integration.test.ts'],
    environment: 'node',
    // Schema migrations across three pg-boss versions dominate the runtime.
    testTimeout: 120_000,
    hookTimeout: 300_000,
    // The versions share one database; running files in parallel would race
    // on schema creation.
    fileParallelism: false,
  },
});
