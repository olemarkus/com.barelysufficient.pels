import type { MeteredPricePeriod } from '../../../packages/planner-types/src/priceHorizon';
import type { TaskEvaluation } from './taskEvaluation';
import type {
  DeferredObjectivePreparationOrigin, DeferredObjectiveSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import {
  EMPTY_DELIVERY_EVIDENCE, activeDeliveryCause, observeTaskDelivery, resolveTaskDeliveryFacts, restoreEnergyTaskIdle,
} from './deliveryEvidence';
import { restoreTaskNonDelivery } from './taskDeliveryState';
import { reconcileIdleAtDeadline } from './deviceIdleOutcome';
import type {
  TaskDeviceConstraint, TaskDeliveryControl, TaskDeliveryEvidence,
} from '../../../packages/contracts/src/taskDelivery';
import type {
  DeferredObjectiveActivePlansV2,
  DeferredObjectiveActivePlanTrajectory,
  DeferredObjectiveActivePlanV1,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type {
  BudgetOnlyMissRecord,
  DeferredObjectivePlanHistoryRecord,
  DeferredObjectivePlanHistoryV7,
  ResolvedDeferredObjectivePlanHistoryEntry,
} from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import { getDebugEmitter } from '../../logging/logger';
import { DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION } from './planHistorySettings';
import type { DeferredObjectiveDiagnostic } from './diagnosticsBridge';
import type { DeferredObjectiveStallClassificationReader } from './diagnosticTypes';
import { buildEndedEventFromEntry, type DeferredObjectiveEndedBus } from './endedEventBus';
import {
  appendHourlyContribution,
  buildFinalizedAttributionEvent,
} from './planHistoryV4Helpers';
import {
  buildKey,
  finalizeRecord,
  findPlanForRecord,
  type InProgressKey,
  type InProgressRecord,
  isPlannableStatus,
  isSatisfiedStatus,
  lastObservedAtMs,
  mergeRecord,
  refreshRecordCompletion,
  rawHorizonStatus,
  recordNonPlannableTick,
  startRecord,
  toStoredPlanHistoryRecord,
} from './planHistoryInProgressState';
import { randomUUID } from 'node:crypto';
import type { PersistedMeteredDeliveryState } from './planHistoryMeteredState';
import { captureHourStartBooking } from './planHistoryHourStartBookings';
import {
  isSupersededSavedRun, mergeSavedRun, restoreRecordedRun, toPersistedMeteredDeliveryState,
} from './planHistoryMeteredRun';
import { isBudgetOnlyMiss } from './budgetOnlyMiss';
import { samePreparationOrigin } from './activePlanSignature';
import { capPlanHistoryEntries, mergeRecoveredEntries, readUserTaskTrajectory } from './planHistoryEntries';

// The recorder's debug events, on the `deferred_objectives` topic. One
// `deferred_objective_history_finalized` event per observation entry as it
// finalizes carries the resolved miss attribution (cause + the raw plan-time
// confidence / committed-floor / delivery inputs it rested on). This is the
// telemetry that lets us count how many `missed` runs were genuine capacity
// misses versus shaky-estimate / conservative-planning false alarms.
const emitObjectiveDebug = getDebugEmitter('deferred_objectives', 'deferred_objectives');

// If a previously-tracked diagnostic stops appearing for this long while its deadline is still
// in the future, treat the run as abandoned (settings disabled, device removed, evaluator
// dropped to unknown for an extended stretch).
const ABANDON_GRACE_MS = 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

// The last draw booked for a device, and when. In memory only: after a restart
// the first tick re-anchors, so the downtime is never billed.
type DeliveryTick = {
  atMs: number;
  drawKw: number;
};

export type DeferredObjectiveBackfillConfig = {
  deviceId: string;
  deadlineAtMs: number;
  // The task's target in its own unit (`resolveObjectiveTargetValue`).
  targetValue: number;
};

const synthesizeBackfillEntry = (
  config: DeferredObjectiveBackfillConfig,
): DeferredObjectivePlanHistoryRecord => ({
  id: randomUUID(),
  deliveryExplanation: { kind: 'legacy_unrecorded' },
  deviceId: config.deviceId,
  targetValue: config.targetValue,
  deadlineAtMs: config.deadlineAtMs,
  startedAtMs: config.deadlineAtMs,
  finalizedAtMs: config.deadlineAtMs,
  startProgressValue: null,
  finalProgressValue: null,
  initialEnergyNeededKWh: 0,
  outcome: 'abandoned',
  metAtMs: null,
  usedDeadlineReserve: false,
  observedIntervals: [],
  discoveredFrom: 'backfill',
  originalPlan: null,
  finalPlan: null,
});

export type PlanHistoryPersistDeps = {
  // Persisted history reader. Returns null when no payload exists yet
  // (first install / settings purge). Migration from older schemas is done
  // upstream by `normalizeDeferredObjectivePlanHistory`, so the recorder
  // accepts only the current compact v5 envelope.
  load: () => PlanHistoryLoadResult;
  // Persist the snapshot. Return `true` on success, `false` on failure (e.g. the underlying
  // settings.set threw and the host swallowed it). A `false` return keeps the recorder dirty
  // so a later flush retries, and lets callers gate side-effects (like advancing the
  // observation watermark) on real persistence success.
  save: (
    history: DeferredObjectivePlanHistoryV7,
    meteredDeliveryStates: readonly PersistedMeteredDeliveryState[],
  ) => boolean;
  // The recorder publishes actionable endings from observed user tasks.
  endedBus: DeferredObjectiveEndedBus;
  // Native import-price periods overlapping the requested window. Gaps stay
  // absent so delivered energy can be retained without inventing its cost.
  getMeteredPricePeriods: (startMs: number, endMs: number) => MeteredPricePeriod[];
  // Observer evidence for the operational completion verdict.
  getStallClassification: DeferredObjectiveStallClassificationReader;
  getDeviceConstraint: (deviceId: string) => TaskDeviceConstraint;
  getDeliveryControl: (deviceId: string) => TaskDeliveryControl;
  isLiveMeasuredDraw: (deviceId: string) => boolean;
  coversDeliveryInterval?: (deviceId: string, sinceMs: number) => boolean;
  getLiveDrawAt: (deviceId: string, atMs: number) => number | null;
};

export type PlanHistoryLoadResult = {
  snapshot: DeferredObjectivePlanHistoryV7;
  persistenceSafe: boolean;
  meteredDeliveryStates: readonly PersistedMeteredDeliveryState[];
};

export class DeferredObjectivePlanHistoryRecorder {
  private inProgress = new Map<InProgressKey, InProgressRecord>();
  private lastDeliveryTickByDeviceId = new Map<string, DeliveryTick>();
  private restoredMeteredDeliveryByKey = new Map<InProgressKey, PersistedMeteredDeliveryState>();

  private entries: DeferredObjectivePlanHistoryRecord[];

  private dirty = false;

  private persistenceSafe: boolean;

  private restoreDeliveryState(state: PersistedMeteredDeliveryState): void {
    const energyIdle = restoreEnergyTaskIdle(state.deliveryEvidence.energyIdle);
    const deliveryEvidence: TaskDeliveryEvidence = {
      explanation: state.deliveryEvidence.explanation,
      nonDelivery: restoreTaskNonDelivery(state.deliveryEvidence.nonDelivery),
      ...(energyIdle ? { energyIdle } : {}),
    };
    this.restoredMeteredDeliveryByKey.set(buildKey(state.deviceId, state.deadlineAtMs), { ...state, deliveryEvidence });
  }

  constructor(private readonly deps: PlanHistoryPersistDeps) {
    const loaded = deps.load();
    this.entries = loaded.snapshot.entries.slice();
    this.persistenceSafe = loaded.persistenceSafe;
    for (const state of loaded.meteredDeliveryStates) {
      // A superseded saved run is dropped; the next save deletes its row.
      if (isSupersededSavedRun(state, this.entries)) this.dirty = true;
      else this.restoreDeliveryState(state);
    }
    this.trimEntries();
  }

  // Live trajectory for an in-flight run, stitched into the active-plans UI
  // payload (`activePlansUiView.ts`) so the
  // smart-tasks widget can draw planned-vs-actual progress while the run is
  // open. Reads the in-memory in-progress record without mutating it
  // (`drainProgressSamples` copies + sorts the sample map). Returns null when no
  // run is open for the device; a device has at most one open run (one objective
  // per device), so the first matching record wins.
  getInProgressTrajectory(deviceId: string): DeferredObjectiveActivePlanTrajectory | null {
    return readUserTaskTrajectory(this.inProgress.values(), deviceId);
  }

  isReservationSuppressed = (
    deviceId: string, deadlineAtMs: number, origin?: DeferredObjectivePreparationOrigin,
  ): boolean =>
    this.getDeliveryEvidence(deviceId, deadlineAtMs, origin).nonDelivery.kind === 'confirmed';

  getDeliveryEvidence = (
    deviceId: string, deadlineAtMs: number, origin?: DeferredObjectivePreparationOrigin,
  ): TaskDeliveryEvidence => {
    const key = buildKey(deviceId, deadlineAtMs);
    const record = this.inProgress.get(key) ?? this.restoredMeteredDeliveryByKey.get(key);
    return record && samePreparationOrigin(record.preparation, origin)
      ? record.deliveryEvidence : EMPTY_DELIVERY_EVIDENCE;
  };

  observe(
    diagnostics: readonly DeferredObjectiveDiagnostic[],
    nowMs: number,
    activePlans: DeferredObjectiveActivePlansV2,
  ): void {
    const seenKeys = new Set<InProgressKey>();
    for (const diag of diagnostics) {
      if (diag.deadlineAtMs === null) continue;
      const key = buildKey(diag.evaluation.deviceId, diag.evaluation.deadlineAtMs);
      seenKeys.add(key);
      const previous = this.inProgress.get(key);
      const previousAtMs = previous && samePreparationOrigin(previous.preparation, diag.preparation)
        ? lastObservedAtMs(previous) : nowMs;
      this.observeDiagnostic(diag, key, nowMs, activePlans);
      this.observeDeliveryEvidence(diag, key, nowMs, previousAtMs);
    }
    for (const diag of diagnostics) this.recordDeliveryTick(diag, nowMs);
    this.finalizeStaleRecords(seenKeys, nowMs);
  }

  private observeDeliveryEvidence(
    diag: DeferredObjectiveDiagnostic, key: InProgressKey, nowMs: number, previousAtMs: number,
  ): void {
    const record = this.inProgress.get(key);
      if (record) {
        const facts = resolveTaskDeliveryFacts(diag, this.deps.getDeliveryControl(diag.deviceId),
          this.deps.isLiveMeasuredDraw(diag.deviceId), this.deps.getDeviceConstraint(diag.deviceId), nowMs);
        const elapsedMs = nowMs - previousAtMs;
        const deliveryEvidence = observeTaskDelivery(record.deliveryEvidence, facts, nowMs, elapsedMs);
        // The latch keeps a task at risk while the tick's blocker names PELS's
        // own hold, so its changes are logged beside the blocker's.
        if (activeDeliveryCause(record.deliveryEvidence) !== activeDeliveryCause(deliveryEvidence)
          || record.deliveryEvidence.nonDelivery.kind !== deliveryEvidence.nonDelivery.kind) {
          emitObjectiveDebug({ event: 'smart_task_delivery_blocker_changed', deviceId: diag.deviceId,
            deadlineAtMs: diag.deadlineAtMs, before: activeDeliveryCause(record.deliveryEvidence),
            after: activeDeliveryCause(deliveryEvidence), nonDelivery: deliveryEvidence.nonDelivery.kind, facts });
        }
        this.inProgress.set(key, { ...record, deliveryEvidence });
        this.dirty = true;
      }
  }

  private emitCompletionChange(
    previous: InProgressRecord, current: InProgressRecord, evaluation: TaskEvaluation,
  ): void {
    if (previous.satisfied === current.satisfied) return;
    emitObjectiveDebug({
      event: current.satisfied ? 'smart_task_completion_accepted' : 'smart_task_completion_reopened',
      deviceId: evaluation.deviceId,
      currentValue: evaluation.progress.kind === 'known' ? evaluation.progress.value : null,
      targetValue: evaluation.requestedTarget,
      completion: evaluation.completion.kind,
      evidence: this.deps.getStallClassification(evaluation.deviceId),
    });
  }

  private observeDiagnostic(
    diag: DeferredObjectiveDiagnostic,
    key: InProgressKey,
    nowMs: number,
    activePlans: DeferredObjectiveActivePlansV2,
  ): void {
    const existing = this.inProgress.get(key);
    const plan = findPlanForRecord(activePlans, {
      deviceId: diag.evaluation.deviceId, deadlineAtMs: diag.evaluation.deadlineAtMs,
      preparation: diag.preparation,
    });
    if (existing && samePreparationOrigin(existing.preparation, diag.preparation)) {
      const horizonStatus = rawHorizonStatus(diag);
      const plannable = isPlannableStatus(horizonStatus) || isSatisfiedStatus(horizonStatus);
      // Plannable diagnostics roll forward progress + planning flags. Unknown/invalid still
      // count as observation ("PELS was watching"). If an already-met run later reports
      // trustworthy below-target progress, clear the live met marker; otherwise preserve
      // the last trustworthy progress.
      const current = plannable
        ? mergeRecord(existing, diag, nowMs, plan)
        : recordNonPlannableTick(existing, diag, nowMs, plan);
      this.emitCompletionChange(existing, current, diag.evaluation);
      this.storeWithHourStartBooking(key, current, plan, nowMs);
      return;
    }
    if (existing) {
      this.bookHeldDraw(existing.deviceId, nowMs, key);
      const reason = existing.deadlineAtMs <= nowMs ? 'deadline_passed' : 'replaced';
      this.finalizeInProgress(key, this.inProgress.get(key) ?? existing, nowMs, reason);
    }
    const restored = this.findRestoredRun(diag, key, nowMs);
    // Begin tracking on first sight of a future-dated deadline, regardless of status. The
    // deadline event is the recorded thing; observation quality is captured separately via
    // observedIntervals + progress nullability. A stale deadline starts no new record, but a
    // restored metered run must be reconstructed and finalized so its saved delivery survives.
    if (diag.evaluation.deadlineAtMs <= nowMs) {
      if (restored === undefined) return;
      const recovered = startRecord(diag, nowMs, plan);
      if (recovered === null) return;
      this.pushObservedEntry(finalizeRecord(
        mergeSavedRun(recovered, restored, diag.evaluation),
        nowMs,
        'deadline_passed',
      ));
      this.restoredMeteredDeliveryByKey.delete(key);
      return;
    }
    let next = startRecord(diag, nowMs, plan);
    if (!next) return;
    if (restored !== undefined) {
      next = mergeSavedRun(next, restored, diag.evaluation);
    }
    // The evaluator excludes prior-task thermal evidence until this exact
    // obligation has been observed. History consumes that resolved completion.
    // The hour-start capture runs after the restore so a restart inside an
    // hour the run already recorded keeps that hour's saved booking.
    this.storeWithHourStartBooking(key, next, plan, nowMs);
    this.restoredMeteredDeliveryByKey.delete(key);
  }

  private findRestoredRun(
    diag: DeferredObjectiveDiagnostic, key: InProgressKey, nowMs: number,
  ): PersistedMeteredDeliveryState | undefined {
    const saved = this.restoredMeteredDeliveryByKey.get(key);
    if (saved === undefined || samePreparationOrigin(saved.preparation, diag.preparation)) return saved;
    this.finalizeReplacedSavedRun(saved, nowMs);
    this.restoredMeteredDeliveryByKey.delete(key);
    return undefined;
  }

  private finalizeReplacedSavedRun(saved: PersistedMeteredDeliveryState, nowMs: number): void {
    const completed = restoreRecordedRun(saved);
    if (completed !== null) {
      const reason = saved.deadlineAtMs <= nowMs ? 'deadline_passed' : 'replaced';
      this.pushObservedEntry(finalizeRecord(completed, nowMs, reason));
    }
    this.dirty = true;
  }

  // Store a run's record after recording the current hour's booking. A newly
  // recorded hour is in-progress state to save, so it marks the recorder dirty
  // itself rather than relying on the delivery tick to.
  private storeWithHourStartBooking(
    key: InProgressKey, record: InProgressRecord, plan: DeferredObjectiveActivePlanV1 | undefined, nowMs: number,
  ): void {
    const captured = captureHourStartBooking(record, plan, nowMs, this.deps.getMeteredPricePeriods(nowMs, nowMs + 1));
    if (captured !== record) this.dirty = true;
    this.inProgress.set(key, captured);
  }

  /**
   * Synthesize history entries for one-shot deadlines that elapsed while no plannable
   * observation was possible (e.g. PELS was off, or the diagnostic stream never produced an
   * entry for this objective). Each config carries a single absolute `deadlineAtMs`; we
   * include it only when it lies in the (fromMs, toMs] window and no entry already records
   * the same `(deviceId, deadlineAtMs)` key.
   */
  backfillFromConfig(
    configs: readonly DeferredObjectiveBackfillConfig[],
    fromMs: number,
    toMs: number,
  ): void {
    if (configs.length === 0 || toMs <= fromMs) return;
    const existingKeys = new Set<InProgressKey>(
      this.getUserHistoryEntries().map((entry) => buildKey(entry.deviceId, entry.deadlineAtMs)),
    );
    for (const config of configs) {
      if (config.deadlineAtMs <= fromMs || config.deadlineAtMs > toMs) continue;
      const key = buildKey(config.deviceId, config.deadlineAtMs);
      if (existingKeys.has(key)) continue;
      const restored = this.restoredMeteredDeliveryByKey.get(key);
      if (restored !== undefined && restored.preparation === undefined) continue;
      existingKeys.add(key);
      this.pushRecord(synthesizeBackfillEntry(config));
    }
  }

  /** Exact observed obligation, independent of whether allocation was possible. */
  hasObservedTask(deviceId: string, objective: DeferredObjectiveSettingsEntry): boolean {
    const key = buildKey(deviceId, objective.deadlineAtMs);
    const current = this.inProgress.get(key);
    const restored = this.restoredMeteredDeliveryByKey.get(key);
    const observed = current ?? restored?.completion;
    const preparation = current === undefined ? restored?.preparation : current.preparation;
    return observed !== undefined && observed.objectiveKind === objective.kind
      && observed.targetValue === resolveObjectiveTargetValue(objective)
      && samePreparationOrigin(preparation, objective.preparation);
  }

  private restoreCompletedRunsForFinalization(deviceId: string, deadlineThroughMs: number): void {
    for (const [key, state] of this.restoredMeteredDeliveryByKey) {
      if (state.deviceId !== deviceId || state.deadlineAtMs > deadlineThroughMs) continue;
      const record = restoreRecordedRun(state);
      if (record === null) continue;
      this.restoredMeteredDeliveryByKey.delete(key);
      this.inProgress.set(key, record);
    }
  }

  /**
   * Finalize any in-progress run for this device because the user changed or cleared the
   * objective. A still-satisfied run records `met`; otherwise `'replaced'` is for a new
   * deadline / target and `'abandoned'` for an explicit clear. Without this signal the recorder would wait the
   * full `ABANDON_GRACE_MS` before declaring the run abandoned, and a user-initiated swap
   * would be misreported as `'abandoned'` instead of `'replaced'`.
   *
   * History splits target / deadline changes into separate runs with stable obligations.
   * Writers supply the old task's pre-write evaluation before seeding the replacement
   * active plan, so a between-tick regression clears cached completion before finalizing.
   */
  finalizeForUserChange(
    deviceId: string, nowMs: number, reason: 'replaced' | 'abandoned', evaluation?: TaskEvaluation,
  ): void {
    this.bookHeldDraw(deviceId, nowMs);
    this.restoreCompletedRunsForFinalization(deviceId, Number.POSITIVE_INFINITY);
    for (const [key, record] of this.inProgress) {
      if (record.deviceId !== deviceId) continue;
      if (record.deadlineAtMs <= nowMs) {
        this.finalizeInProgress(key, record, nowMs, 'deadline_passed');
        continue;
      }
      // A prior run can survive an unreadable settings clear until the grace sweep.
      // The new reading belongs only to the obligation captured before this write.
      const matchesEvaluation = evaluation !== undefined && record.deadlineAtMs === evaluation.deadlineAtMs
        && record.targetValue === evaluation.requestedTarget;
      const current = matchesEvaluation ? refreshRecordCompletion(record, evaluation, nowMs) : record;
      if (matchesEvaluation) this.emitCompletionChange(record, current, evaluation);
      this.finalizeInProgress(key, current, nowMs, reason);
    }
  }

  /**
   * Finalize any in-progress run for this device whose deadline has already elapsed,
   * synchronously, with reason `'deadline_passed'`. Counterpart to `finalizeForUserChange`
   * for the at-or-after-deadline branch of `applyDeferredObjectiveChange`: when the user
   * creates the next task at the moment the prior deadline lands (e.g. a "When deadline
   * reached" → "Set deadline" Flow chain), the prior run should land as
   * `'deadline_passed'` (→ met/missed) immediately rather than wait for the next plan
   * cycle's `finalizeStaleRecords` sweep — that wait would silently drop the entry if
   * PELS restarts in the interval, and in `power_source = flow` mode the next sweep can
   * be hours away.
   *
   * Records whose deadline is still in the future are left untouched (caller is expected
   * to gate on that, but the guard is here too as a safety net).
   */
  finalizeElapsedDeadline(deviceId: string, nowMs: number): void {
    this.bookHeldDraw(deviceId, nowMs);
    this.restoreCompletedRunsForFinalization(deviceId, nowMs);
    for (const [key, record] of this.inProgress) {
      if (record.deviceId !== deviceId) continue;
      if (record.deadlineAtMs > nowMs) continue;
      this.finalizeInProgress(key, record, nowMs, 'deadline_passed');
    }
  }

  /**
   * Book each device's draw over this recorder's own tick clock. A watt reading
   * is a level that holds until the next report replaces it, so the draw seen
   * on the previous tick is what ran between that tick and this one — however
   * long the gap. A tick where the device is missing from the device list books
   * up to that tick and nothing after it: the device left the plan (unmanaged,
   * moved to a sub-home, deleted, no power reading), so its last draw is not a
   * reading of what it drew since. It re-anchors on the tick it returns.
   */
  private recordDeliveryTick(diag: DeferredObjectiveDiagnostic, nowMs: number): void {
    this.bookHeldDraw(diag.deviceId, nowMs);
    if (diag.currentDrawKw === null) {
      this.lastDeliveryTickByDeviceId.delete(diag.deviceId);
    } else {
      this.lastDeliveryTickByDeviceId.set(diag.deviceId, { atMs: nowMs, drawKw: diag.currentDrawKw });
    }
  }

  // A replacement can land between ticks. The prior draw holds until the
  // replacement, capped at each run's deadline.
  private bookHeldDraw(deviceId: string, nowMs: number, runKey?: InProgressKey): void {
    const previous = this.lastDeliveryTickByDeviceId.get(deviceId);
    if (previous && this.deps.coversDeliveryInterval?.(deviceId, previous.atMs) !== false) {
      this.bookDelivery(deviceId, previous, nowMs, runKey);
    }
  }

  private bookDelivery(deviceId: string, from: DeliveryTick, toMs: number, runKey?: InProgressKey): void {
    for (const [key, record] of this.inProgress) {
      if (record.deviceId !== deviceId || (runKey !== undefined && key !== runKey)) continue;
      const startMs = Math.max(from.atMs, record.startedAtMs);
      const endMs = Math.min(toMs, record.deadlineAtMs);
      if (endMs <= startMs) continue;
      this.inProgress.set(key, this.integrateMeteredDelivery(record, startMs, endMs, from.drawKw));
      this.dirty = true;
    }
  }

  private integrateMeteredDelivery(
    record: InProgressRecord,
    startMs: number,
    endMs: number,
    currentDrawKw: number,
  ): InProgressRecord {
    let cursorMs = startMs;
    const deliveredKWh = record.deliveredKWh + currentDrawKw * ((endMs - startMs) / ONE_HOUR_MS);
    let totalCost = record.totalCost;
    let costDisplay = record.costDisplay;
    let hourlyContributions = record.hourlyContributions;
    let deliveryPriceComplete = record.deliveryPriceComplete;
    for (const price of this.deps.getMeteredPricePeriods(startMs, endMs)) {
      const sliceStartMs = Math.max(startMs, cursorMs, price.startMs);
      const sliceEndMs = Math.min(endMs, price.endMs);
      if (sliceEndMs <= sliceStartMs) continue;
      if (sliceStartMs > cursorMs && currentDrawKw > 0) deliveryPriceComplete = false;
      const sliceDeliveredKWh = currentDrawKw * ((sliceEndMs - sliceStartMs) / ONE_HOUR_MS);
      totalCost += sliceDeliveredKWh * price.priceValue;
      costDisplay ??= price.costDisplay;
      hourlyContributions = appendHourlyContribution(hourlyContributions, {
        atMs: price.startMs,
        endsAtMs: price.endMs,
        deliveredKWh: sliceDeliveredKWh,
        priceValue: price.priceValue,
        tone: price.tone,
      });
      cursorMs = sliceEndMs;
    }
    if (cursorMs < endMs && currentDrawKw > 0) deliveryPriceComplete = false;
    return {
      ...record,
      hasDeliveryContribution: true,
      deliveredKWh,
      totalCost,
      costDisplay,
      hourlyContributions,
      deliveryPriceComplete,
    };
  }

  private finalizeStaleRecords(seenKeys: ReadonlySet<InProgressKey>, nowMs: number): void {
    for (const [key, record] of this.inProgress) {
      if (record.deadlineAtMs <= nowMs) {
        this.finalizeInProgress(key, record, nowMs, 'deadline_passed');
        continue;
      }
      if (seenKeys.has(key)) continue;
      // Diagnostic stopped appearing while deadline is still future. Wait for the grace
      // window before declaring the run abandoned, in case the device briefly drops out and
      // recovers.
      if (nowMs - lastObservedAtMs(record) >= ABANDON_GRACE_MS) {
        this.finalizeInProgress(key, record, nowMs, 'abandoned');
      }
    }
  }

  private finalizeInProgress(
    key: InProgressKey,
    record: InProgressRecord,
    nowMs: number,
    reason: 'deadline_passed' | 'replaced' | 'abandoned',
  ): void {
    const finalRecord = reason === 'deadline_passed'
      ? reconcileIdleAtDeadline(record, lastObservedAtMs(record), this.deps.getLiveDrawAt)
      : record;
    this.pushObservedEntry(finalizeRecord(finalRecord, nowMs, reason));
    this.inProgress.delete(key);
  }

  // A run the recorder observed finalizes as a full entry: it has an
  // attribution to emit and an ending to announce.
  private pushObservedEntry(entry: ResolvedDeferredObjectivePlanHistoryEntry): void {
    this.pushRecord(toStoredPlanHistoryRecord(entry));
    this.emitFinalizedAttribution(entry);
    const endedEvent = buildEndedEventFromEntry(entry);
    if (endedEvent !== null) {
      this.deps.endedBus.publish(endedEvent);
    }
  }

  // A back-filled run is born compact and announces nothing.
  private pushRecord(record: DeferredObjectivePlanHistoryRecord): void {
    this.entries.push(record);
    this.trimEntries();
    this.dirty = true;
  }

  // Emit the per-run miss attribution as the entry finalizes. Backfill entries
  // are skipped: they carry no observed plan/delivery, so the attribution would
  // be `unknown` with null inputs — noise. Emitting on every outcome (not just
  // `missed`) is deliberate: the met/missed ratio against the same confidence /
  // floor inputs is what quantifies the false-alarm rate. The attribution reads
  // only the persisted entry, so this log and the history-detail "Why" line
  // resolve the same cause by construction.
  private emitFinalizedAttribution(entry: ResolvedDeferredObjectivePlanHistoryEntry): void {
    if (entry.discoveredFrom !== 'observation') return;
    emitObjectiveDebug(buildFinalizedAttributionEvent(entry));
  }

  private trimEntries(): void {
    this.entries = capPlanHistoryEntries(this.entries);
  }

  flushIfDirty(): boolean {
    this.recoverHistoryIfAvailable();
    if (!this.dirty || !this.persistenceSafe) return false;
    const persisted = this.deps.save({
      version: DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION,
      entries: this.entries.slice(),
    }, this.buildMeteredDeliverySnapshot());
    if (!persisted) return false;
    this.dirty = false;
    return true;
  }

  isDirty(): boolean {
    return this.dirty;
  }

  getHistorySnapshot(): DeferredObjectivePlanHistoryV7 {
    return {
      version: DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION,
      entries: this.entries.slice(),
    };
  }

  getUserHistoryEntries(): DeferredObjectivePlanHistoryRecord[] {
    return this.entries.filter((entry) => entry.preparation === undefined);
  }

  // Finalized runs that missed their deadline because of the daily budget
  // alone (`budgetOnlyMiss.ts`). The daily-budget correction reads these as
  // budget damage; the recorder answers because it owns the delivery evidence.
  getBudgetOnlyMisses(): BudgetOnlyMissRecord[] {
    return this.entries.filter(isBudgetOnlyMiss);
  }

  private recoverHistoryIfAvailable(): void {
    if (this.persistenceSafe) return;
    const recovered = this.deps.load();
    if (!recovered.persistenceSafe) return;
    this.entries = mergeRecoveredEntries(recovered.snapshot.entries, this.entries);
    for (const state of recovered.meteredDeliveryStates) {
      if (isSupersededSavedRun(state, this.entries)) { this.dirty = true; continue; }
      const key = buildKey(state.deviceId, state.deadlineAtMs);
      const active = this.inProgress.get(key);
      if (active === undefined) {
        this.restoreDeliveryState(state);
      } else if (samePreparationOrigin(active.preparation, state.preparation)) {
        this.inProgress.set(key, mergeSavedRun(active, state, null));
      } else {
        this.finalizeReplacedSavedRun(state, active.startedAtMs);
      }
    }
    this.trimEntries();
    this.persistenceSafe = true;
  }

  private buildMeteredDeliverySnapshot(): PersistedMeteredDeliveryState[] {
    const restored = [...this.restoredMeteredDeliveryByKey.values()];
    const active = [...this.inProgress.values()].map(toPersistedMeteredDeliveryState);
    return [...restored, ...active];
  }
}
