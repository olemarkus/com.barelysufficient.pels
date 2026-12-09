import { getTestExecutionState } from '../utils/planEngineStateFixture';
import { PlanExecutionFeedback } from '../../lib/plan/planExecutionFeedback';
import { vi } from 'vitest';
import type { PlanEngineState } from '../../lib/plan/planState';
import type { ExecutorCommandContext } from '../../lib/executor/executorCommandContext';
import type { ExecutableSteppedLoadCommandSession } from '../../lib/executor/executablePlan';
import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import { createCommandClaim } from '../../lib/executor/commandClaim';
import { fixedConfirmationWindows } from './confirmationWindows';

/**
 * The command session of a device that was already commanded a step: no unknown
 * step to seed and nothing pending.
 */
export const PRIOR_STEP_COMMAND_SESSION: ExecutableSteppedLoadCommandSession = {
  hasPriorStepCommand: true,
  stepCommandPending: false,
  unansweredStepCommands: { kind: 'none' as const },
};

/**
 * An ordinary-lane `ExecutorCommandContext` over `state`, for specs that drive
 * the executor's command functions directly. Every read answers "nothing
 * observed", the actuator issues nothing, and the recorders are spies; a spec
 * overrides exactly what its scenario needs.
 */
export const createTestExecutorCommandContext = (
  state: PlanEngineState,
  overrides: Partial<ExecutorCommandContext> = {},
): ExecutorCommandContext => ({
  homeId: 'main',
  owner: 'ordinary',
  execution: getTestExecutionState(state),
  feedback: new PlanExecutionFeedback(state, undefined),
  targetCommands: getTestExecutionState(state),
  actuator: {
    canTurnOnDevice: () => true,
    apply: async () => ({ requested: false, reason: 'command_unavailable' }),
    resolveTemperatureTarget: (_deviceId, desired) => desired,
  },
  pendingBinaryCommandStore: createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
  getObservedState: () => undefined,
  readDevice: () => undefined,
  getCapacityDryRun: () => false,
  getOperatingMode: () => 'Home',
  getSteppedLoadCommandSession: () => ({
    hasPriorStepCommand: false,
    stepCommandPending: false,
    unansweredStepCommands: { kind: 'none' as const },
  }),
  steppedCommandStore: { recordNativeStepRejection: vi.fn() },
  markSteppedLoadDesiredStepIssued: vi.fn(),
  trackFlowStepAttempt: vi.fn(),
  syncLivePlanStateAfterTargetActuation: vi.fn(),
  binaryCommandClaim: createCommandClaim<boolean>(),
  steppedCommandClaim: createCommandClaim<string>(),
  targetCommandClaim: createCommandClaim<number>(),
  lifecycleFallback: { isActive: () => false, getOwnedTargetPending: () => undefined },
  isAuthorityCurrent: () => true,
  recordShedActuation: vi.fn(),
  recordReleaseShedActuation: vi.fn(),
  recordRestoreActuation: vi.fn(),
  recordActivationAttemptStarted: vi.fn(),
  ...overrides,
});
