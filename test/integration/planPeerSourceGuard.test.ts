import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// The guard takes the repository root from its own location, so a copy of it checks fixtures in a
// temporary repository. Specs that scan the real lib/ run at the same time and never see them.
const GUARD = 'scripts/check-plan-objectives-edge.mjs';
const repositoryRoot = mkdtempSync(path.join(tmpdir(), 'pels-plan-source-guard-'));
const guardPath = path.join(repositoryRoot, GUARD);
mkdirSync(path.dirname(guardPath));
mkdirSync(path.join(repositoryRoot, 'lib'));
copyFileSync(path.join(process.cwd(), GUARD), guardPath);
symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(repositoryRoot, 'node_modules'));

type GuardScope = 'plan' | 'ports' | 'widgets' | 'diagnostics';

// Every fixture sits directly under lib/, outside each directory the real guard scans; a
// relative specifier from it reaches the layer directories whatever scope it exercises.
function createFixture(files: Readonly<Record<string, string>>): string {
  const fixtureDirectory = mkdtempSync(path.join(repositoryRoot, 'lib/fixture-'));
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(fixtureDirectory, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return fixtureDirectory;
}

function runGuard(fixtureDirectory: string, scope: GuardScope = 'plan'): string {
  return execFileSync(process.execPath, [guardPath, `--${scope}=${fixtureDirectory}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function guardFailure(fixtureDirectory: string, scope: GuardScope = 'plan'): string {
  try {
    runGuard(fixtureDirectory, scope);
  } catch (error) {
    if (!(error instanceof Error) || !('stderr' in error)) throw error;
    return String(error.stderr);
  }
  return '';
}

describe('planner peer source guard', () => {
  afterAll(() => {
    rmSync(repositoryRoot, { recursive: true });
  });

  it('accepts static imports outside the forbidden peers', () => {
    const fixture = createFixture({
      'allowed.ts': "import type { Logger } from '../logging/logger.js';\nvoid import('../power/capacityGuard.js');\nvoid require('../power/capacityGuard.js');\nexport type Allowed = Logger;\n",
      'similarNames.ts': "import type { Metrics } from '../utils/executorMetrics.js';\nimport { helper } from '../utils/objectivesHelper.js';\nimport externalExecutor from 'external-executor-package';\nvoid externalExecutor;\nvoid helper;\nexport type { Metrics };\n",
      'barePackages.ts': "import executor from '@scope/executor';\nimport objectives from '@scope/objectives';\nvoid executor;\nvoid objectives;\n",
      'outsideRepository.ts': "import sibling from '../../../executor/outside-repository.js';\nvoid sibling;\n",
    });
    expect(runGuard(fixture)).toContain('arch:grep OK');
  });

  it('rejects every static import shape and computed import or require', () => {
    const fixture = createFixture({
      'importDeclaration.ts': "import { PlanExecutor } from '../executor/planExecutor.js';\nvoid PlanExecutor;\n",
      'exportDeclaration.ts': "export { PlanExecutor } from '../executor/planExecutor.js';\n",
      'importEquals.ts': "import PlanExecutor = require('../executor/planExecutor.js');\nvoid PlanExecutor;\n",
      'importType.ts': "type Executor = import('../executor/planExecutor.js').PlanExecutor;\nexport type { Executor };\n",
      'importTypeDeclaration.ts': "import type { PlanExecutor } from '../executor/planExecutor.js';\nexport type { PlanExecutor };\n",
      'staticDynamicImport.ts': "void import('../objectives/types.js');\n",
      'staticRequire.ts': "void require('../objectives/types.js');\n",
      'normalizedRelative.ts': "import type { PlanExecutor } from './nested/../../executor/planExecutor.js';\nexport type { PlanExecutor };\n",
      'absoluteRepositoryPath.ts': `import type { Objective } from '${path.join(repositoryRoot, 'lib/objectives/types.js')}';\nexport type { Objective };\n`,
      'computedDynamicImport.ts': "declare const peer: string;\nvoid import(`../${peer}/types.js`);\n",
      'computedRequire.ts': "declare const peer: string;\nvoid require('../' + peer + '/types.js');\n",
      'missingRequireArgument.ts': "declare function require(): unknown;\nvoid require();\n",
    });
    const stderr = guardFailure(fixture);

    expect(stderr).toContain('importDeclaration.ts');
    expect(stderr).toContain('exportDeclaration.ts');
    expect(stderr).toContain('importEquals.ts');
    expect(stderr).toContain('importType.ts');
    expect(stderr).toContain('importTypeDeclaration.ts');
    expect(stderr).toContain('staticDynamicImport.ts');
    expect(stderr).toContain('staticRequire.ts');
    expect(stderr).toContain('normalizedRelative.ts');
    expect(stderr).toContain('absoluteRepositoryPath.ts');
    expect(stderr).toContain("computedDynamicImport.ts:2  imports '<non-static import()>'");
    expect(stderr).toContain("computedRequire.ts:2  imports '<non-static require()>'");
    expect(stderr).toContain("missingRequireArgument.ts:2  imports '<non-static require()>'");
  });

  it('rejects planner imports of diagnostics and of device modules outside the producer seams', () => {
    const fixture = createFixture({
      'deviceSeams.ts': "import { resolveShedIntent } from '../device/deviceActionProjection.js';\nimport type { Residual } from '../device/deviceResidualKw';\nimport type { Recorder } from '../ports/deviceDiagnosticsRecorder.js';\nvoid resolveShedIntent;\nexport type { Recorder, Residual };\n",
    });
    expect(runGuard(fixture)).toContain('arch:grep OK');

    const rejected = createFixture({
      'diagnosticsType.ts': "import type { DeviceDiagnosticsService } from '../diagnostics/deviceDiagnosticsService.js';\nexport type { DeviceDiagnosticsService };\n",
      'deviceType.ts': "import type { Gate } from '../device/builtInControlFlowGate.js';\nexport type { Gate };\n",
    });
    const stderr = guardFailure(rejected);
    expect(stderr).toContain('diagnosticsType.ts');
    expect(stderr).toContain('deviceType.ts');
  });

  it('lets lib/ports import only ports, planContract, utils, logging and packages', () => {
    const fixture = createFixture({
      'allowed.ts': "import type { Sibling } from './sibling.js';\nimport type { Port } from '../ports/homeyRuntime.js';\nimport type { Plan } from '../planContract/executionPlan.js';\nimport type { Timers } from '../utils/timerRegistry.js';\nimport type { Logger } from '../logging/logger.js';\nimport type { Contract } from '../../packages/contracts/src/types.js';\nexport type { Contract, Logger, Plan, Port, Sibling, Timers };\n",
      'sibling.ts': 'export type Sibling = string;\n',
    });
    expect(runGuard(fixture, 'ports')).toContain('arch:grep OK');

    const rejected = createFixture({
      'deviceType.ts': "import type { Options } from '../device/snapshotRefreshScheduler.js';\nexport type { Options };\n",
      'planType.ts': "type Plan = import('../plan/planTypes.js').DevicePlan;\nexport type { Plan };\n",
    });
    const stderr = guardFailure(rejected, 'ports');
    expect(stderr).toContain('deviceType.ts');
    expect(stderr).toContain('planType.ts');
  });

  it('lets diagnostics import only the plan output from the planner', () => {
    const fixture = createFixture({
      'report.ts': "import type { DevicePlan } from '../plan/planTypes.js';\nimport { isTemperaturePlanDevice } from '../plan/planTemperatureDevice.js';\nimport type { Recorder } from '../ports/deviceDiagnosticsRecorder.js';\nvoid isTemperaturePlanDevice;\nexport type { DevicePlan, Recorder };\n",
    });
    expect(runGuard(fixture, 'diagnostics')).toContain('arch:grep OK');

    const rejected = createFixture({
      'ruleValue.ts': "import { resolveShortfallThresholdKw } from '../plan/planBudget.js';\nvoid resolveShortfallThresholdKw;\n",
      'ruleType.ts': "import type { PlanContext } from '../plan/planContext.js';\nexport type { PlanContext };\n",
    });
    const stderr = guardFailure(rejected, 'diagnostics');
    expect(stderr).toContain('ruleValue.ts');
    expect(stderr).toContain('ruleType.ts');
  });

  it('rejects widget imports of setup modules', () => {
    const fixture = createFixture({
      'api.ts': "import { classifyPowerStatusRead } from '../power/powerStatusRead.js';\nvoid classifyPowerStatusRead;\n",
    });
    expect(runGuard(fixture, 'widgets')).toContain('arch:grep OK');

    const rejected = createFixture({
      'setupValue.ts': "import { appNotReadyError } from '../../setup/settingsUiAppRuntime.js';\nvoid appNotReadyError;\n",
      'setupType.ts': "import type { Api } from '../../setup/settingsUiApi.js';\nexport type { Api };\n",
    });
    const stderr = guardFailure(rejected, 'widgets');
    expect(stderr).toContain('setupValue.ts');
    expect(stderr).toContain('setupType.ts');
  });
});
