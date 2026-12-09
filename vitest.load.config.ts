import { defineConfig } from 'vitest/config';

/** `pnpm test:load`: the full-size publishing load run (docs/perf.md). Not part of `pnpm test`. */
export default defineConfig({
  test: {
    include: ['test/load/**/*.test.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
});
