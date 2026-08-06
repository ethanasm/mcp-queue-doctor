import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/integration/**'],
    environment: 'node',
    // Unit tests only: nothing here touches a database, so the suite stays
    // runnable in CI with no services and no containers.
    testTimeout: 10_000,
  },
});
