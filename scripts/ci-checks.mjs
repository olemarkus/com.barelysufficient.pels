import { eslintCacheArgs, tscCacheArgs, tscCheck } from './lib/local-check-cache.mjs';
import { runParallel, runSequential } from './lib/run-parallel.mjs';

// Keep memory-heavy checks such as test typechecking and ESLint from overlapping locally.
const runChecks = process.env.CI ? runParallel : runSequential;

// Keep local ESLint's heap below the validation slice's reclaim threshold.
const nodeOptions = process.env.NODE_OPTIONS ?? '';
const hasHeapLimit = /(?:^|[\s"])--max[-_]old[-_]space[-_]size(?:[-_]percentage)?(?=[=\s"]|$)/u.test(nodeOptions);
const lintEnv = process.env.CI || hasHeapLimit ? undefined : {
  ...process.env,
  NODE_OPTIONS: `${nodeOptions} --max-old-space-size=2048`.trim(),
};

// The runtime project is checked by `tsc:unused` below: same files and options
// plus noUnused*, so a separate `tsc:runtime` pass would only repeat it.
await runChecks([
  tscCheck('tsc:settings-ui', ['-p', 'packages/settings-ui/tsconfig.json']),
  tscCheck('tsc:settings-ui-tests', ['-p', 'packages/settings-ui/tsconfig.tests.json']),
  tscCheck('tsc:widgets', ['-p', 'tsconfig.widgets.json']),
  tscCheck('tsc:shared-domain', ['-p', 'packages/shared-domain/tsconfig.json']),
  tscCheck('tsc:tests', ['-p', 'tsconfig.tests.json']),
  { label: 'tsc:unused', command: 'npm', args: ['run', 'typecheck:unused', '--', ...tscCacheArgs('tsc:unused')] },
  { label: 'lint', command: 'npm', args: ['run', 'lint', '--', ...eslintCacheArgs()], env: lintEnv },
  { label: 'lint:css', command: 'npm', args: ['run', 'lint:css'] },
  { label: 'lint:html', command: 'npm', args: ['run', 'lint:html'] },
  { label: 'css:no-page-styles', command: 'npm', args: ['run', 'css:no-page-styles'] },
  { label: 'arch', command: 'npm', args: ['run', 'arch:check'] },
  { label: 'arch:grep', command: 'npm', args: ['run', 'arch:grep'] },
  { label: 'device:adapters', command: 'npm', args: ['run', 'device:adapters'] },
  { label: 'ev:vocab', command: 'npm', args: ['run', 'ev:vocab'] },
  { label: 'control-model:vocab', command: 'npm', args: ['run', 'control-model:vocab'] },
  { label: 'device-kind:vocab', command: 'npm', args: ['run', 'device-kind:vocab'] },
  { label: 'binary:vocab', command: 'npm', args: ['run', 'binary:vocab'] },
  { label: 'binary:seam', command: 'npm', args: ['run', 'binary:seam'] },
  { label: 'setup:stateless', command: 'npm', args: ['run', 'setup:stateless'] },
  { label: 'setup:boundaries', command: 'npm', args: ['run', 'setup:boundaries'] },
  { label: 'params:no-bundles', command: 'npm', args: ['run', 'params:no-bundles'] },
  { label: 'api:manifest-parity', command: 'npm', args: ['run', 'api:manifest-parity'] },
  { label: 'context:slots', command: 'npm', args: ['run', 'context:slots'] },
  { label: 'logging:no-legacy', command: 'npm', args: ['run', 'logging:no-legacy'] },
  { label: 'executor:plan-edge', command: 'npm', args: ['run', 'executor:plan-edge'] },
  { label: 'deadcode', command: 'npm', args: ['run', 'deadcode:check'] },
]);
