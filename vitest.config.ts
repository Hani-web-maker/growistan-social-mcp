import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          environment: 'node',
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        // process entry points (wiring only; exercised by the Docker smoke test)
        'src/main.ts',
        'src/worker-main.ts',
        'src/bootstrap.ts',
        'src/admin-cli.ts',
        'src/db/migrate-cli.ts',
      ],
      reporter: ['text-summary', 'json-summary', 'lcov'],
      thresholds: {
        lines: 85,
        'src/policy/**': { lines: 100, branches: 100, functions: 100, statements: 100 },
      },
    },
  },
});
