import { defineConfig } from 'vitest/config';
import {
  ownProcessIntegrationSpecs, sharedAlias, sharedIntegrationTest, sharedTest,
} from './vitest.shared.mts';

// Integration lane: one layer end-to-end, only the layer's outward seams
// (Homey SDK, price source, clock, persistence) mocked via shared helpers.
export default defineConfig({
  test: {
    // Reporter options are read from the root config, not from projects.
    maxWorkers: sharedTest.maxWorkers,
    silent: sharedTest.silent,
    coverage: { enabled: false },
    projects: [
      {
        resolve: { alias: sharedAlias },
        test: { ...sharedIntegrationTest, testTimeout: 10_000 },
      },
      {
        resolve: { alias: sharedAlias },
        test: {
          ...sharedTest,
          name: 'integration-own-process',
          include: ownProcessIntegrationSpecs,
          testTimeout: 10_000,
        },
      },
    ],
  },
});
