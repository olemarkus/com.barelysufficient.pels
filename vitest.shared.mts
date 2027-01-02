import { globSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const configDir = dirname(fileURLToPath(import.meta.url));
const at = (relativePath: string): string => resolve(configDir, relativePath);
// A CI runner has four cores. A development host has more, and keeps the rest
// free for its other work; the test lock lets one worktree run at a time.
const maxWorkers = 4;
const configuredWorkers = Number(process.env.PELS_TEST_WORKERS ?? maxWorkers);

if (!Number.isInteger(configuredWorkers) || configuredWorkers < 1 || configuredWorkers > maxWorkers) {
  throw new Error(`PELS_TEST_WORKERS must be an integer from 1 to ${maxWorkers}`);
}

// Module aliases shared by every runtime test lane: the Homey SDK mock and the
// echarts subpath shims.
export const sharedAlias = [
  { find: 'homey', replacement: at('test/mocks/homey.ts') },
  { find: 'echarts/core.js', replacement: at('test/mocks/echarts-subpath-shim.ts') },
  { find: 'echarts/core', replacement: at('test/mocks/echarts-subpath-shim.ts') },
  { find: 'echarts/charts.js', replacement: at('test/mocks/echarts-subpath-shim.ts') },
  { find: 'echarts/charts', replacement: at('test/mocks/echarts-subpath-shim.ts') },
  { find: 'echarts/components.js', replacement: at('test/mocks/echarts-subpath-shim.ts') },
  { find: 'echarts/components', replacement: at('test/mocks/echarts-subpath-shim.ts') },
  { find: 'echarts/renderers.js', replacement: at('test/mocks/echarts-subpath-shim.ts') },
  { find: 'echarts/renderers', replacement: at('test/mocks/echarts-subpath-shim.ts') },
];

// Extra aliases the coverage lane needs so v8 instruments the shared-domain
// `.ts` sources behind the published `.js` shims (kept out of the fast lanes,
// which don't instrument).
export const coverageAlias = [
  {
    find: /^\.\/planReasonSemanticsCore\.js$/,
    replacement: at('packages/shared-domain/src/planReasonSemanticsCore.ts'),
  },
  {
    find: /^\.\/planReasonComparable\.js$/,
    replacement: at('packages/shared-domain/src/planReasonComparable.ts'),
  },
  {
    find: /^\.\/planReasonFormatting\.js$/,
    replacement: at('packages/shared-domain/src/planReasonFormatting.ts'),
  },
  {
    find: /^\.\/planReasonParsing\.js$/,
    replacement: at('packages/shared-domain/src/planReasonParsing.ts'),
  },
];

// Base test options every runtime lane shares. Each lane sets `include` and may
// override `testTimeout`. Environment defaults to node; jsdom specs self-declare
// via a `// @vitest-environment jsdom` pragma. Forks preserve process isolation
// while the explicit worker cap protects a shared development host. Locally a
// worker's heap is also capped, so a runaway spec fails its own worker with a
// heap error instead of growing until the host swaps; CI runners have the room.
const workerHeapArgs = process.env.CI ? [] : ['--max-old-space-size=1536'];

export const sharedTest = {
  globals: true,
  environment: 'node' as const,
  setupFiles: ['test/setup.ts'],
  clearMocks: true,
  pool: 'forks' as const,
  maxWorkers: configuredWorkers,
  execArgv: ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', ...workerHeapArgs],
  silent: true,
};

// Integration specs share a worker and its loaded modules, because most of a
// spec file's time went into loading the same few hundred modules again.
// `test/setup.ts` puts the shared test doubles back after each file. A file gets
// a process of its own when it replaces modules, which cannot reach code that is
// already loaded, or when it says why with an `// @own-process` comment.
const INTEGRATION_SPECS = 'test/integration/**/*.test.ts';
const NEEDS_OWN_PROCESS = /^\/\/ @own-process \S|\bvi\.(?:do)?[mM]ock\(|\bvi\.resetModules\(/mu;

export const ownProcessIntegrationSpecs = globSync(INTEGRATION_SPECS, { cwd: configDir })
  .filter((file) => NEEDS_OWN_PROCESS.test(readFileSync(at(file), 'utf8')));

export const sharedIntegrationTest = {
  ...sharedTest,
  name: 'integration',
  include: [INTEGRATION_SPECS],
  exclude: ownProcessIntegrationSpecs,
  isolate: false,
};
