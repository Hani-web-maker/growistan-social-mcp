import { defineConfig } from 'vitest/config';

const FULL = { lines: 100, branches: 100, functions: 100, statements: 100 };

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
      // #24: 90% overall; 100% on policy, auth, RLS scoping and the publish state machine.
      thresholds: {
        lines: 90,
        statements: 90,
        'src/policy/**': FULL,
        'src/auth/**': FULL,
        'src/http/auth-routes.ts': FULL,
        'src/db/scope.ts': FULL,
        'src/domain.ts': FULL,
        'src/worker/publisher.ts': FULL,
      },
    },
  },
});
