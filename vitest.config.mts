import { defineConfig } from 'vitest/config';
import {
  coverageAlias, ownProcessIntegrationSpecs, sharedAlias, sharedIntegrationTest, sharedTest,
} from './vitest.shared.mts';

const alias = [...sharedAlias, ...coverageAlias];

// Coverage lane: runs every runtime tier (unit + integration + e2e) in one
// instrumented pass and enforces the 80% threshold. The fast per-tier lanes
// (vitest.config.{unit,integration,e2e}.mts) carry no coverage; this is the
// single place the gate lives. jsdom widget specs self-declare via a per-file
// pragma, so they run here too and count toward coverage.
export default defineConfig({
  test: {
    // Reporter options are read from the root config, not from projects.
    maxWorkers: sharedTest.maxWorkers,
    silent: sharedTest.silent,
    projects: [
      {
        resolve: { alias },
        test: { ...sharedIntegrationTest, testTimeout: 30_000 },
      },
      {
        resolve: { alias },
        test: {
          ...sharedTest,
          name: 'own-process',
          // The approved-behaviour suite has its own CI job.
          include: ['test/{unit,e2e,tz}/**/*.test.ts', ...ownProcessIntegrationSpecs],
          testTimeout: 30_000,
        },
      },
    ],
    coverage: {
      enabled: true,
      provider: 'v8',
      include: [
        'app.ts',
        'api.ts',
        'lib/**/*.ts',
        'setup/**/*.ts',
        'flowCards/**/*.ts',
        'drivers/**/*.ts',
      ],
      thresholds: {
        branches: 80,
        functions: 80,
        lines: 80,
        statements: 80,
      },
    },
  },
});
