import type { SteppedCommandStore } from './steppedCommandStore';
import type { RelayShedRecovery } from './relayShedRecovery';
import type { PendingTargetObservationSource } from '../ports/pendingTargetCommand';
import type { ExecutionState, PendingTargetCommandState } from './executionState';
import type { PlannerExecutionFeedback } from '../ports/plannerExecutionFeedback';
import type { Actuator } from '../actuator/deviceActuator';
import type { PendingBinaryCommandStore } from '../observer/pendingBinaryCommands';
import type { MarkSteppedLoadDesiredStepIssuedParams } from '../ports/steppedCommand';
import type { ExecutorDeviceRead, ObserverDeviceRead } from './executorDeviceRead';
import type { ExecutableSteppedLoadCommandSession } from './executablePlan';
import type { CommandClaim, CommandClaimState, TargetCommandOwner } from './commandClaim';
import type { DeviceLimitChange } from '../ports/deviceLimitEvents';
import type { DeviceLimitDecision } from '../planContract/executionPlan';
import type { HomeId } from '../utils/settingsKeys';
import type { HomeModeRead } from '../ports/homeModeRead';

/** Records one actuation against the executor's clocks and diagnostics. */
export type ActuationRecorder = (deviceId: string, name: string, now: number) => void;

/**
 * Where a lane's target write retries are kept: the plan engine's store for the
 * ordinary lane, the lifecycle fallback's own for its lane (plan maintenance
 * never prunes that one).
 */
export type PendingTargetCommandStore = Pick<ExecutionState, 'pendingTargetCommands' | 'deletePendingTargetCommand'>;

/** The lifecycle fallback lane as the ordinary lane must respect it. */
export type LifecycleFallbackView = {
  /** The lifecycle lane is converging this device; an ordinary write stands down. */
  isActive: (deviceId: string) => boolean;
  /**
   * The target command the lifecycle lane has claimed from the ordinary plan
   * state. A matching ordinary dispatch stands down even after plan
   * maintenance prunes its own pending map.
   */
  getOwnedTargetPending: (deviceId: string) => PendingTargetCommandState | undefined;
};

/**
 * Everything an executor command reads or writes, built once by `PlanExecutor`.
 *
 * `owner` names the lane issuing the command. The ordinary lane carries the
 * plan; the lifecycle fallback lane spreads this context with `owner:
 * 'lifecycle'`, its own target retry store, its authority check and its
 * claim-release retries. The claims are shared by both lanes, which is what
 * serializes their writes.
 *
 * It is also the binary decision's transport (`BinaryControlTransport`): the
 * observer read, the pending store, the actuator and the authority check.
 */
export type ExecutorCommandContext = {
  relayShed?: RelayShedRecovery;
  /** The home whose plan both lanes execute; its sends are that home's commands. */
  homeId: HomeId;
  owner: TargetCommandOwner;
  execution: ExecutionState;
  feedback: PlannerExecutionFeedback;
  targetCommands: PendingTargetCommandStore;
  /** The single device write seam; also answers whether a device can be turned on. */
  actuator: Actuator;
  /** Observer-owned pending-binary-command store, recorded around every binary dispatch. */
  pendingBinaryCommandStore: PendingBinaryCommandStore;
  /** Observer-owned record, live; `undefined` before the device's first observation. */
  getObservedState: (deviceId: string) => ObserverDeviceRead | undefined;
  /** The device as the executor reads it now — descriptor joined with the observer's record. */
  readDevice: (deviceId: string) => ExecutorDeviceRead | undefined;
  getCapacityDryRun: () => boolean;
  modes: Pick<HomeModeRead, 'getOperatingMode'>;
  getSteppedLoadCommandSession: (deviceId: string) => ExecutableSteppedLoadCommandSession;
  steppedCommandStore: Pick<SteppedCommandStore, 'recordNativeStepRejection'>;
  markSteppedLoadDesiredStepIssued: (params: MarkSteppedLoadDesiredStepIssuedParams) => void;
  /** Returns a recorder for an attempt that the actuator actually sent through Flow. */
  trackFlowStepAttempt: (deviceId: string, stepId: string, issuedAtMs: number, discretionary: boolean) =>
    ((outcome: 'requested' | 'rejected') => void) | undefined;
  syncLivePlanStateAfterTargetActuation: (source: PendingTargetObservationSource) => boolean | void;
  /** Synchronous claims closing the pre-pending async dispatch race between the lanes. */
  binaryCommandClaim: CommandClaim<boolean>;
  steppedCommandClaim: CommandClaim<string>;
  targetCommandClaim: CommandClaim<number>;
  lifecycleFallback: LifecycleFallbackView;
  /** Prevents a late actuator completion from installing state after authority ended. */
  isAuthorityCurrent: () => boolean;
  onBinaryAcknowledged?: import('./binaryControlDispatch').BinaryControlTransport['onBinaryAcknowledged'];
  /** Lifecycle-only retries scheduled when an already-running ordinary write releases its claim. */
  onBinaryCommandClaimReleased?: (released: CommandClaimState<boolean>) => void;
  onSteppedCommandClaimReleased?: (released: CommandClaimState<string>) => void;
  onTargetCommandClaimReleased?: (released: CommandClaimState<number>) => void;
  /** A borrowed setpoint must still resolve to the value certified by the goal. */
  requiresExactTemperatureTarget?: true;
  /** Attribution for the ordinary lane's current device decision. */
  deviceLimit?: DeviceLimitDecision;
  recordDeviceLimitChange?: (deviceId: string, name: string, now: number, change: DeviceLimitChange) => void;
  recordShedActuation: ActuationRecorder;
  /**
   * Diagnostic-only recorder for the smart-task lifecycle-end disable path:
   * records the `pels_shed` diagnostic and closes the activation attempt
   * WITHOUT stamping the capacity cooldown markers (a lifecycle disable is not
   * capacity pressure).
   */
  recordReleaseShedActuation: ActuationRecorder;
  recordRestoreActuation: ActuationRecorder;
  recordActivationAttemptStarted: ActuationRecorder;
};

/** The ordinary lane stands down while the lifecycle fallback lane holds the device. */
export const isHeldByLifecycleLane = (ctx: ExecutorCommandContext, deviceId: string): boolean => (
  ctx.owner === 'ordinary' && ctx.lifecycleFallback.isActive(deviceId)
);
