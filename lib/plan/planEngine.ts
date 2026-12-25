import type { ChargingPhaseRead } from '../../packages/contracts/src/chargingPhases';
import type { ChargingPhaseEnvelope } from '../../packages/planner-types/src/chargingPhases';
import type { PhasePower } from './phase/phasePower';
import type { ApplianceAdmissionRequest, ApplianceStart } from '../ports/appliance';
/**
 * Narrow behavior exposed by the setup-composed planning runtime. Construction
 * and shared mutable state binding belong in `setup/`; planner consumers cannot
 * construct or subclass this contract. The executor-facing methods take the
 * `ExecutionPlan` the planner projected (`buildExecutionPlan`), which the
 * composition passes through unchanged.
 */
import type { PlanActuationResult } from '../planContract/planActuationResult';
import type { SteppedSettleDevice } from '../observer/steppedSettleSnapshot';
import type { PendingBinaryCommandStore } from '../observer/pendingBinaryCommands';
import type { PendingBinaryLiveDevice } from '../ports/controlCommandConfirmation';
import type {
  HeadroomCardDeviceLike,
  HeadroomCardQuery,
  HeadroomForDeviceDecision,
} from './planHeadroomDevice';
import type { PlanEngineState } from './planState';
import type {
  DevicePlan,
  PendingTargetObservationSource,
  PlanInputDevice,
} from './planTypes';
import type { DeviceExecutionState } from '../planContract/deviceExecutionState';
import type { ExecutionPlan } from '../planContract/executionPlan';

export type PlanEngine = {
  readChargingPhaseControl: (deviceId: string) => ChargingPhaseRead;
  readChargingPhaseEnvelopes: () => ReadonlyMap<string, readonly ChargingPhaseEnvelope[]>;
  readChargingPhaseExecutionGate: () => import('../ports/chargingPhases').ChargingPhaseExecutionGate;
  getDeviceExecutionStates: (plan: ExecutionPlan) => ReadonlyMap<string, DeviceExecutionState>;
  readonly state: PlanEngineState;
  readonly pendingBinaryCommandStore: PendingBinaryCommandStore;
  buildDevicePlanSnapshot: (devices: PlanInputDevice[]) => Promise<DevicePlan>;
  computePhysicalPowerLimit: () => number | null;
  computeCapacityPace: () => number | null;
  computeShortfallThreshold: () => number | null;
  computePhaseDeficitKw: (netKw: number) => number;
  computePhasePower: (netKw: number) => PhasePower;
  handleShortfall: (deficitKw: number) => Promise<void>;
  handleShortfallCleared: () => Promise<void>;
  applyPlanActions: (plan: ExecutionPlan) => Promise<PlanActuationResult>;
  hasDischargeHoldReleaseWork?: () => boolean;
  isInverterReleaseRecoveryReady: () => boolean;
  getPendingInverterReleaseCount: (plan: ExecutionPlan) => number;
  hasPendingSharedChargingPause: (plan: ExecutionPlan) => boolean;
  shouldApplyStablePlanActions: (plan: ExecutionPlan) => boolean;
  /**
   * Does the executor still have work to do against this plan?
   *
   * Takes no device list: the executor reads the observation from the observer
   * and the in-flight command state from its own stores. What it DOES take is
   * the observation revision the plan was built from, because the answer is only
   * meaningful as of that instant — see `getObservationRevision`.
   */
  hasExecutionWorkOutstanding: (
    plan: ExecutionPlan,
    observationRevisionAtBuild: number,
  ) => boolean;
  /**
   * The observer's accepted-write counter, read before the plan's inputs are
   * captured so the caller can tell whether the observed world moved underneath
   * a build that yielded.
   */
  getObservationRevision: () => number;
  syncPendingTargetCommands: (
    devices: PlanInputDevice[],
    source: PendingTargetObservationSource,
  ) => boolean;
  prunePendingTargetCommands: (plan: DevicePlan) => boolean;
  /**
   * After each build: the executor forgets a command this plan no longer asks
   * for, so a later send of it is a new command rather than a correction
   * (`lib/executor/controlContest.ts`).
   */
  retainContestedCommands: (plan: ExecutionPlan, observationRevisionAtBuild: number) => void;
  observeRelayShed: (deviceId: string) => void;
  getRelayShedNoAck: (deviceId: string) => PlanInputDevice['relayShedNoAck'];
  syncPendingBinaryCommands: (
    devices: PendingBinaryLiveDevice[],
    source: PendingTargetObservationSource,
  ) => boolean;
  /** The stepped axis's twin of the above; see `lib/executor/syncSteppedCommands.ts`. */
  syncSteppedCommands: (getDevices: () => readonly SteppedSettleDevice[]) => boolean;
  /**
   * Judge the home-battery setpoints in flight against this reading
   * (`lib/executor/batteryExecutor.ts`), before the build reads their verdicts.
   */
  syncStorageCommands: () => void;
  readStorageClaimHeld: (deviceId: string) => boolean | null;
  decoratePlanWithPendingTargetCommands: (plan: DevicePlan) => DevicePlan;
  hasPendingTargetCommands: () => boolean;
  hasPendingTargetCommandSentBetween: (minAgeMs: number, maxAgeMs: number) => boolean;
  hasPendingBinaryCommands: () => boolean;
  hasLastResortOffOwnership?: () => boolean;
  hasAttributablePendingBinaryCommand: (deviceId: string, binarySwitchGeneration?: number) => boolean;
  clearRecentBinaryOffCommand: (deviceId: string, observedOnAtMs?: number) => void;
  evaluateHeadroomForDevice: (query: HeadroomCardQuery) => HeadroomForDeviceDecision;
  /** The snapshot refresh's sync: every device in the refreshed snapshot, and cleanup of the ones that left. */
  syncHeadroomCardState: (devices: HeadroomCardDeviceLike[]) => void;
  syncHeadroomUsageObservation: (deviceId: string, usageKw: number) => void;
  /** The appliance owner's start and resume requests after its tick (`ApplianceAdmissionInbox`). */
  submitApplianceRequests: (requests: readonly ApplianceAdmissionRequest[], nowMs: number) => void;
  /** An appliance start or resume that left PELS: its maximum is reserved like a last-resort start's. */
  recordApplianceStart: (start: ApplianceStart) => void;
  beginStartupRestoreStabilization: (nowMs: number) => void;
  clearStartupRestoreStabilization: (nowTs: number) => boolean;
};
