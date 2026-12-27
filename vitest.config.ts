import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // PGlite (WASM Postgres) is memory hungry; run test files one at a time.
    pool: 'forks',
    fileParallelism: false,
    reporters: ['default'],
  },
});
