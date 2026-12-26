import { spawnSync } from 'node:child_process';

const nodeProcess = globalThis.process;

const TIME_ZONES = Object.freeze([
  'UTC',
  'America/Los_Angeles',
  'Asia/Tokyo',
  // Europe/Oslo gates the DST-formatting suites — `Date#getHours()`-style
  // local rendering only exercises the spring-forward / fall-back boundary
  // when the host TZ matches. Suites that need this gate themselves with
  // `process.env.TZ === 'Europe/Oslo'` skips.
  'Europe/Oslo',
]);

const TEST_FILES = Object.freeze([
  'test/integration/prices.test.ts',
  'test/integration/norgesprisPriceService.test.ts',
  'test/tz/powerTrackerDst.test.ts',
  'test/tz/powerTrackerSolarDst.test.ts',
  'test/tz/formatCheapestUpcomingHourDst.test.ts',
  'test/tz/dailyBudgetPlanningPriceDst.test.ts',
  'test/unit/processClockZoneOffsets.test.ts',
]);

const relatedIndex = nodeProcess.argv.indexOf('--related');
const relatedFiles = relatedIndex === -1 ? [] : nodeProcess.argv.slice(relatedIndex + 1);

// `--skip-zone <zone>` leaves out a zone that another lane already runs these
// files in. It goes before `--related`, which takes the rest of the arguments.
const skipIndex = nodeProcess.argv.indexOf('--skip-zone');
const skippedZone = skipIndex === -1 ? undefined : nodeProcess.argv[skipIndex + 1];
if (skippedZone !== undefined && !TIME_ZONES.includes(skippedZone)) {
  throw new Error(`--skip-zone must name one of ${TIME_ZONES.join(', ')}`);
}

for (const timeZone of TIME_ZONES.filter((zone) => zone !== skippedZone)) {
  const args = [
    './node_modules/vitest/vitest.mjs',
    relatedIndex === -1 ? 'run' : 'related',
    '--config',
    'vitest.config.tz.mts',
    '--reporter=verbose',
    ...(relatedIndex === -1
      ? TEST_FILES
      : ['--passWithNoTests', ...relatedFiles]),
  ];

  nodeProcess.stdout.write(`\nRunning timezone regression suite with TZ=${timeZone}\n`);
  const result = spawnSync(nodeProcess.execPath, args, {
    stdio: 'inherit',
    env: {
      ...nodeProcess.env,
      TZ: timeZone,
    },
  });

  if (result.status !== 0) {
    nodeProcess.exit(result.status ?? 1);
  }
}
