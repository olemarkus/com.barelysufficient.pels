import { defineConfig, type Project } from '@playwright/test';

const PORT = process.env.PELS_E2E_PORT ?? '0';
const IS_DYNAMIC_PORT = PORT === '0';
const BASE_URL = process.env.PELS_E2E_BASE_URL
  ?? (IS_DYNAMIC_PORT ? undefined : `http://127.0.0.1:${PORT}`);
const SHOULD_BUILD = process.env.PELS_E2E_BUILD !== '0';
const CHROMIUM_EXECUTABLE_PATH = process.env.PELS_E2E_CHROMIUM_EXECUTABLE_PATH;
// GitHub's runners have four cores; one is left for the browser's own processes
// and the static server.
const MAX_WORKERS = 3;
const configuredWorkers = Number(process.env.PELS_PLAYWRIGHT_WORKERS ?? MAX_WORKERS);
const explicitlyRequestedCapture = process.argv.some((argument) => (
  /screenshots?(?:\.spec\.ts)?(?::\d+(?::\d+)?)?$/u.test(argument)
));

if (!Number.isInteger(configuredWorkers) || configuredWorkers < 1 || configuredWorkers > MAX_WORKERS) {
  throw new Error(`PELS_PLAYWRIGHT_WORKERS must be an integer from 1 to ${MAX_WORKERS}`);
}

// A local run without --project covers the primary width only (about 2 min
// instead of 6); CI runs every project. Workers re-read this config without
// the CLI arguments, so the runner's decision travels in the environment.
process.env.PELS_E2E_ALL_PROJECTS ??= (
  process.env.CI || process.argv.some((argument) => argument === '--project' || argument.startsWith('--project='))
) ? '1' : '0';
const RUN_ALL_PROJECTS = process.env.PELS_E2E_ALL_PROJECTS === '1';

const chromiumUse = {
  browserName: 'chromium' as const,
  ...(CHROMIUM_EXECUTABLE_PATH
    ? { launchOptions: { executablePath: CHROMIUM_EXECUTABLE_PATH } }
    : {}),
};

const PROJECTS: Project[] = [
  {
    name: 'chromium-mobile-width',
    use: chromiumUse,
  },
  {
    name: 'firefox-mobile-width',
    use: { browserName: 'firefox' },
  },
  {
    name: 'chromium-narrow-width',
    use: { ...chromiumUse, viewport: { width: 320, height: 900 } },
  },
];

export default defineConfig({
  testDir: './tests/e2e',
  testIgnore: explicitlyRequestedCapture ? [] : ['**/*screenshot*.spec.ts'],
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  workers: configuredWorkers,
  reporter: 'html',
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
    viewport: { width: 480, height: 900 },
  },
  projects: RUN_ALL_PROJECTS ? PROJECTS : PROJECTS.slice(0, 1),
  webServer: {
    command: SHOULD_BUILD
      ? `npm run build && node scripts/static-server.mjs --port ${PORT}`
      : `node scripts/static-server.mjs --port ${PORT}`,
    ...(BASE_URL
      ? { url: BASE_URL }
      : {
        wait: {
          stdout: /settings-ui static server listening on http:\/\/127\.0\.0\.1:(?<pels_e2e_server_port>\d+)/,
        },
        stdout: 'pipe' as const,
      }),
    reuseExistingServer: !process.env.CI,
  },
});
