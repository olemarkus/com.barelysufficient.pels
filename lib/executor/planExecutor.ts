import type { DeviceLimitChange, DeviceLimitEvent } from '../ports/deviceLimitEvents';
import type { ApplianceStart } from '../ports/appliance';
import { DeviceLimitEpisodes, readDeviceLimitRelease } from './deviceLimitEpisodes';
import { resolveLatchedMeterReading, resolveMeterEvidenceAtMs } from '../power/lastTotalPower';
import type { RelayMeterObservation } from '../ports/nativeRelay';
import { RelayShedRecovery } from './relayShedRecovery';
import { hasBinaryCommand } from './executablePlan';
import type { ExecutionPlan, PlannedBinaryCommand } from '../planContract/executionPlan';
import {
  type ExecutorDeviceReadDeps,
  readExecutorDevice,
  readExecutorDevices,
} from './executorDeviceRead';
import type { PendingTargetObservationSource } from '../ports/pendingTargetCommand';
import type { PlannerExecutionFeedback } from '../ports/plannerExecutionFeedback';
import type { ExecutionState } from './executionState';
import type { DeviceDiagnosticsRecorder } from '../ports/deviceDiagnosticsRecorder';
import { getLogger } from '../logging/logger';
import type { PendingBinaryCommandStore, PendingBinaryConfirmation } from '../observer/pendingBinaryCommands';
import type { PendingBinaryCommand } from '../ports/pendingBinaryCommand';
import type { Actuator } from '../actuator/deviceActuator';
import type { ExecutorCommandContext } from './executorCommandContext';
import type { SteppedCommandConfirmation } from '../observer/steppedSettleSnapshot';
import type { SteppedCommandStore } from './steppedCommandStore';
import type { MarkSteppedLoadDesiredStepIssuedParams } from '../ports/steppedCommand';
import type { ExecutableSteppedLoadCommandSession } from './executablePlan';
import {
  hasStableDeviceActuation,
  resolveConfirmedBinaryCommandReasonCode,
} from './planExecutorPredicates';
import { selectShedActuationRecorder } from './lifecycleReleaseRecording';
import { dispatchPlanActions, hasChargerCurrentHandoffWork, isPlanAuthorityCurrent } from './planExecutorDispatch';
import { ShortfallExecutor, type ShortfallExecutorDeps } from './shortfallExecutor';
import {
  LifecycleFallbackDispatcher,
  type LifecycleFallbackPort,
} from './lifecycleFallbackDispatcher';
import { createCommandClaim } from './commandClaim';
import { buildExecutableObservedDeviceState } from './executablePlanProjection';
import type { DriftObservationDeps } from './driftObservedDevice';
import { hasPlanExecutionDriftAgainstIntent } from './executorConvergence';
import type { PlanActuationResult } from '../planContract/planActuationResult';
import type { DeviceExecutionState } from '../planContract/deviceExecutionState';
import { isBinaryObservedOff, isBinaryObservedOn } from '../../packages/shared-domain/src/binaryControlState';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { resolveDeviceExecutionState, resolvePlannedCommandValues } from './deviceExecutionState';
import { BatteryExecutor, NO_STORAGE_LANE, type StorageLane } from './batteryExecutor';
import type { StorageLaneBinding } from '../ports/batteryControlOwner';
import type { ChargingPhaseOwner } from '../ports/chargingPhases';
import type { EvDischargeHoldLane } from '../ports/evDischargeHold';
import { ChargingPhaseExecutor } from './chargingPhaseExecutor';
import { isSteppedLoadCommandInFlight } from '../ports/steppedCommand';
import type { HomeModeRead } from '../ports/homeModeRead';

const logger = getLogger('executor/plan');


/**
 * The executor holds NO view of the device transport. Its device reads are the
 * two owner reads in `ExecutorDeviceReadDeps` — the transport's descriptor and
 * the observer's record — joined per device by `readExecutorDevice`. It issues
 * no transport writes either: every write intent (binary / target / step)
 * routes through the injected `Actuator` seam (`deps.actuator`), so the "only
 * the actuator writes" invariant is structural — there is no write surface here
 * to call. See `notes/state-management/snapshot-decomposition.md` (stage 5) and
 * `notes/state-management/actuator-write-seam.md`.
 */
export type PlanExecutorDeps = ShortfallExecutorDeps & ExecutorDeviceReadDeps & {
  chargingPhaseOwner: ChargingPhaseOwner;
  emitDeviceLimitEvent?: (event: DeviceLimitEvent) => void;
  getRelayShedObservation?: (id: string) => RelayMeterObservation | undefined;
  persistLastControlledMs: (lastControlledMs: Record<string, number>) => void;
  /**
   * Observer-owned accepted-write counter, used to tell whether the observed
   * world moved while a plan build yielded. Not a clock and not a freshness
   * label — only "same world or not".
   */
  getObservationRevision: () => number;
  /**
   * The single device write seam. Step writes route through here
   * (`apply({ kind: 'step', ... })`); binary/target write sites migrate onto
   * the actuator in PR1b-2/PR1b-3. See
   * `notes/state-management/actuator-write-seam.md`.
   */
  actuator: Actuator;
  getCapacityDryRun: () => boolean;
  /** The home's mode catalog; the executor reads the active mode for its command logs. */
  modes: Pick<HomeModeRead, 'getOperatingMode'>;
  retireStepDown: SteppedCommandStore['retireStepDown'];
  steppedCommandStore: Pick<SteppedCommandStore, 'recordNativeStepRejection' | 'retainNativeStepRejections'>;
  markSteppedLoadDesiredStepIssued: (params: MarkSteppedLoadDesiredStepIssuedParams) => void;
  trackFlowStepAttempt: ExecutorCommandContext['trackFlowStepAttempt'];
  getSteppedLoadCommandSession: (deviceId: string) => ExecutableSteppedLoadCommandSession;
  syncLivePlanStateAfterTargetActuation: (source: PendingTargetObservationSource) => boolean | void;
  deviceDiagnostics?: DeviceDiagnosticsRecorder;
  /**
   * Observer-owned pending-binary-command store. The executor's
   * dispatch path (`binaryControlDispatch.ts`) writes/clears entries
   * through this store as part of PR #4 of the observer/transport
   * split. `ExecutionState` owns its backing field; plan-side read sites
   * receive readonly entries through `PlanExecutionRead`.
   */
  pendingBinaryCommandStore: PendingBinaryCommandStore;
  /**
   * The storage lane's binding (`batteryExecutor.ts`): Main's battery control
   * owner, built before the plan engine; `none` in a meter area, which builds
   * no storage lane at all.
   */
  storageLane: StorageLaneBinding;
  evDischargeHold?: EvDischargeHoldLane;
  inverterLane: import('../ports/inverterControl').InverterExecution;
};

export class PlanExecutor {
  private lastControlledPersistenceDirty = false;
  private controlPersistenceBatchDepth = 0;
  private readonly relayShed: RelayShedRecovery;
  private readonly shortfallExecutor: ShortfallExecutor;
  private readonly deviceLimitEpisodes?: DeviceLimitEpisodes;

  /** The storage lane; a meter area builds none, and its plans carry no storage decision. */
  private readonly storage: StorageLane;
  private readonly chargingPhases: ChargingPhaseExecutor;

  /** The ordinary lane's command context, built once; the lifecycle lane spreads it. */
  private readonly ctx: ExecutorCommandContext;
  private readonly lifecycleFallback: LifecycleFallbackDispatcher;

  constructor(private readonly deps: PlanExecutorDeps, private readonly execution: ExecutionState,
    private readonly feedback: PlannerExecutionFeedback) {
    this.chargingPhases = new ChargingPhaseExecutor(deps.chargingPhaseOwner);
    this.shortfallExecutor = new ShortfallExecutor(deps);
    if (deps.emitDeviceLimitEvent) this.deviceLimitEpisodes = new DeviceLimitEpisodes(deps.emitDeviceLimitEvent);
    this.relayShed = new RelayShedRecovery({
      binding: (id) => {
        const config = deps.getDeviceConfiguration(id);
        if (!config) return undefined;
        if (!config.managed || !config.controllable || 'steppedLoadProfile' in config
          || config.isEvCharger) return null;
        if (this.lifecycleFallback.isActive(id)) return undefined;
        return deps.actuator.getNativeRelayBinding?.(id);
      },
      observation: (id) => deps.getRelayShedObservation?.(id),
      pending: (id) => deps.pendingBinaryCommandStore.peekActive(id) !== undefined,
      revision: deps.getObservationRevision,
      noteNoAck: () => feedback.noteRelayShedNoAck(),
      household: () => resolveLatchedMeterReading(deps.getPowerTracker()),
      overlappingSheds: (id, atMs) => Object.entries(execution.actuation.lastDeviceShedMs)
        .some(([otherId, shedMs]) => otherId !== id && shedMs >= atMs),
    });
    this.ctx = {
      relayShed: this.relayShed,
      homeId: deps.homeId,
      owner: 'ordinary',
      execution,
      feedback,
      targetCommands: execution,
      actuator: deps.actuator,
      pendingBinaryCommandStore: deps.pendingBinaryCommandStore,
      getObservedState: deps.getObservedState,
      readDevice: (deviceId) => readExecutorDevice(deps, deviceId),
      getCapacityDryRun: deps.getCapacityDryRun,
      modes: deps.modes,
      getSteppedLoadCommandSession: deps.getSteppedLoadCommandSession,
      steppedCommandStore: deps.steppedCommandStore,
      markSteppedLoadDesiredStepIssued: deps.markSteppedLoadDesiredStepIssued,
      trackFlowStepAttempt: deps.trackFlowStepAttempt,
      syncLivePlanStateAfterTargetActuation: deps.syncLivePlanStateAfterTargetActuation,
      binaryCommandClaim: createCommandClaim<boolean>(),
      steppedCommandClaim: createCommandClaim<string>(),
      targetCommandClaim: createCommandClaim<number>(),
      lifecycleFallback: {
        isActive: (deviceId) => this.lifecycleFallback.isActive(deviceId),
        getOwnedTargetPending: (deviceId) => this.lifecycleFallback.getOwnedTargetPending(deviceId),
      },
      isAuthorityCurrent: () => true,
      recordDeviceLimitChange: this.deviceLimitEpisodes ? this.recordDeviceLimitChange.bind(this) : undefined,
      recordShedActuation: (deviceId, name, now) => this.recordShedActuation(deviceId, name, now),
      recordReleaseShedActuation: (deviceId, name, now) => this.recordReleaseShedActuation(deviceId, name, now),
      recordRestoreActuation: (deviceId, name, now) => this.recordRestoreActuation(deviceId, name, now),
      recordActivationAttemptStarted: (deviceId, name, now) => (
        feedback.recordActivationAttemptStarted(deviceId, name, now)
      ),
    };
    this.lifecycleFallback = new LifecycleFallbackDispatcher(this.ctx);
    this.storage = deps.storageLane.kind === 'none' ? NO_STORAGE_LANE : new BatteryExecutor(
      deps.storageLane.owner,
      deps.actuator,
      deps,
      deps.getPowerTracker,
      execution.actuation,
      this.ctx.recordRestoreActuation,
    );
  }

  public getRelayShedNoAck(id: string) { return this.relayShed.getNoAck(id); }

  public observeRelayShed(id: string): void { this.relayShed.observe(id); }

  public readStorageClaimHeld(deviceId: string): boolean | null {
    return this.storage.readStorageClaimHeld(deviceId);
  }

  /** Judge the storage lane's setpoints in flight against this reading. */
  public syncStorageCommands(): void {
    this.storage.sync(Date.now());
  }

  /**
   * Devices the plan being applied holds off by a hold that is NOT capacity
   * pressure (`DevicePlanDevice.nonCapacityHoldShed`: "Only PELS starts this
   * device", or a smart task's deferred hour). Replaced with each applied plan; a
   * binary OFF confirmed after a later plan is read against that later plan.
   */
  private nonCapacityHoldShedIds: ReadonlySet<string> = new Set();

  public recordDeviceLimitChange(deviceId: string, name: string, now: number, change: DeviceLimitChange): void {
    if (!this.deps.getCapacityDryRun()) {
      this.deviceLimitEpisodes?.record(deviceId, name, now, change);
    } else if (change.kind === 'resumed') {
      this.deviceLimitEpisodes?.forget(deviceId);
    }
  }

  public recordReportedStepLimit(
    store: SteppedCommandStore,
    deviceId: string,
    report: Extract<SteppedCommandConfirmation, { state: 'observed' }>,
  ): void {
    const event = store.takeReportedDeviceLimitChange(deviceId, this.deps.homeId, report);
    if (event) this.recordDeviceLimitChange(deviceId, event.deviceName, report.observedAtMs, event.change);
  }

  private recordShedActuation(deviceId: string, name: string, now: number): void {
    // A hold is a planning decision, not capacity pressure, exactly like a smart
    // task's lifecycle release: turning the device off must not start the shed
    // cooldown or note instability, which would hold every other off device in
    // the home for 60 s and double the restore back-off at each hour a task
    // defers (owner ruling, 2026-09-25).
    if (this.nonCapacityHoldShedIds.has(deviceId)) {
      this.recordReleaseShedActuation(deviceId, name, now);
      return;
    }
    this.feedback.noteInstability(now);
    this.execution.actuation.markShed(deviceId, now);
    this.recordReleaseShedActuation(deviceId, name, now);
  }

  // Lifecycle-end release variant: skips the shed-cooldown / instability clocks because a
  // release is the smart task handing the device back to its configured shed posture, not a
  // capacity-driven shed.
  private recordReleaseShedActuation(deviceId: string, name: string, now: number): void {
    this.recordControlTimestamp(deviceId, now);
    this.deps.deviceDiagnostics?.recordControlEvent({ kind: 'pels_shed', deviceId, name, nowTs: now });
    this.feedback.closeActivationAttemptForShed(deviceId, name, now);
  }

  private recordRestoreActuation(deviceId: string, name: string, now: number): void {
    this.execution.actuation.markRestore(deviceId, now);
    this.recordRestoreControlEvent(deviceId, name, now);
  }

  private recordRestoreControlEvent(deviceId: string, name: string, now: number): void {
    this.recordControlTimestamp(deviceId, now);
    this.deps.deviceDiagnostics?.recordControlEvent({ kind: 'pels_restore', deviceId, name, nowTs: now });
  }

  private recordControlTimestamp(deviceId: string, now: number): void {
    this.execution.actuation.markControlled(deviceId, now);
    this.lastControlledPersistenceDirty = true;
  }

  public handleConfirmedBinaryCommand(confirmation: PendingBinaryConfirmation): void {
    const { liveDevice, pending, confirmedAtMs: now } = confirmation;
    const deviceId = liveDevice.id;
    logger.info({
      event: 'binary_command_applied',
      deviceId,
      deviceName: liveDevice.name,
      controlAxis: 'binary',
      desired: pending.desired,
      reasonCode: resolveConfirmedBinaryCommandReasonCode(pending),
    });

    // Already showing the repeated value. Its logical echo cannot establish another
    // capacity actuation; the meter tracks the electrical result.
    if (pending.relayRepeat) return;
    if (pending.deviceLimitChange) {
      this.recordDeviceLimitChange(deviceId, liveDevice.name, now, pending.deviceLimitChange);
    }
    if (pending.desired) {
      // Any confirmed turn-on undoes PELS's shed at once: an owner who switches
      // the device off again before the next build is not overruled later.
      this.feedback.noteShedReleased(deviceId);
      if (pending.logContext === 'capacity_control_off') {
        this.deviceLimitEpisodes?.forget(deviceId);
        this.execution.actuation.clearShed(deviceId);
      } else {
        // Starting at a lower step can leave the planning limit in force.
        this.deviceLimitEpisodes?.noteRunning(deviceId);
        this.execution.actuation.markConfirmedBinaryRestore(deviceId, pending.startedMs, now);
        if (pending.lastResortMaximumW !== undefined) {
          this.reserveLastResortStart(deviceId, pending.lastResortMaximumW, now);
        }
        this.recordRestoreControlEvent(deviceId, liveDevice.name, now);
        if (pending.lastResortMaximumW === undefined) {
          this.ctx.recordActivationAttemptStarted(deviceId, liveDevice.name, now);
        }
      }

    } else {
      // Binary OFF confirmed. The lifecycle-vs-capacity recorder selection
      // comes from the shared helper so it stays in lockstep with the direct path: a
      // smart-task lifecycle-end disable records diagnostics only via the release recorder
      // (no capacity cooldown markers, because it is a planning decision, not capacity
      // pressure); a capacity shed stamps the markers via recordShedActuation.
      selectShedActuationRecorder(pending.lifecycleRelease, this.ctx)(deviceId, liveDevice.name, now);
    }

    this.flushLastControlledPersistence();
  }

  /**
   * An appliance program start or resume that left PELS, on an appliance with
   * a Maximum power (`notes/appliance-programs.md`): it counts as a restore,
   * and its maximum is reserved as a last-resort start's is. The appliance is
   * no managed device, so nothing else about it is recorded here.
   */
  public recordApplianceStart(start: ApplianceStart): void {
    this.execution.actuation.markRestore(start.deviceId, start.atMs);
    this.reserveLastResortStart(start.deviceId, start.maximumW, start.atMs);
  }

  /**
   * A last-resort start PELS sent: its whole maximum stays reserved for one
   * restore cooldown, which then cannot end early, and other restores wait for
   * a reading taken after it (`restore/timing.ts`).
   */
  private reserveLastResortStart(deviceId: string, maximumW: number, startedAtMs: number): void {
    this.execution.actuation.reserveLastResortRestore(
      deviceId, maximumW, startedAtMs + this.feedback.getRestoreCooldownMs(),
    );
  }

  private flushLastControlledPersistence(): void {
    if (this.controlPersistenceBatchDepth > 0) return;
    if (!this.lastControlledPersistenceDirty) return;
    try {
      this.deps.persistLastControlledMs(this.execution.actuation.lastDeviceControlledMs);
      this.lastControlledPersistenceDirty = false;
    } catch (error) {
      logger.error({
        event: 'executor_plan_error',
        msg: 'Failed to persist device last-controlled timestamps',
        err: error as Error,
      });
    }
  }

  public getLifecycleFallbackPort(): LifecycleFallbackPort {
    return this.lifecycleFallback;
  }

  /** The observer's accepted-write counter. See `PlanEngine.getObservationRevision`. */
  public getObservationRevision(): number {
    return this.deps.getObservationRevision();
  }

  /**
   * The three readers the drift comparison needs, each bound to the layer that
   * owns its answer: the observer projection for what the device is doing, this
   * executor's own stores for what PELS asked it to do, and the external-off
   * posture. Exposed as a bundle so the caller composes nothing itself — and so
   * no `PlanInputDevice` has to travel here to carry an observation.
   */
  public driftObservationDeps(): DriftObservationDeps {
    return {
      getObservedState: (deviceId) => readExecutorDevice(this.deps, deviceId),
      getCommandState: (deviceId) => this.resolveCommandState(
        deviceId, this.deps.pendingBinaryCommandStore.get(deviceId),
      ),
      isExternalOffHeld: (deviceId) => this.feedback.isExternalOffHeld(deviceId),
      hasStorageDrift: (device, peers) => this.storage.hasDrift(device, peers),
      hasStorageReleaseDrift: (intent) => this.storage.hasReleaseDrift(intent),
    };
  }

  private resolveCommandState(
    deviceId: string,
    pendingBinary: PendingBinaryCommand | undefined,
  ): ReturnType<DriftObservationDeps['getCommandState']> {
    const session = this.deps.getSteppedLoadCommandSession(deviceId);
    const target = this.execution.pendingTargetCommands[deviceId];
    return {
      // A write that failed stops holding once its retry is due, or nothing would
      // reopen a stable plan to send it. A write Homey accepted keeps waiting for
      // the device: sending it again could fight whatever holds the value.
      target: target && !(target.status === 'temporary_unavailable' && Date.now() >= target.nextRetryAtMs)
        ? { kind: 'pending', desired: target.desired }
        : { kind: 'none' },
      binary: pendingBinary
        ? { kind: 'pending', desired: pendingBinary.desired }
        : { kind: 'none' },
      step: isSteppedLoadCommandInFlight(session.command?.status)
        ? { kind: 'pending' }
        : { kind: 'none' },
    };
  }

  /**
   * Live read only: never settles stores, schedules work, or issues commands. An
   * expired pending command reads as none here and is left for the settle sweep
   * to expire, so a settings-UI read cannot run the command lifecycle.
   */
  public getDeviceExecutionStates(plan: ExecutionPlan): ReadonlyMap<string, DeviceExecutionState> {
    const reads = this.driftObservationDeps();
    return new Map(plan.devices.flatMap((decision) => {
      const device = decision.commands;
      // A device that has left the managed set since this plan was built is no
      // longer tracked (the runtime snapshot drops unmanaged devices), so it
      // has no configuration and the observer stops reading it: it has no
      // execution state, rather than an unavailable one. The next plan drops
      // it. A tracked device Homey reports unavailable keeps its state.
      if (this.deps.getDeviceConfiguration(device.id) === undefined) return [];
      const live = readExecutorDevice(this.deps, device.id);
      const observed = live ? buildExecutableObservedDeviceState(live, live.steppedLoadProfile) : undefined;
      const stepped = this.deps.getSteppedLoadCommandSession(device.id);
      const execution = resolveDeviceExecutionState(device, observed, {
        ...this.resolveCommandState(device.id, this.deps.pendingBinaryCommandStore.peekActive(device.id)),
        target: this.execution.pendingTargetCommands[device.id] ?? null,
        unansweredStepCommands: stepped.unansweredStepCommands,
        rejectedStepCommands: stepped.rejectedStepCommands,
        refusedStops: this.deps.pendingBinaryCommandStore.refusedStopsInARow(device.id),
      }, reads.isExternalOffHeld(device.id));
      return [[device.id, {
        ...execution,
        relayShedPowerEvidence: this.relayShed.status(device.id)?.powerEvidence,
        ...(live && hasObservedMeasuredPower(live) ? { currentDrawKw: live.measuredPowerKw } : {}),
      }] as const];
    }));
  }

  /**
   * The plan just built is what PELS now stands behind: a command it no longer
   * asks for, or for a device that left this home's plan, leaves the contest
   * record, so a later send of the same value after the device moved is a new
   * command, not a correction. Setpoints are compared as the actuator resolves
   * them, which is the value a send carries.
   */
  public retainContestedCommands(plan: ExecutionPlan, observationRevisionAtBuild?: number): void {
    this.relayShed.retain(plan, observationRevisionAtBuild);
    const observationsCurrent = observationRevisionAtBuild === undefined
      || observationRevisionAtBuild === this.deps.getObservationRevision();
    const plannedCommands = new Map(plan.devices.map(({ commands }) => {
      const { id } = commands;
      const planned = resolvePlannedCommandValues(commands, this.feedback.isExternalOffHeld(id));
      const controls = {
        ...planned,
        charging_phases: this.deps.chargingPhaseOwner.getDesiredForceSingle(id),
        temperature: this.resolvePlannedTemperature(id, planned.temperature),
      };
      this.deviceLimitEpisodes?.observeRelease(id, () => readDeviceLimitRelease(
        this.ctx, commands, controls, observationsCurrent,
      ));
      return [id, controls] as const;
    }));
    this.deps.steppedCommandStore.retainNativeStepRejections(this.deps.homeId, plannedCommands);
    this.deviceLimitEpisodes?.retainDevices(plannedCommands);
    this.execution.controlContests.retainPlanned(this.deps.homeId, plannedCommands);
  }

  /** A device with no setpoint the transport can resolve takes no temperature command. */
  private resolvePlannedTemperature(deviceId: string, target: number | null): number | null {
    if (target === null) return null;
    try {
      return this.deps.actuator.resolveTemperatureTarget(deviceId, target);
    } catch {
      return null;
    }
  }

  /**
   * Does the plan just built leave work for the executor, judged from the
   * plan's own view of each device? It stays beside
   * `hasPlanExecutionDriftAgainstIntent` because the two ask different
   * questions. Drift compares the LIVE observation with the intent, and the
   * apply gate drops its answer once the observer has moved since the build.
   * This compares the plan's desired step with the plan's current one, which
   * drift never does (its step axis checks the effective step against the
   * observed one), and covers an uncontrolled device's restore, for which drift
   * sets no expectation. The stepped checks read the stepped intent dispatch
   * carries out, so a device the projection holds is not reported as work.
   *
   * Only a pending turn-ON holds the binary operations back, as the plan
   * device's `binaryCommandPending` did before the execution contract moved
   * here; see `hasStableDeviceActuation`.
   */
  public hasStablePlanActuation(plan: ExecutionPlan): boolean {
    if (plan.chargingPhaseDecisions.length > 0 || hasChargerCurrentHandoffWork(plan, this.ctx.actuator)) return true;
    return plan.devices.some((device) => hasStableDeviceActuation(
      device,
      this.deps.getSteppedLoadCommandSession(device.commands.id),
      this.deps.pendingBinaryCommandStore.hasActiveTurnOn(device.commands.id),
      this.feedback.isStandingShed(device.commands.id),
    ));
  }

  /**
   * Does the executor still have work to do against the plan just built? See
   * `PlanEngine.hasExecutionWorkOutstanding`.
   *
   * The plan was decided against the observations as of
   * `observationRevisionAtBuild`. If the observer has accepted a write since,
   * this plan has not been decided against the world it would now be applied
   * to, and acting anyway is an apply-without-decide, the shape that breached
   * the hard cap (`inc_26449fb9`). Decline; the next whole-home reading
   * re-decides against the observation that moved.
   */
  public hasExecutionWorkOutstanding(plan: ExecutionPlan, observationRevisionAtBuild: number): boolean {
    if (this.getObservationRevision() !== observationRevisionAtBuild) return false;
    return plan.devices.some((device) => device.stepDownToRetire !== undefined)
      || this.deps.evDischargeHold?.hasWork(plan.activeEvTask === true) === true
      || this.deps.inverterLane.hasWork(plan.inverterDecisions)
      || plan.chargingPhaseDecisions.length > 0
      || plan.devices.some(({ commands }) => hasBinaryCommand(commands)
        && (this.relayShed.allowsRepeat(commands.binary) || this.relayShed.allowsReleaseRepeat(commands.binary)))
      || hasChargerCurrentHandoffWork(plan, this.ctx.actuator)
      || hasPlanExecutionDriftAgainstIntent(plan, this.driftObservationDeps());
  }

  public hasDischargeHoldReleaseWork(): boolean { return this.deps.evDischargeHold?.hasWork(false) === true; }

  public isInverterReleaseRecoveryReady(): boolean { return this.deps.inverterLane.releaseRecoveryReady(); }

  public getPendingInverterReleaseCount(plan: ExecutionPlan): number {
    return this.deps.inverterLane.pendingReleaseCount(plan.inverterDecisions);
  }

  private sharedPauseStamp?: number;
  private readonly sharedPauseAcks = new Map<string, { command: PlannedBinaryCommand; issuedAtMs: number }>();

  private wasSharedPauseAcknowledged(stamp: number | undefined, command: PlannedBinaryCommand): boolean {
    if (stamp === undefined || this.sharedPauseStamp !== stamp || command.desiredOn) return false;
    const ack = this.sharedPauseAcks.get(command.deviceId);
    if (!ack || ack.command.binarySwitchGeneration !== command.binarySwitchGeneration) return false;
    const observed = this.deps.getObservedState(command.deviceId);
    // A newly reported ON or an opposing in-flight restore makes the pause owed again.
    if (this.deps.pendingBinaryCommandStore.hasActiveTurnOn(command.deviceId)
      || (isBinaryObservedOn(observed) && observed?.binaryControlObservation !== undefined
        && observed.binaryControlObservation.observedAtMs > ack.issuedAtMs)) {
      this.sharedPauseAcks.delete(command.deviceId);
      return false;
    }
    return true;
  }

  public hasPendingSharedChargingPause(plan: ExecutionPlan): boolean {
    if (plan.meterSilenceStamp === undefined) return false;
    return plan.devices.some(({ commands }) => {
      if (!hasBinaryCommand(commands) || commands.binary.meterSilencePausePrimaryId === undefined) return false;
      const observed = this.deps.getObservedState(commands.id);
      return observed !== undefined && observed.available !== false
        && !this.wasSharedPauseAcknowledged(plan.meterSilenceStamp, commands.binary)
        && (!isBinaryObservedOff(observed) || this.deps.pendingBinaryCommandStore.hasActiveTurnOn(commands.id));
    });
  }

  public async handleShortfall(deficitKw: number): Promise<void> {
    await this.shortfallExecutor.handleShortfall(deficitKw);
  }

  public async handleShortfallCleared(): Promise<void> {
    await this.shortfallExecutor.handleShortfallCleared();
  }

  public async applyPlanActions(plan: ExecutionPlan): Promise<PlanActuationResult> {
    if (this.deps.getCapacityDryRun()) {
      this.deps.evDischargeHold?.apply(false, () => false);
      const phases = await this.chargingPhases.apply(
        plan.chargingPhaseDecisions.filter((decision) => decision.kind === 'release'), Date.now(),
      );
      const release = await this.deps.inverterLane.apply(
        plan.inverterDecisions.filter((decision) => decision.kind === 'release'),
      );
      return { deviceWriteCount: 0, commandRequestCount: release.commandRequestCount + phases.commandRequestCount,
        deviceApplyFailureCount: release.failureCount + phases.failureCount,
        pendingInverterReleaseCount: release.pendingInverterReleaseCount };
    }

    for (const device of plan.devices) {
      if (device.stepDownToRetire) this.deps.retireStepDown(device.commands.id, device.stepDownToRetire);
    }
    this.nonCapacityHoldShedIds = new Set(
      plan.devices.filter((device) => device.nonCapacityHoldShed).map((device) => device.commands.id),
    );
    const { meterSilenceStamp } = plan;
    if (this.sharedPauseStamp !== meterSilenceStamp) {
      this.sharedPauseStamp = meterSilenceStamp;
      this.sharedPauseAcks.clear();
    }
    this.controlPersistenceBatchDepth += 1;
    try {
      const isCurrent = () => isPlanAuthorityCurrent(plan);
      const phaseWork = this.chargingPhases.apply(plan.chargingPhaseDecisions, Date.now(), isCurrent);
      const [result, phaseResult] = await Promise.all([
        dispatchPlanActions(this.ctx, plan, readExecutorDevices(this.deps), this.storage, this.chargingPhases, {
          isCurrent: () => resolveMeterEvidenceAtMs(this.deps.getPowerTracker()) === meterSilenceStamp,
          wasAcknowledged: (command) => this.wasSharedPauseAcknowledged(meterSilenceStamp, command),
          acknowledge: (command, issuedAtMs) => {
            if (this.sharedPauseStamp === meterSilenceStamp) {
              this.sharedPauseAcks.set(command.deviceId, { command, issuedAtMs });
            }
          },
        }),
        phaseWork,
      ]);
      this.deps.evDischargeHold?.apply(
        plan.activeEvTask === true && isCurrent(), () => isCurrent() && !this.deps.getCapacityDryRun(),
      );
      const inverterResult = await this.deps.inverterLane.apply(plan.inverterDecisions, isCurrent);
      return {
        ...result,
        commandRequestCount: result.commandRequestCount
          + inverterResult.commandRequestCount + phaseResult.commandRequestCount,
        deviceApplyFailureCount: result.deviceApplyFailureCount
          + inverterResult.failureCount + phaseResult.failureCount,
        pendingInverterReleaseCount: inverterResult.pendingInverterReleaseCount,
      };
    } finally {
      this.controlPersistenceBatchDepth = Math.max(0, this.controlPersistenceBatchDepth - 1);
      this.flushLastControlledPersistence();
    }
  }
}
