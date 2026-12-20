import type { DeviceControlAdapterSnapshot, SteppedLoadProfile } from '../../packages/contracts/src/types';
import type { PlannedReleaseIntent } from './releaseIntent';
import type { StorageDecidedDevice, StorageReleaseIntent } from './storageDecision';
import type { InverterDecision } from './inverterDecision';
import type { PlannedTargetCommand } from './targetCommand';

/**
 * A selected end state. This is a decision, never a configured shed floor. A
 * `step` end state's rung is the command's `desired.stepId`.
 */
export type PlannedShedTarget =
  | { kind: 'binary_off' }
  | { kind: 'step' }
  | { kind: 'target_value' };

/** Correlates an ordinary shed with the credit it banked and authorizes a repeat on one meter decision. */
export type RelayShedDecision = {
  /** Preserve this measured hold without dispatching the paced relay. */
  relayNoAckPosture?: true;
  shedDecisionAtMs?: number;
  relayRecoveryMeterAtMs?: number;
};

export type PlannedBinaryCommand = RelayShedDecision & {
  deviceId: string;
  name: string;
  desiredOn: boolean;
  lastResortMaximumW?: number;
  binarySwitchGeneration?: number;
  source: 'controlled' | 'uncontrolled';
  /** Set when the installation's capacity decision selected this member's switch. */
  chargingInstallationId?: string;
  /** A fail-closed pause follows the primary's current preparation attempt. */
  meterSilencePausePrimaryId?: string;
};
export type PlannedReleaseCommand = PlannedReleaseIntent & {
  deviceId: string;
  name: string;
  binarySwitchGeneration?: number;
};
/**
 * How this cycle's step command moves the device. It rides only beside the
 * desired state it was resolved for: the step it commands is `desired.stepId`,
 * the planned step behind it `desired.plannedStepId`.
 */
export type PlannedStepTransition = {
  effectiveTransition: 'full_shed_to_off' | 'restore_from_off_at_low' | 'initialize_unknown_step_at_low'
    | 'step_down_while_on' | 'step_up_while_on' | 'steady';
  stepPreparationPurpose: 'prepare_for_off' | 'prepare_for_on' | 'initialize_unknown_step' | null;
  binaryTarget: boolean | null;
  transitionPhase: 'step_preparation' | 'binary_transition' | 'settled';
};
export type PlannedStepDesiredState = { stepId?: string; plannedStepId?: string };

/** The decided step operation. Pending, retry and confirmation state is execution-owned. */
export type PlannedSteppedCommand = {
  id: string;
  name: string;
  steppedLoadProfile: SteppedLoadProfile;
  controlAdapter?: DeviceControlAdapterSnapshot;
  plannedShedTarget?: PlannedShedTarget;
  desired: PlannedStepDesiredState;
  stepDirection: 'any' | 'down_only';
  transition: PlannedStepTransition | null;
};

/**
 * Take Homey's control of a device's watt target (`target_power_mode = homey`).
 * Decided whenever PELS may command the device this cycle and its owner reads
 * the target as not Homey's (`PlanInputDevice.targetPowerClaimNeeded`),
 * whatever this cycle's step decision. It carries no watt target: that is the
 * step command's. Dispatched before the device's other commands.
 */
export type PlannedTargetPowerClaim = { deviceId: string; name: string };

/**
 * The binary axis a stepped command drives: attached only when this cycle's
 * decision moves the on/off handle. Consumers reach it through
 * `isBinaryDrivenIntent` (`lib/executor/executableDesiredState.ts`).
 */
export type PlannedBinaryDrive = { desiredOn: boolean };

/** The planner's public attribution for a device limit. */
export type DeviceLimitReason =
  | 'capacity' | 'daily_budget' | 'solar_surplus' | 'grid_import' | 'main_fuse' | 'meter_unavailable';

/** Device limit and available power from the decision that issued it. */
export type DeviceLimitDecision = { reason: DeviceLimitReason; availablePowerKw?: number };

/**
 * One device's commands for this cycle. Axes are attached only when this
 * decision drives them. A device whose commands could not be projected is a
 * `failed` projection: it carries no axes, and dispatch reports its error.
 */
export type PlannedDeviceCommands = {
  id: string;
  name: string;
  commandAuthority: boolean;
  /** A live temperature hold revokes this goal's pending writes on any device axis. */
  temperatureGoalControl?: 'standing' | 'borrowed';
  /** This measured physical limit's reductions survive temporary task expiry. */
  independentCapacityReduction?: true;
  /** Public attribution for actuation that implements this limit. */
  deviceLimit?: DeviceLimitDecision;
} & (
  | { projection: 'decided' }
  | { projection: 'failed'; error: unknown }
);

/**
 * The axes a decision may attach to `PlannedDeviceCommands`, typed for the
 * producer (`buildExecutableDeviceIntent`) so each attached command is checked.
 * `PlannedDeviceCommands` itself declares none: consumers reach an axis only
 * through its guard, so an unguarded read stays a compile error.
 */
export type PlannedCommandAxes = {
  target?: PlannedTargetCommand;
  binary?: PlannedBinaryCommand;
  release?: PlannedReleaseCommand;
  steppedLoad?: PlannedSteppedCommand;
  targetPowerClaim?: PlannedTargetPowerClaim;
};
export type PlannedStepBaseline = {
  /** Historical effective state at decision time; never published as live observation. */
  on: boolean | null;
  stepId?: string;
};

/** Qualified operations whose remaining suppression depends on execution-owned command state. */
export type StableExecutionOperation = 'uncontrolled_restore' | 'binary_release' | 'step_change'
  | 'initialize_step' | 'binary_restore';
/** Identity of the unresolved descent this plan no longer needs. */
export type StepDownRetirement = { stepId: string; issuedAtMs: number };
export type PlannedDeviceExecution = {
  chargerCurrentHandoff?: import('../../packages/planner-types/src/chargerCurrentHandoff').ChargerCurrentHandoff;
  stepDownToRetire?: StepDownRetirement;
  commands: PlannedDeviceCommands;
  stableOperations: StableExecutionOperation[];
  /** Historical fallback used only where the old dispatch lacked a current step observation. */
  stepBaseline?: PlannedStepBaseline;
  /** Distinguishes capacity accounting from an owner's standing off posture. */
  nonCapacityHoldShed: boolean;
};
export type DroppedSteppedShedIntent = {
  deviceId: string;
  deviceName: string;
  selectedStepId: string | null;
  desiredStepId: string | null;
};
/** Execution gets command decisions and event attribution. Admission, UI reasons and raw inputs stay in planning. */
export type ExecutionPlan = {
  /** Half-open time fence of the temporary authority that affected the plan. */
  authorityValidUntilMs?: number;
  /** Evidence stamp that still authorizes the shared fail-closed pauses. */
  meterSilenceStamp?: number;
  activeEvTask?: true;
  chargingPhaseDecisions: import('./chargingPhaseDecision').ChargingPhaseDecision[];
  devices: PlannedDeviceExecution[];
  hasShedDevices: boolean;
  droppedSteppedSheds: DroppedSteppedShedIntent[];
  storageDevices: StorageDecidedDevice[];
  storageReleases: StorageReleaseIntent[];
  inverterDecisions: InverterDecision[];
};
export const hasTargetPowerClaim = <T extends PlannedDeviceCommands>(
  i: T,
): i is T & { targetPowerClaim: PlannedTargetPowerClaim } =>
  'targetPowerClaim' in i && i.targetPowerClaim != null;
export const hasPlannedStep = <T extends PlannedDeviceCommands>(
  i: T,
): i is T & { steppedLoad: PlannedSteppedCommand } =>
  'steppedLoad' in i && i.steppedLoad != null;
