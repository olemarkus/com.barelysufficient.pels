import type { PhaseName } from '../../../packages/planner-types/src/phaseFootprint';
import type { PowerLimitCeiling } from '../../../packages/contracts/src/capacitySettings';
import type { PhaseRoomAxis } from '../phase/phaseRoom';
import type { RestoreHeadroomAxes } from './headroomLedger';
import type { DrawEvidenceReads } from '../../observer/observedDeviceStateProjection';
import type { Logger as PinoLogger } from '../../logging/logger';
import type { HeadroomReserve, resolveRestoreDecisionPhase } from '../admission';
import type { DevicePlanDevice, MeteredDevicePlanDevice, ShedBehavior } from '../planTypes';
import type { SwapLedger } from '../swap';
import type { DeviceDiagnosticsRecorder } from '../../ports/deviceDiagnosticsRecorder';
import type { PowerTrackerState } from '../../power/tracker';
import type { RestoreTiming } from './timing';
import type { DeviceReason } from '../../../packages/shared-domain/src/planReasonSemantics';
import type { PlanEngineState, StorageLeverState } from '../planState';
import type { ApplianceAdmissionVerdict } from '../../ports/appliance';
import type { TemperatureSetpointsByDevice } from '../../../packages/planner-types/src/temperatureSetpoints';

export type RestoreDeps = {
  powerTracker: PowerTrackerState;
  getShedBehavior: (deviceId: string) => ShedBehavior;
  /** The observer's evidence that an increase's draw has arrived (restore pacing). */
  drawEvidence: DrawEvidenceReads;
  /** This build's resolved setpoints per temperature device (`PlanContext.temperatureSetpoints`);
   * the swap lane reads whether limiting a device still releases demand from it. */
  temperatureSetpoints: TemperatureSetpointsByDevice;
  /**
   * The highest rate admission can ever offer this build
   * (`resolveAdmissionPowerCeiling`), or `null` when no enabled limit bounds it.
   * A last-resort relay whose buffered maximum is above it can never be
   * admitted, so it gets no priority turn.
   */
  admissionCeiling: PowerLimitCeiling | null;
  deviceDiagnostics?: DeviceDiagnosticsRecorder;
  structuredLog: PinoLogger;
};

export type RestoreBatchState = {
  mode: 'disabled' | 'single_jump' | 'batched';
  maxDevices: number;
  maxNeedKw: number;
  admittedCount: number;
  admittedNeedKw: number;
};

/** The draw increase and buffered power claim for one stepped restore. */
export type SteppedRestoreNeed = {
  deltaKw: number;
  neededKw: number;
  penaltyLevel: number;
  penaltyExtraKw: number;
};

export type RestoreLoopState = {
  availableHeadroom: number | null;
  restoredOneThisCycle: boolean;
};

/**
 * One restore pass, as every stage of it sees the pass.
 *
 * `applyRestorePlan` builds all of this on its first few lines and then carries
 * it from the first gate to the last. Before this type each stage redeclared
 * the subset it needed plus everything the stages below it needed — 46 inline
 * parameter objects across this directory, 356 declared properties of which
 * only 169 were ever read by the function declaring them. The rest were relay.
 *
 * Cycle-scoped, so what is NOT here matters: `onDevices` is rebuilt per lane
 * from a fresh device snapshot (a restore inside the lane changes which devices
 * are on), and the running `availableHeadroom`/`restoredOneThisCycle` pair is
 * `RestoreLoopState`. Those change during the pass; everything below does not.
 */
export type RestoreCycle = {
  readonly state: PlanEngineState;
  readonly deps: RestoreDeps;
  /** The pass's single mutable device index — stages read and write through it. */
  readonly deviceMap: Map<string, DevicePlanDevice>;
  readonly swapLedger: SwapLedger;
  readonly timing: RestoreTiming;
  readonly restoredThisCycle: Set<string>;
  /** Battery restores to managed idle, separate from ordinary load restores. */
  readonly storageHandedBack: Set<string>;
  /**
   * The holds PELS keeps on home batteries after this build's limit step
   * (`StorageRelief.levers`): the limit holds the lane may hand back.
   */
  readonly storageLevers: Readonly<Record<string, StorageLeverState>>;
  /**
   * The highest rank (lowest priority number) of a battery hand-back waiting
   * for room this pass, or `Infinity` while none waits: the restores ranked
   * below it wait behind it.
   */
  storageHandBackWaitingAt: number;
  /** Resolved exactly once per cycle — the resolver advances arming state. */
  readonly headroomReserves: readonly HeadroomReserve[];
  /** The phases' room as the pass has spent it: a swap counts a donor only for what it frees on them. */
  readonly readPhaseRoom: () => PhaseRoomAxis;
  /** The measured export room after the phase's clear band. */
  readonly readPhaseExportRoomKw: (phase: PhaseName) => number | null;
  readonly batchState: RestoreBatchState;
  /**
   * Startup or runtime, resolved once from this cycle's rebuild trigger. It was
   * forwarded through thirteen of the bags and recomputed in several more, all
   * from the same `state.currentRebuildTrigger`.
   */
  readonly phase: ReturnType<typeof resolveRestoreDecisionPhase>;
};

/**
 * The lane-scoped half: the devices currently on, which both the binary and the
 * stepped lane may swap out. Rebuilt per lane because restoring a device changes
 * which devices are on.
 */
export type RestoreLane = {
  readonly onDevices: MeteredDevicePlanDevice[];
};

/**
 * Result contract of the restore pass (`applyRestorePlan`), owned by
 * `lib/plan/restore`. Callers can rely on: `planDevices` carries every input
 * device with this cycle's restore/hold decisions applied; the per-axis
 * figures and `headroomReserves` are resolved exactly once per cycle by this
 * pass, and the downstream hold stage consumes them rather than re-resolving
 * (the reserve resolver advances arming state, so a second resolution is a
 * correctness bug, not just waste); `timing` is this cycle's effective
 * `RestoreTiming`, whole. Governing docs:
 * `notes/deferred-load-objectives/preemptive-power-reservation.md` (startup
 * reservations) and `notes/safe-pace-two-constraints.md` (the two admission
 * axes).
 */
export type RestorePlanResult = {
  planDevices: DevicePlanDevice[];
  restoredThisCycle: Set<string>;
  /** Setpoint decisions already applied in priority order, including holds. */
  rankedSetpointDecisions: ReadonlySet<string>;
  /**
   * Home batteries this pass handed back, in priority order with the loads
   * (`storageHandBack.ts`); the battery stage releases their holds
   * (`resumeStorageAfterLimit`).
   */
  storageHandedBack: ReadonlySet<string>;
  // Post-pass NON-EXEMPT view (min of capacity and measured-exempt budget axes
  // from the per-axis ledger) — no longer the binding-axis scalar. Consumers:
  // batch throttle sizing and shed-temperature hold decisions; both conservative.
  availableHeadroom: number | null;
  // The underlying per-axis values (see headroomLedger.ts) — the hold lane
  // rebuilds a ledger from these so setpoint-shed devices admit per axis too.
  headroomAxes: RestoreHeadroomAxes;
  // This cycle's startup reservations, resolved ONCE by the restore pass (the
  // resolver advances arming state, so it must not run twice per cycle). The
  // hold lane admits setpoint-shed restores against the same reservations the
  // binary/stepped lanes honour — without this, the hold lane gave the promised
  // block away to any set_temperature restore.
  headroomReserves: readonly HeadroomReserve[];
  lastResortPriorityHold: DeviceReason | null;
  /** What this pass decided on each appliance request it saw (`ApplianceRestoreTurns`); empty with none. */
  applianceVerdicts: readonly ApplianceAdmissionVerdict[];
  restoredOneThisCycle: boolean;
  /** The pass's restore batch, which the setpoint raises after it join. */
  batchState: RestoreBatchState;
  /**
   * This cycle's EFFECTIVE timing — the one the pass decided from, with the
   * startup fields zeroed unless capacity is the binding source — carried whole
   * so the hold lane and diagnostics read the same object. It used to be
   * spread flat into the result beside the pass's outputs.
   */
  timing: RestoreTiming;
};
