import type { DevicePlanDevice } from '../../lib/plan/planTypes';
import { buildExecutionPlan, buildExecutableDeviceIntent, buildExecutablePlan,
  hasExecutableShedDevices } from '../../lib/plan/planExecutionProjection';
import { buildPlannedSteppedCommand, resolveSteppedLoadCurrentFallback } from '../../lib/plan/planSteppedCommand';
import type { ExecutableSteppedLoadCommandSession } from '../../lib/executor/executablePlan';
import { buildPlanMeta } from './planTestUtils';

/** Separate the command-owner fixture from the historical planner facts. */
export function commandSessionForFixture(device: Partial<DevicePlanDevice>): ExecutableSteppedLoadCommandSession {
  return {
    command: device.lastDesiredStepId ? {
      stepId: device.lastDesiredStepId,
      status: device.stepCommandPending ? 'pending' : (device.stepCommandStatus ?? 'idle'),
      retryCount: device.stepCommandRetryCount ?? 0,
      nextRetryAtMs: device.nextStepCommandRetryAtMs,
    } : undefined,
    hasPriorStepCommand: device.lastDesiredStepId !== undefined,
    reportedStepId: device.reportedStepId,
    stepCommandPending: device.stepCommandPending === true,
    unansweredStepCommands: { kind: 'none' },
  };
}

export function buildExecutableSteppedLoadIntent(device: DevicePlanDevice) {
  return buildPlannedSteppedCommand(device);
}
export { buildExecutableDeviceIntent, buildExecutablePlan, hasExecutableShedDevices, resolveSteppedLoadCurrentFallback };

/** The same owner projection used by production, for a one-device drift assertion. */
export function executionDeviceForFixture(device: DevicePlanDevice) {
  return buildExecutionPlan({ meta: buildPlanMeta(), devices: [device], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] }).devices[0]!;
}
