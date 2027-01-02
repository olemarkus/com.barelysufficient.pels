import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const repoRoot = path.resolve(__dirname, '../..');
const scriptPath = path.join(repoRoot, 'scripts/pre-push-checks.mjs');
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const tempDirs: string[] = [];

const createFakeGitDir = (): { dir: string; logPath: string } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pels-pre-push-'));
  tempDirs.push(dir);
  const logPath = path.join(dir, 'git.log');
  const gitPath = path.join(dir, 'git');
  fs.writeFileSync(gitPath, `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FAKE_GIT_LOG"
cmd="$1"
shift || true
case "$cmd" in
  symbolic-ref)
    printf '%s\\n' "\${FAKE_BASE_REF:-origin/main}"
    ;;
  merge-base)
    if [ "\${FAKE_MERGE_BASE_MODE:-value}" = "fail" ]; then
      exit 1
    fi
    printf '%s' "\${FAKE_MERGE_BASE_VALUE:-}"
    if [ -n "\${FAKE_MERGE_BASE_VALUE:-}" ]; then
      printf '\\n'
    fi
    ;;
  rev-list)
    printf '%s' "\${FAKE_ROOT_OUTPUT:-}"
    if [ -n "\${FAKE_ROOT_OUTPUT:-}" ]; then
      printf '\\n'
    fi
    ;;
  diff)
    range="\${!#}"
    if [ "\${FAKE_DIFF_MODE:-match}" = "error" ]; then
      printf 'unexpected diff invocation: %s\\n' "$range" >&2
      exit 99
    fi
    if [ "$range" = "\${FAKE_DIFF_RANGE:-}" ]; then
      output="\${FAKE_DIFF_OUTPUT:-}"
      if [[ "$*" == *"--diff-filter=D"* ]]; then
        output="\${FAKE_DELETED_OUTPUT:-}"
      fi
      printf '%s' "$output"
      if [ -n "$output" ]; then
        printf '\\n'
      fi
      exit 0
    fi
    printf 'unexpected diff range: %s\\n' "$range" >&2
    exit 99
    ;;
  *)
    printf 'unexpected git command: %s %s\\n' "$cmd" "$*" >&2
    exit 98
    ;;
esac
`, { mode: 0o755 });
  return { dir, logPath };
};

const runPrePush = (
  envOverrides: NodeJS.ProcessEnv,
  input = 'refs/heads/fix local-sha refs/heads/fix 0000000000000000000000000000000000000000\n',
) => {
  const result = spawnSync(
    process.execPath,
    [scriptPath],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        PELS_PRE_PUSH_DRY_RUN: '1',
        ...envOverrides,
      },
      input,
    },
  );

  return result;
};

describe('pre-push checks script', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to diffing from the empty tree when a new branch has no merge-base', () => {
    const { dir, logPath } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: logPath,
      FAKE_MERGE_BASE_MODE: 'fail',
      FAKE_ROOT_OUTPUT: 'root-sha',
      FAKE_DIFF_RANGE: `${EMPTY_TREE_SHA}..local-sha`,
      FAKE_DIFF_OUTPUT: 'package.json',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: inspecting 1 changed file(s)');
    expect(result.stdout).toContain('pre-push: running npm run ci:checks');
    expect(result.stdout).not.toContain('pre-push: running npm run ci:full');
    expect(result.stdout).not.toContain('playwright');
    expect(fs.readFileSync(logPath, 'utf8')).toContain(
      `diff --no-renames --name-only --diff-filter=ACDMR ${EMPTY_TREE_SHA}..local-sha`,
    );
  });

  it('skips diffing when the root lookup returns no commit', () => {
    const { dir, logPath } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: logPath,
      FAKE_MERGE_BASE_MODE: 'fail',
      FAKE_ROOT_OUTPUT: '',
      FAKE_DIFF_MODE: 'error',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: no changed files detected in pushed refs, skipping extra local checks');
    expect(fs.readFileSync(logPath, 'utf8')).not.toContain('diff ');
  });

  it('runs ci:checks plus runtime and settings UI unit tests for shared contract changes', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_MERGE_BASE_VALUE: 'base-sha',
      FAKE_DIFF_RANGE: 'base-sha..local-sha',
      FAKE_DIFF_OUTPUT: 'packages/contracts/src/deferredObjectiveSettings.ts',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: running npm run ci:checks');
    expect(result.stdout).toContain('pre-push: running npx vitest related --config vitest.config.changed.mts');
    expect(result.stdout).toContain('pre-push: running node scripts/run-timezone-tests.mjs --related');
    expect(result.stdout).toContain('pre-push: running npm --workspace @pels/settings-ui exec -- vitest related --config vitest.config.ts');
    expect(result.stdout).toContain('--passWithNoTests packages/contracts/src/deferredObjectiveSettings.ts [test lock]');
    expect(result.stdout).toContain('npm run ci:checks -- --lint-files packages/contracts/src/deferredObjectiveSettings.ts\n');
    expect(result.stdout).not.toContain('playwright');
    expect(result.stdout).not.toContain('ci:test:runtime');
    expect(result.stdout).not.toContain('ci:full');
  });

  it('runs ci:checks, fast runtime tests, and validate for driver source changes', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_MERGE_BASE_VALUE: 'base-sha',
      FAKE_DIFF_RANGE: 'base-sha..local-sha',
      FAKE_DIFF_OUTPUT: 'drivers/pels_insights/device.ts',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: running npm run ci:checks');
    expect(result.stdout).toContain('pre-push: running npx vitest related --config vitest.config.changed.mts');
    expect(result.stdout).toContain('pre-push: running node scripts/run-timezone-tests.mjs --related');
    expect(result.stdout).toContain('pre-push: running npm run validate');
    expect(result.stdout).not.toContain('playwright');
  });

  it('runs validate for driver manifest changes', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_MERGE_BASE_VALUE: 'base-sha',
      FAKE_DIFF_RANGE: 'base-sha..local-sha',
      FAKE_DIFF_OUTPUT: 'drivers/pels_insights/driver.compose.json',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: running npm run validate');
  });

  it('runs validate for packaging-check script changes', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_MERGE_BASE_VALUE: 'base-sha',
      FAKE_DIFF_RANGE: 'base-sha..local-sha',
      FAKE_DIFF_OUTPUT: 'scripts/check-homey-packaging.mjs',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: running npm run validate');
  });

  it('runs validate when the Homey manifest changes', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_MERGE_BASE_VALUE: 'base-sha',
      FAKE_DIFF_RANGE: 'base-sha..local-sha',
      FAKE_DIFF_OUTPUT: 'app.json',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: running npm run ci:checks');
    expect(result.stdout).toContain('pre-push: running npm run validate');
    expect(result.stdout).not.toContain('vitest.config.changed.mts');
  });

  it('runs validate for .homeycompose changes', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_MERGE_BASE_VALUE: 'base-sha',
      FAKE_DIFF_RANGE: 'base-sha..local-sha',
      FAKE_DIFF_OUTPUT: '.homeycompose/app.json',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: running npm run validate');
  });

  it('runs ci:checks and fast runtime tests for root Vitest configuration changes', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_MERGE_BASE_VALUE: 'base-sha',
      FAKE_DIFF_RANGE: 'base-sha..local-sha',
      FAKE_DIFF_OUTPUT: 'vitest.config.unit.mts',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: running npm run ci:checks');
    expect(result.stdout).toContain('pre-push: running npx vitest run --config vitest.config.changed.mts');
  });

  it('runs ci:checks and fast runtime tests for runtime test file changes', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_MERGE_BASE_VALUE: 'base-sha',
      FAKE_DIFF_RANGE: 'base-sha..local-sha',
      FAKE_DIFF_OUTPUT: 'test/integration/planExecutor.test.ts',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: running npm run ci:checks');
    expect(result.stdout).toContain('pre-push: running npx vitest related --config vitest.config.changed.mts');
  });

  it('runs full affected lanes when a pushed source file was deleted', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_DIFF_RANGE: 'remote-sha..local-sha',
      FAKE_DIFF_OUTPUT: 'lib/plan/removed.ts',
      FAKE_DELETED_OUTPUT: 'lib/plan/removed.ts',
    }, 'refs/heads/fix local-sha refs/heads/fix remote-sha\n');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: running npx vitest run --config vitest.config.changed.mts');
    expect(result.stdout).toContain('pre-push: running node scripts/run-timezone-tests.mjs');
    expect(result.stdout).not.toContain('run-timezone-tests.mjs --related');
  });

  it('runs full affected lanes for a deletion on the first branch push', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_MERGE_BASE_VALUE: 'base-sha',
      FAKE_DIFF_RANGE: 'base-sha..local-sha',
      FAKE_DIFF_OUTPUT: 'lib/plan/removed.ts',
      FAKE_DELETED_OUTPUT: 'lib/plan/removed.ts',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: running npx vitest run --config vitest.config.changed.mts');
    expect(result.stdout).toContain('pre-push: running node scripts/run-timezone-tests.mjs');
    expect(result.stdout).not.toContain('run-timezone-tests.mjs --related');
  });

  it('runs only the related tests when a spec was deleted beside other changes', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_MERGE_BASE_VALUE: 'base-sha',
      FAKE_DIFF_RANGE: 'base-sha..local-sha',
      FAKE_DIFF_OUTPUT: 'lib/plan/changed.ts\ntest/unit/removed.test.ts\npackages/settings-ui/test/removed.test.ts',
      FAKE_DELETED_OUTPUT: 'test/unit/removed.test.ts\npackages/settings-ui/test/removed.test.ts',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('--passWithNoTests lib/plan/changed.ts [test lock]');
    expect(result.stdout).toContain('pre-push: running node scripts/run-timezone-tests.mjs --related lib/plan/changed.ts');
    expect(result.stdout).not.toContain('vitest run');
    expect(result.stdout).not.toContain('removed.test.ts');
  });

  it('runs only ci:checks when the push does nothing but delete specs', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_MERGE_BASE_VALUE: 'base-sha',
      FAKE_DIFF_RANGE: 'base-sha..local-sha',
      FAKE_DIFF_OUTPUT: 'test/unit/removed.test.ts',
      FAKE_DELETED_OUTPUT: 'test/unit/removed.test.ts',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: running npm run ci:checks');
    expect(result.stdout).not.toContain('vitest');
    expect(result.stdout).not.toContain('run-timezone-tests');
  });

  it('runs the full UI suite for filesystem-read public assets', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_MERGE_BASE_VALUE: 'base-sha',
      FAKE_DIFF_RANGE: 'base-sha..local-sha',
      FAKE_DIFF_OUTPUT: 'packages/settings-ui/public/style.css',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      'pre-push: running npm --workspace @pels/settings-ui exec -- vitest run --config vitest.config.ts',
    );
    expect(result.stdout).not.toContain('vitest related --config vitest.config.ts');
  });

  it('runs only ci:checks for unrelated changes like docs', () => {
    const { dir } = createFakeGitDir();
    const result = runPrePush({
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_GIT_LOG: path.join(dir, 'git.log'),
      FAKE_MERGE_BASE_VALUE: 'base-sha',
      FAKE_DIFF_RANGE: 'base-sha..local-sha',
      FAKE_DIFF_OUTPUT: 'docs/architecture.md',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pre-push: running npm run ci:checks');
    expect(result.stdout).not.toContain('vitest.config.changed.mts');
    expect(result.stdout).not.toContain('pre-push: running npm run validate');
    expect(result.stdout).not.toContain('vitest.config.ts');
  });
});
