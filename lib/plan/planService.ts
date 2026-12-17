import { acceptsOperatingModeTrigger, needsPriceClockRebuild, readMeteredHandoff } from './planOperatingMode';
import { HeatingDeliveryEvidence, readTaskDeliveryControl } from './taskDeliveryControl';
import type { TaskDeliveryControl } from '../../packages/contracts/src/taskDelivery';
import { addPerfDuration, incPerfCounter } from '../utils/perfCounters';
import { normalizeError } from '../utils/errorUtils';
import { PLAN_STATUS_PUBLISHED_EVENT } from '../utils/settingsKeys';
import { buildPlanDetailSignature } from './planLogging';
import { createPlanRebuildOutcome } from './planRebuildMetrics';
import { runWithContext } from '../logging/alsContext';
import type { SettingsUiDeviceLogPayload } from '../../packages/contracts/src/settingsUi/devices';
import type { SettingsUiPlanSnapshot } from '../../packages/contracts/src/settingsUi/plan';
import { buildSettingsOverviewReadModel } from './settingsOverviewReadModel';
import { buildExecutionPlan } from './planExecutionProjection';
import {
  createIdleClassifier,
  type IdleClassifier,
  type IdleClassifierDeviceInput,
  type IdleClassifierObservation,
} from '../observer/idleClassifier';
import type { StallEvidence } from '../../packages/contracts/src/idleClassification';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { readObservedTemperatureState } from '../observer/observedDeviceStateProjection';
import type { PendingBinaryLiveDevice } from '../ports/controlCommandConfirmation';
import { PlanStatusWriter } from './planStatusWriter';
import type {
  DevicePlan,
  MeteredDevicePlanDevice,
  PendingTargetObservationSource,
  PlanChangeSet,
  PlanInputDevice,
  StatusPlanChanges,
} from './planTypes';
import type { PlanRebuildOutcome } from '../planContract/planActuationResult';
import type { ExecutionPlan } from '../planContract/executionPlan';
import type {
  HeadroomCardDeviceLike,
  HeadroomCardQuery,
  HeadroomForDeviceDecision,
} from './planHeadroomDevice';
import { PlanChangeTracker } from './planChangeTracker';
import { DeviceOverviewTransitions } from './planOverviewEmit';
import { isMeteredPlanDevice } from './planMeteredDevice';
import { resolveLatestPlanDesiredStepId } from './plannedSteppedCommand';
import type { SteppedLoadProfile } from '../../packages/contracts/src/types';
import type { OverviewDecisionFacts } from './deviceOverviewLog';
import { performPlanRebuild, type PlanRebuildHost } from './planServiceRebuild';
import { MAIN_HOME_ID } from '../utils/settingsKeys';
import {
  isOperatingModeDecisionSuperseded, currentHomeOperatingMode, withHomeOperatingMode, withoutHomeOperatingMode,
} from './operatingModeDecisionScope';
import type { HomeOperatingModeState } from '../../packages/contracts/src/homeOperatingMode';
import type { PlanRebuildRequestOptions, PlanRebuildTrigger } from './planRebuildTrigger';
import type { PlanServiceDeps } from './planServiceDeps';
import type { PublishedPlan } from './publishedPlan';
import type { DeviceExecutionState } from '../planContract/deviceExecutionState';
/**
 * Rebuild orchestration for the planning layer: PlanService owns WHEN a plan
 * is rebuilt and everything around the build, never WHAT the plan decides —
 * shed/restore decisions belong to `PlanEngine`/`PlanBuilder`, to which every
 * build and actuation call is forwarded. Invariants callers can rely on:
 * plan operations (rebuild, live-state sync, manual shed) are serialized through
 * one promise queue (`syncLivePlanStateInline` runs un-queued by design — the
 * executor invokes it inside an already-queued actuation); the first rebuild
 * is held behind the snapshot warmup gate (snapshot-ready or bounded timeout),
 * so the first plan normally sees a populated snapshot — downstream code must
 * still tolerate an empty one on the timeout path; and on rebuild, actuation
 * only happens when the plan's action signature changed (or the executor
 * reports stable-plan actuation) — detail/meta-only changes update snapshots,
 * status, and logs without touching devices. This class also owns the published plan snapshots the
 * settings UI and flow layer read, the `PlanStatusWriter`, and the
 * signature-deduped structured rebuild/overview logging.
 *
 * There is ONE way to converge a device: `rebuildPlanFromCache` runs the full
 * builder pipeline and then actuates if the plan's actions changed or the
 * executor still has work outstanding against the plan just built. A drifting
 * device is an ordinary planner input — it gets re-decided, not re-asserted.
 *
 * There used to be a second, cheaper lane (`reconcileLatestPlanState`) that
 * re-applied the EXISTING committed plan without re-deciding it. It is gone: a
 * plan that predates the observation which triggered it has not been decided
 * against that observation, and re-applying one breached the hard cap in
 * production (inc_26449fb9). Do not reintroduce an apply-without-
 * decide path here; if a rebuild is too slow for some caller, make the rebuild
 * cheaper.
 *
 * `syncLivePlanState*` is cheaper than a rebuild and remains: it settles pending
 * command bookkeeping and re-renders device status against the live owners,
 * with no actuation. It never re-publishes the plan with fresh device inputs
 * merged in. That merge (`buildLiveStatePlan`, removed) copied the raw planner
 * input over the plan's own fields, so the published plan carried decisions
 * made under one posture beside a posture taken from another: a smart task's
 * command authority, granted at admission, was dropped on every settled step
 * change and the device card flipped to "Manual". The published plan is what a
 * build decided; readers take observations from the observer and the executor.
 *
 * The rebuild pipeline itself lives in `planServiceRebuild.ts` (driven through
 * the `PlanRebuildHost` seam built in the constructor); signature-change
 * tracking lives in `PlanChangeTracker`; device-overview transition emission in
 * `planOverviewEmit.ts`. This file keeps the serialized public surface plus the
 * reconcile/sync sequencing.
 *
 * Governing references: `docs/technical.md`, `lib/plan/AGENTS.md`.
 */


export type { PlanServiceDeps } from './planServiceDeps';

/** A published overview together with the decision and executor state it was built from. */
type OverviewPublication = {
  snapshot: SettingsUiPlanSnapshot;
  plan: DevicePlan;
  execution: ReadonlyMap<string, DeviceExecutionState>;
};

const buildOverviewPublication = (
  plan: DevicePlan,
  deps: PlanServiceDeps,
  idleClassifier: IdleClassifier,
): OverviewPublication | null => {
  const execution = deps.planEngine.getDeviceExecutionStates(buildExecutionPlan(plan));
  // Present only the devices the executor still holds: one turned out of the
  // managed set since this plan was built is gone, not unavailable (its
  // activity log used to end on an `Unavailable` row).
  const presented: DevicePlan = { ...plan, devices: plan.devices.filter((device) => execution.has(device.id)) };
  const snapshot = buildSettingsOverviewReadModel(presented, {
    ...deps,
    getDeviceExecutionState: (id) => {
      const value = execution.get(id);
      if (!value) throw new Error(`Missing execution state for ${id}`);
      return value;
    },
    dryRun: deps.readSimulationSetting(),
    nowMs: Date.now(),
    getOverviewStarvation: (deviceId) => deps.deviceDiagnostics?.getOverviewStarvation?.(deviceId),
    getIdleClassification: (deviceId) => idleClassifier.getClassification(deviceId),
  });
  return snapshot ? { snapshot, plan: presented, execution } : null;
};

// The decision and executor facts behind a presentation change: the activity
// log reads the reason code (a wait for power is one state there) and whether a
// step command went unanswered, the debug event all of them; the UI wire carries none. Every published device has both
// (the publication is built from this plan and its execution map), and the
// lookup is only built when a presentation changes.
const describeOverviewDecision = (
  publication: OverviewPublication,
): ((deviceId: string) => OverviewDecisionFacts) => {
  let devicesById: ReadonlyMap<string, DevicePlan['devices'][number]> | null = null;
  return (deviceId) => {
    devicesById ??= new Map(publication.plan.devices.map((device) => [device.id, device]));
    const device = devicesById.get(deviceId);
    const state = publication.execution.get(deviceId);
    if (!device || !state) throw new Error(`Missing decision for published device ${deviceId}`);
    return {
      reasonCode: device.reason.code, plannedState: device.plannedState,
      steppedStepUpHold: device.steppedStepUpHold === true,
      desiredStepId: state.desiredStepId, observedStepId: state.observedStepId,
      binaryProgress: state.binaryProgress, stepProgress: state.stepProgress, targetProgress: state.targetProgress,
      stepCommandUnanswered: state.stepCommandUnanswered,
      targetCommandFailing: state.targetCommandFailing, stepCommandRejected: state.stepCommandRejected,
    };
  };
};

export class PlanService {
  public readChargingPhaseControl(deviceId: string) {
    return this.deps.planEngine.readChargingPhaseControl(deviceId);
  }
  public readChargingPhaseEnvelopes() { return this.deps.planEngine.readChargingPhaseEnvelopes(); }
  public readChargingPhaseExecutionGate() { return this.deps.planEngine.readChargingPhaseExecutionGate(); }
  private latestPublishedPlan: PublishedPlan | null = null;
  private readonly heatingDeliveryEvidence = new HeatingDeliveryEvidence();
  private readonly overviewTransitions = new DeviceOverviewTransitions();
  private planOperationQueue: Promise<void> = Promise.resolve();
  private queuedRebuilds = 0;
  private planStatusWriter: PlanStatusWriter;
  private idleClassifier: IdleClassifier;
  private changeTracker: PlanChangeTracker;
  private readonly rebuildHost: PlanRebuildHost;
  private readonly queuedLiveSyncs = new Map<PendingTargetObservationSource, Promise<boolean>>();
  // Defer observed-state publication until apply settles. The plan queue serializes applies.
  private applyingPlanActions = false;

  constructor(private deps: PlanServiceDeps) {
    this.idleClassifier = createIdleClassifier(deps.structuredLog);
    this.planStatusWriter = new PlanStatusWriter({
      publishPelsStatus: deps.publishPelsStatus,
      getCurrentHourPriceLevel: deps.getCurrentHourPriceLevel,
      getLastPowerUpdate: deps.getLastPowerUpdate,
      getCapacityDryRun: deps.getCapacityDryRun,
    });
    this.changeTracker = new PlanChangeTracker();
    this.rebuildHost = {
      deps,
      getLatestPlanSnapshot: () => this.getLatestPlanSnapshot(),
      getLatestPublishedPlan: () => this.latestPublishedPlan,
      publishPlan: (plan, publishedAtMs) => {
        this.latestPublishedPlan = { plan, publishedAtMs };
        this.heatingDeliveryEvidence.publish(plan, publishedAtMs, this.deps.getCapacityDryRun());
      },
      settleDevices: () => this.settleDevices(),
      steppedSettleDevices: () => this.deps.getSteppedSettleDevices(),
      trackChanges: (plan, metaSignature) => this.changeTracker.track(plan, metaSignature),
      updatePlanSnapshot: (plan, changes) => this.updatePlanSnapshot(plan, changes),
      updatePelsStatus: (plan, changes) => this.updatePelsStatus(plan, changes),
      stampPlanGeneratedAt: (plan, nowMs) => this.stampPlanGeneratedAt(plan, nowMs),
      applyPlanActions: (plan) => this.applyPlanActions(plan),
    };
  }

  buildDevicePlanSnapshot(devices: PlanInputDevice[]): Promise<DevicePlan> {
    return this.deps.planEngine.buildDevicePlanSnapshot(devices);
  }

  private settleDevices(): PendingBinaryLiveDevice[] {
    return this.deps.getSettleDevices();
  }

  /**
   * The current live device inputs (snapshot projection). Exposed so the
   * clock-driven smart-task lifecycle emitter reads the same device source the
   * plan loop does, without re-implementing the projection.
   */
  getPlanDevices(): PlanInputDevice[] {
    return this.deps.getPlanDevices();
  }

  getTaskDeliveryControl(deviceId: string): TaskDeliveryControl {
    return readTaskDeliveryControl(this.deps.planEngine, this.getLatestPlanSnapshot(), deviceId);
  }

  getHeatingDemandObservations(nowMs: number, deviceIds: ReadonlySet<string>) {
    const plan = this.applyingPlanActions ? null : this.getLatestPlanSnapshot();
    return this.heatingDeliveryEvidence.readForSample(plan, deviceIds, nowMs, this.deps);
  }

  /** Read completion evidence against the observer's accepted device record without rebuilding. */
  getStallEvidence(deviceId: string): StallEvidence | undefined {
    const device = this.getIdleObservation(deviceId);
    return device && this.idleClassifier.getLiveStallEvidence(device);
  }

  /** Consume every trusted observation before status refreshes can coalesce in the plan queue. */
  observeDeviceEvidence(deviceId: string): void {
    this.deps.planEngine.observeRelayShed(deviceId);
    const device = this.getIdleObservation(deviceId);
    if (device) this.idleClassifier.observeDevice(device);
  }

  private getIdleObservation(deviceId: string): IdleClassifierObservation | undefined {
    const current = this.deps.observed.getObservedRecord(deviceId);
    if (!current?.available || !hasObservedMeasuredPower(current)
      || !this.getLatestPlanSnapshot()?.devices.some((device) => device.id === deviceId)) return undefined;
    const temperature = readObservedTemperatureState(current);
    if (temperature.kind !== 'observed') return undefined;
    return { id: current.id, currentDrawKw: current.measuredPowerKw, temperature: temperature.value };
  }

  computePhysicalPowerLimit(): number | null {
    return this.deps.planEngine.computePhysicalPowerLimit();
  }

  computeShortfallThreshold(): number | null {
    return this.deps.planEngine.computeShortfallThreshold();
  }

  // Recorded device-overview transitions for the settings-UI device-log view.
  getDeviceLogUiPayload(): SettingsUiDeviceLogPayload {
    return this.deps.deviceOverviewLogRecorder.getUiPayload();
  }

  handleShortfall(deficitKw: number): Promise<void> {
    return this.withHomeLogContext(() => this.deps.planEngine.handleShortfall(deficitKw));
  }

  handleShortfallCleared(): Promise<void> {
    return this.withHomeLogContext(() => this.deps.planEngine.handleShortfallCleared());
  }


  getLatestPlanSnapshot(): DevicePlan | null {
    return this.latestPublishedPlan?.plan ?? null;
  }

  readAcceptedFixedPreparationTargets() {
    return new Map(this.getLatestPlanSnapshot()?.devices.flatMap(({ id, modePreparation }) => (
      modePreparation?.standing ? [[id, modePreparation] as const] : []
    )));
  }

  readMeteredHandoff() {
    return readMeteredHandoff(
      this.deps.planEngine, this.getLatestPlanSnapshot(), this.applyingPlanActions,
      this.deps.getCapacityDryRun(),
    );
  }

  getLatestPublishedPlan(): PublishedPlan | null {
    return this.latestPublishedPlan;
  }

  /**
   * Whether the latest committed plan has this device limited BY SETPOINT.
   *
   * Asked by the mode-target adoption path, which must not save an owner's
   * reaction to a lowered (or, cooling, raised) temperature as the mode's
   * target. Deliberately narrower than the Overview's "Limited": a device PELS
   * turned off, or is holding for surplus or a start policy, has not had its
   * setpoint touched — a change the owner makes there is a preference the
   * executor would never write back over, so it is adopted as usual. A
   * deferred goal's own waiting setpoint also yields to a manual hold.
   * No plan yet means nothing is limited.
   */
  isDeviceLimitedInLatestPlan(deviceId: string): boolean {
    const plan = this.getLatestPlanSnapshot();
    return plan?.devices.some(
      (device) => device.id === deviceId && device.plannedState === 'shed' && device.shedAction === 'set_temperature'
        && !(device.deferredHoldActive && device.nonCapacityHoldShed),
    ) ?? false;
  }

  /**
   * Can this device's move change the load the latest plan found actionable?
   * Asked by the observation lane, which clears the rebuild throttle's
   * "nothing is actionable" verdict (read off this plan) only for a device
   * whose move can falsify it.
   *
   * Yes when the owner granted PELS standing authority over the device,
   * whether or not this plan carries it: authority also takes a measured draw,
   * a device without one is not planned at all, and its first reading is the
   * move that grants it. And yes when this plan holds authority the standing
   * grants do not explain, which is a smart task's grant.
   */
  canDeviceChangeActionableLoad(deviceId: string): boolean {
    if (this.deps.hasStandingCommandGrant(deviceId)) return true;
    const device = this.getLatestPlanSnapshot()?.devices.find((candidate) => candidate.id === deviceId);
    return device?.control.commandAuthority === true;
  }

  getLatestPlanSnapshotForUi(): SettingsUiPlanSnapshot | null {
    const plan = this.getLatestPlanSnapshot();
    return plan ? buildOverviewPublication(plan, this.deps, this.idleClassifier)?.snapshot ?? null : null;
  }

  /**
   * The step the latest plan wants a stepped device on, as a rung of the caller's
   * ladder: the plan's own decision, read for the executor's feedback lifecycle.
   */
  getLatestPlannedStepId(deviceId: string, profile: SteppedLoadProfile): string | undefined {
    return resolveLatestPlanDesiredStepId(this.getLatestPlanSnapshot(), deviceId, profile);
  }

  getLatestPlanSnapshotUpdatedAtMs(): number | null {
    return this.latestPublishedPlan?.publishedAtMs ?? null;
  }

  private stampPlanGeneratedAt(plan: DevicePlan, nowMs = Date.now()): DevicePlan {
    return {
      ...plan,
      generatedAtMs: nowMs,
    };
  }

  private preservePlanGeneratedAt(plan: DevicePlan, basePlan: DevicePlan): DevicePlan {
    return {
      ...plan,
      generatedAtMs: basePlan.generatedAtMs,
    };
  }

  /**
   * Observations arrive in bursts (every device's power, temperature and state
   * reports). A sync still waiting in the plan queue reads the latest state when
   * it runs, so later observations of the same source join it instead of
   * queueing another full status build. A sync that has started absorbs nothing.
   */
  syncLivePlanState(source: PendingTargetObservationSource): Promise<boolean> {
    const queued = this.queuedLiveSyncs.get(source);
    if (queued) return queued;
    const sync = this.enqueuePlanOperation(
      () => {
        this.queuedLiveSyncs.delete(source);
        return Promise.resolve(this.syncLivePlanStateInline(source));
      },
      'Failed to sync live plan state',
      false,
    );
    this.queuedLiveSyncs.set(source, sync);
    return sync;
  }

  syncLivePlanStateInline(source: PendingTargetObservationSource): boolean {
    return this.withHomeLogContext(() => this.syncLivePlanStateInlineInContext(source));
  }

  private syncLivePlanStateInlineInContext(source: PendingTargetObservationSource): boolean {
    // Ahead of the target/binary guard below, because that guard does not speak
    // for this axis: when a stepped command is the only thing in flight both of
    // its predicates are false, and a native rung or an on→off observation
    // arriving here would not settle until some later meter-driven rebuild. On
    // an irregular Flow feed that is a long time to leave `stepCommandPending`
    // set, suppressing retries for a device that has already reported. The
    // engine short-circuits internally when there is nothing tracked, so this
    // costs nothing in the common case.
    const steppedChanged = this.deps.planEngine.syncSteppedCommands(
      () => this.deps.getSteppedSettleDevices(),
    );

    const hasPendingTargetCommands = this.deps.planEngine.hasPendingTargetCommands();
    const syncBinaryObservation = this.deps.planEngine.hasPendingBinaryCommands()
      || this.deps.planEngine.hasLastResortOffOwnership?.() === true;
    const pendingTargetChanged = hasPendingTargetCommands
      ? this.deps.planEngine.syncPendingTargetCommands(this.deps.getPlanDevices(), source)
      : false;
    const pendingBinaryChanged = syncBinaryObservation
      ? this.deps.planEngine.syncPendingBinaryCommands(this.settleDevices(), source)
      : false;
    const pendingChanged = pendingTargetChanged || pendingBinaryChanged || steppedChanged;
    if (this.applyingPlanActions) return pendingChanged;
    if (!hasPendingTargetCommands && !syncBinaryObservation) {
      return this.refreshDeviceStatus() || steppedChanged;
    }
    const current = this.getLatestPlanSnapshot();
    if (current === null) {
      return pendingChanged;
    }

    return (pendingChanged && this.publishPendingTargetChanges(current)) || this.refreshDeviceStatus(current);
  }

  private publishPendingTargetChanges(current: DevicePlan): boolean {
    const nextPlan = this.decoratePlanWithPendingTargetCommands(current);
    if (buildPlanDetailSignature(nextPlan) === buildPlanDetailSignature(current)) return false;
    const refreshedPlan = this.preservePlanGeneratedAt(nextPlan, current);
    this.rebuildHost.publishPlan(refreshedPlan, Date.now());
    this.emitPlanUpdated(refreshedPlan);
    return true;
  }

  private async applyPlanActions(plan: ExecutionPlan) {
    this.applyingPlanActions = true;
    try {
      return await this.deps.planEngine.applyPlanActions(plan);
    } finally {
      this.applyingPlanActions = false;
      this.flushPostActuationStatus();
    }
  }

  private flushPostActuationStatus(): void {
    const current = this.getLatestPlanSnapshot();
    if (!current) return;
    try {
      // Dispatch failures can change presentation even without a new observation.
      if (!this.publishPendingTargetChanges(current)) this.refreshDeviceStatus(current);
    } catch (error) {
      this.deps.structuredLog.error({ event: 'plan_post_actuation_status_failed', err: normalizeError(error) });
    }
  }

  evaluateHeadroomForDevice(query: HeadroomCardQuery): HeadroomForDeviceDecision {
    return this.deps.planEngine.evaluateHeadroomForDevice(query);
  }

  syncHeadroomCardState(devices: HeadroomCardDeviceLike[]): void {
    this.deps.planEngine.syncHeadroomCardState(devices);
  }

  syncHeadroomUsageObservation(deviceId: string, usageKw: number): void {
    this.deps.planEngine.syncHeadroomUsageObservation(deviceId, usageKw);
  }

  /**
   * `shouldAbort` / `onAbort` are the serialized-queue TOCTOU guard (R7b P1).
   * This method only ENQUEUES; a caller may have validated a precondition (a
   * sub-home ready-edge's meter-sample revision) BEFORE enqueuing, but the body
   * runs LATER, when the queue drains, and a newer sample can land in between.
   * `shouldAbort` is re-checked at the point of use so a now-stale request drops
   * instead of actuating against an observation it never saw. A zeroed outcome
   * is indistinguishable from an ordinary no-op, so `onAbort` signals the
   * point-of-use abort DISTINCTLY — the ready-edge re-arms its latch on it (a
   * plain no-op must NOT re-arm). Callers passing neither are unaffected.
   */
  async rebuildPlanFromCache(
    trigger: PlanRebuildTrigger,
    options?: PlanRebuildRequestOptions,
  ): Promise<PlanRebuildOutcome> {
    const { detail, sampleGridImportCeiling, shouldAbort, onAbort } = options ?? {};
    const operating = this.deps.readOperatingMode();
    if (!acceptsOperatingModeTrigger(operating, trigger)) {
      return { ...createPlanRebuildOutcome(this.deps.getCapacityDryRun()), gated: true };
    }
    // Hold the first rebuild until the warmup gate releases (snapshot ready
    // or bound elapsed). Awaiting here — before enqueuing — means the gate
    // does not block `enqueuePlanOperation` ordering and, once released,
    // subsequent rebuilds skip straight to the queue with no overhead.
    const gate = this.deps.snapshotWarmupGate;
    if (!gate.isReleased()) {
      const waitStart = Date.now();
      await gate.wait();
      addPerfDuration('plan_rebuild_warmup_wait_ms', Date.now() - waitStart);
      incPerfCounter('plan_rebuild_warmup_waited_total');
    }
    // Teardown releases the gate only so nothing awaiting it dangles. A rebuild
    // that was waiting on it, or asked after, has no snapshot to plan from and
    // an app being torn down: no plan is built.
    if (gate.getReleaseReason() === 'shutdown') {
      return { ...createPlanRebuildOutcome(this.deps.getCapacityDryRun()), gated: true };
    }
    // A closed build gate is a SKIP, not a wait: the trigger that asked for this
    // rebuild (a price update, a settings write, a device change) has no reason
    // to be held open indefinitely, and the sample that opens the gate schedules
    // its own rebuild when it lands. Skipping before enqueuing also keeps a
    // gated home off the plan operation queue entirely.
    if (!operating || !this.canRebuild(operating, trigger)) {
      incPerfCounter('plan_rebuild_gated_total');
      return { ...createPlanRebuildOutcome(this.deps.getCapacityDryRun()), gated: true };
    }
    const enqueuedAt = Date.now();
    this.queuedRebuilds += 1;
    const queueDepth = this.queuedRebuilds;
    incPerfCounter('plan_rebuild_enqueued_total');
    if (this.queuedRebuilds >= 2) {
      incPerfCounter('plan_rebuild_queue_depth_ge_2_total');
    }
    if (this.queuedRebuilds >= 4) {
      incPerfCounter('plan_rebuild_queue_depth_ge_4_total');
    }

    const fallbackOutcome = {
      ...createPlanRebuildOutcome(this.deps.getCapacityDryRun()),
      failed: true,
    };
    return this.enqueuePlanOperation(
      async () => {
        const waitMs = Date.now() - enqueuedAt;
        addPerfDuration('plan_rebuild_queue_wait_ms', waitMs);
        if (waitMs > 0) {
          incPerfCounter('plan_rebuild_queue_waited_total');
        }
        if (shouldAbort?.()) {
          onAbort?.();
          incPerfCounter('plan_rebuild_aborted_stale_total');
          return createPlanRebuildOutcome(this.deps.getCapacityDryRun());
        }
        // A queued request can outlive a meter change or a completed silence pass.
        if (!operating || !this.canRebuild(operating, trigger)) {
          incPerfCounter('plan_rebuild_gated_total');
          return { ...createPlanRebuildOutcome(this.deps.getCapacityDryRun()), gated: true };
        }
        const rebuild = () => performPlanRebuild(
          this.rebuildHost, trigger, detail, waitMs, queueDepth, sampleGridImportCeiling,
        );
        return this.deps.homeId === MAIN_HOME_ID
          ? withHomeOperatingMode(operating, rebuild) : withoutHomeOperatingMode(rebuild);
      },
      'Failed to rebuild plan',
      fallbackOutcome,
      () => {
        this.queuedRebuilds = Math.max(0, this.queuedRebuilds - 1);
      },
    );
  }

  getOperatingMode(): HomeOperatingModeState | null {
    return currentHomeOperatingMode() ?? this.deps.readOperatingMode();
  }

  isOperatingModeDecisionSuperseded(): boolean {
    return isOperatingModeDecisionSuperseded(this.deps.readOperatingMode);
  }

  runTaskLifecycleTick(emitter: { tick(nowMs: number): boolean }, nowMs: number): void {
    const mode = this.deps.readOperatingMode();
    if (!mode) return;
    withHomeOperatingMode(mode, () => {
      if (mode.mode === 'price_only') this.deps.samplePriceOnlyDevices?.(nowMs);
      const hasTasks = emitter.tick(nowMs);
      if (mode.mode === 'price_only' && needsPriceClockRebuild(this.getLatestPlanSnapshot(), hasTasks)) {
        void this.rebuildPlanFromCache('price_task_clock');
      }
    });
  }

  isPriceOnlyControl(): boolean {
    return this.getOperatingMode()?.mode === 'price_only';
  }

  private canRebuild(operating: HomeOperatingModeState, trigger: PlanRebuildTrigger): boolean {
    const active = this.deps.readOperatingMode();
    if (active?.mode !== operating.mode || active.generation !== operating.generation) return false;
    return acceptsOperatingModeTrigger(operating, trigger)
      && (operating.mode === 'price_only' || this.deps.planBuildGate.isOpen());
  }

  private async enqueuePlanOperation<T>(
    operation: () => Promise<T>,
    errorMessage: string,
    fallbackValue: T,
    onFinally?: () => void,
  ): Promise<T> {
    let result = fallbackValue;
    this.planOperationQueue = this.planOperationQueue
      .then(async () => {
        result = await this.withHomeLogContext(operation);
      })
      .catch((error) => {
        this.withHomeLogContext(() => {
          this.deps.structuredLog.error({
            event: 'plan_operation_failed',
            message: errorMessage,
            err: normalizeError(error),
          });
        });
      })
      .finally(() => {
        onFinally?.();
      });

    await this.planOperationQueue;
    return result;
  }

  private withHomeLogContext<T>(operation: () => T): T {
    return runWithContext({ homeId: this.deps.homeId }, operation);
  }

  private updatePlanSnapshot(plan: DevicePlan, changes: PlanChangeSet): void {
    this.tickIdleClassifier(plan);
    const changed = changes.actionChanged || changes.detailChanged || changes.metaChanged;
    if (changed) {
      this.emitPlanUpdated(plan);
      return;
    }
    // No action/detail/meta change, but the overview signature (e.g.
    // measured/expected power, status text) can still move. Capture it; if a
    // transition was recorded, emit `plan_updated` so the open settings-UI
    // activity-log view (which listens for that event) refreshes — otherwise
    // overview-only transitions would record backend-side but never reach the
    // open view.
    this.refreshDeviceStatus(plan);
  }

  // Once per BUILT plan (`updatePlanSnapshot`). The capped-idle window's bounded
  // sample history is sized for the plan cadence; observation-driven status
  // refreshes reuse the last classification instead of sampling again. A
  // pending-target republish is not a build: it is the same plan with the same
  // build-time draw under a new reference, and sampling it would record that
  // draw again as if it were a new reading.
  private tickIdleClassifier(plan: DevicePlan): void {
    // The temperature cluster rides as ONE optional object on the classifier
    // input (mirroring the observer's atomic facet): stamped together for a
    // temperature device, omitted otherwise — no nullable fields synthesized.
    // Idle and unresponsive are judged from measured draw, so only a device with
    // a power reading is classified; one without is never called idle. State and
    // draw come from the plan device, the observation the decision was made
    // from, and the temperature from the observer: this verdict feeds smart-task
    // stall evidence, a decision input, so it reads no executor convergence state.
    const idleInputs = plan.devices
      .filter((device): device is MeteredDevicePlanDevice => isMeteredPlanDevice(device))
      .map((device): IdleClassifierDeviceInput => {
        const temperature = this.deps.observed.getObservedTemperature(device.id);
        return {
          id: device.id,
          name: device.name,
          currentState: device.currentState,
          currentDrawKw: device.currentDrawKw,
          plannedState: device.plannedState,
          ...(temperature.kind === 'observed' ? { temperature: temperature.value } : {}),
        };
      });
    this.idleClassifier.classifyAll(idleInputs, Date.now());
  }

  private emitPlanUpdated(plan: DevicePlan): void {
    const publication = buildOverviewPublication(plan, this.deps, this.idleClassifier);
    if (publication) {
      this.emitOverviewTransitions(publication);
      this.emitPlanUpdatedRealtime(publication.snapshot);
    }
  }

  private emitPlanUpdatedRealtime(snapshot: SettingsUiPlanSnapshot): void {
    // A sub-home capacity bundle (R7b) shares the single settings-UI
    // `plan_updated` channel with the main home; only the main plan drives it.
    // Areas invalidate their scoped read instead of replacing Main's payload.
    const event = this.deps.emitsUiRealtime ? 'plan_updated' : PLAN_STATUS_PUBLISHED_EVENT;
    const payload = this.deps.emitsUiRealtime ? snapshot : { homeId: this.deps.homeId };
    const api = this.deps.homey.api;
    const realtime = api?.realtime;
    if (typeof realtime === 'function') {
      realtime.call(api, event, payload)
        .catch((err: unknown) => this.deps.structuredLog.error({
          event: 'plan_updated_emit_failed',
          realtimeEvent: event,
          err: normalizeError(err),
        }));
    }
  }

  /** Refresh display from live owners while leaving the decision untouched. */
  private refreshDeviceStatus(plan = this.getLatestPlanSnapshot()): boolean {
    if (!plan) return false;
    const publication = buildOverviewPublication(plan, this.deps, this.idleClassifier);
    if (!publication || !this.emitOverviewTransitions(publication)) return false;
    this.emitPlanUpdatedRealtime(publication.snapshot);
    return true;
  }

  // Returns whether presentation changed, independently of logging being enabled.
  private emitOverviewTransitions(publication: OverviewPublication): boolean {
    return this.overviewTransitions.capture(
      publication.snapshot, this.deps.deviceOverviewLogRecorder, describeOverviewDecision(publication),
    );
  }

  updatePelsStatus(plan: DevicePlan, changes?: StatusPlanChanges): number {
    return this.planStatusWriter.update(plan, changes);
  }

  private decoratePlanWithPendingTargetCommands(plan: DevicePlan): DevicePlan {
    return this.deps.planEngine.decoratePlanWithPendingTargetCommands(plan);
  }

}
