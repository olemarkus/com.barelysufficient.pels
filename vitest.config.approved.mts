import { defineConfig } from 'vitest/config';
import { sharedAlias, sharedTest } from './vitest.shared.mts';

// Approved-behaviour lane: runtime e2e specs for settled behaviour, which only
// the owner may change (notes/testing-taxonomy.md § "Approved behaviour"). CI
// runs it on every PR in its own job. No local hook or coverage lane includes
// it, so its specs may be heavy; a local run takes one worker.
export default defineConfig({
  resolve: { alias: sharedAlias },
  test: {
    ...sharedTest,
    include: ['test/approved/**/*.test.ts'],
    maxWorkers: process.env.CI ? sharedTest.maxWorkers : 1,
    testTimeout: 120_000,
    allowOnly: false,
    passWithNoTests: false,
    coverage: { enabled: false },
  },
});
