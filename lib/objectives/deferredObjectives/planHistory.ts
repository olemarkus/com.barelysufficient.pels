import type { MeteredPricePeriod } from '../../../packages/planner-types/src/priceHorizon';
import type { TaskEvaluation } from './taskEvaluation';
import {
  createPlanHistoryObservation, type PlanHistoryObservation, type PlanHistoryWatermarkStore,
} from './planHistoryObservation';
import type { DeferredObjectiveRosterRead } from './objectiveStore';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { RecordedDevicePlans } from './deviceCommitment';
import type { StoredObjectiveEntry } from './goalIdentity';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import { reconcileIdleAtDeadline } from './deviceIdleOutcome';
import type { TaskDeliveryTracker } from './taskDeliveryTracker';
import { clipDeviceDelivery, type DeviceDelivery, type DeviceDeliveryIntervals } from './deviceDelivery';
import type {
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
import {
  buildEndedEventFromEntry, type DeferredObjectiveEndedBus, type DeferredObjectiveEndedEvent,
} from './endedEventBus';
import { buildFinalizedAttributionEvent } from './planHistoryV4Helpers';
import {
  finalizeRecord,
  findPlanForRecord,
  type InProgressKey,
  type InProgressRecord,
  isPlannableStatus,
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
  integrateMeteredDelivery, isSupersededSavedRun, mergeSavedRun, restoreRecordedRun, toPersistedMeteredDeliveryState,
} from './planHistoryMeteredRun';
import { isBudgetOnlyMiss } from './budgetOnlyMiss';
import { samePreparationOrigin } from './activePlanSignature';
import {
  capPlanHistoryEntries, joinResumedHistory, mergeHistoryDelivery, mergeRecoveredEntries, precedesResumption,
  readUserTaskTrajectory, sameHistoryRun,
} from './planHistoryEntries';
import { goalRunFor, historyKey, matchesEndingGoal, type GoalRun, type RunScope } from './goalRun';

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

export type DeferredObjectiveBackfillConfig = RunScope & {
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
  ...(config.run && { run: config.run, objectiveKind: config.run.objectiveKind }),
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
  deliveryEvidence: TaskDeliveryTracker;
  heldDelivery: DeviceDelivery['heldInterval'];
  getLiveDrawAt: (deviceId: string, atMs: number) => number | null;
  offlineRecovery: {
    watermarkStore: PlanHistoryWatermarkStore;
    readFreshRoster: () => DeferredObjectiveRosterRead;
    bootAtMs: number;
  };
};

export type PlanHistoryLoadResult = {
  snapshot: DeferredObjectivePlanHistoryV7;
  persistenceSafe: boolean;
  meteredDeliveryStates: readonly PersistedMeteredDeliveryState[];
};

type RecordedEnding = Readonly<{
  entry: ResolvedDeferredObjectivePlanHistoryEntry & RunScope;
  event: DeferredObjectiveEndedEvent | null;
}>;

export class DeferredObjectivePlanHistoryRecorder {
  private inProgress = new Map<InProgressKey, InProgressRecord>();
  private restoredMeteredDeliveryByKey = new Map<InProgressKey, PersistedMeteredDeliveryState>();

  private entries: (DeferredObjectivePlanHistoryRecord & RunScope)[];

  private pendingEndings: RecordedEnding[] = [];

  private dirty = false;

  private persistenceSafe: boolean;

  private readonly observation: PlanHistoryObservation;

  private restoreDeliveryState(state: PersistedMeteredDeliveryState): void {
    const deliveryEvidence = this.deps.deliveryEvidence.restore(state, state.deliveryEvidence);
    this.restoredMeteredDeliveryByKey.set(historyKey(state), { ...state, deliveryEvidence });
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
    const recovery = deps.offlineRecovery;
    this.observation = createPlanHistoryObservation(
      this, recovery.watermarkStore, recovery.readFreshRoster, recovery.bootAtMs,
    );
  }

  observeTick(...args: Parameters<DeferredObjectivePlanHistoryRecorder['observe']>): void {
    this.observation.observe(...args);
  }

  canFinalizeDeadline(deadlineAtMs: number): boolean {
    return this.observation.canFinalizeDeadline(deadlineAtMs);
  }

  finish(nowMs: number): void {
    this.observation.finish(nowMs);
  }

  // Live trajectory for an in-flight run, stitched into the active-plans UI
  // payload (`activePlansUiView.ts`) so the
  // smart-tasks widget can draw planned-vs-actual progress while the run is
  // open. Reads the in-memory in-progress record without mutating it
  // (`drainProgressSamples` copies + sorts the sample map). Returns null when no
  // run is open for this user goal.
  getInProgressTrajectory(deviceId: string, run?: GoalRun): DeferredObjectiveActivePlanTrajectory | null {
    return readUserTaskTrajectory(this.inProgress.values(), deviceId, run);
  }

  observe(
    diagnostics: readonly DeferredObjectiveDiagnostic[],
    nowMs: number,
    activePlans: RecordedDevicePlans,
    intervals: DeviceDeliveryIntervals,
  ): void {
    this.bookDelivery(intervals);
    const seenKeys = new Set<InProgressKey>();
    for (const diag of diagnostics) {
      const key = historyKey(diag);
      seenKeys.add(key);
      this.observeDiagnostic(diag, key, nowMs, activePlans);
      const record = this.inProgress.get(key);
      if (record) {
        record.deliveryEvidence = this.deps.deliveryEvidence.getDeliveryEvidence(
          diag.deviceId, diag.deadlineAtMs, diag.preparation,
        );
        this.dirty = true;
      }
    }
    this.finalizeStaleRecords(seenKeys, nowMs);
  }

  private emitCompletionChange(
    previous: InProgressRecord, current: InProgressRecord, evaluation: TaskEvaluation,
  ): void {
    if (previous.satisfied === current.satisfied) return;
    const { completion } = evaluation;
    emitObjectiveDebug({
      event: current.satisfied ? 'smart_task_completion_accepted' : 'smart_task_completion_reopened',
      deviceId: evaluation.deviceId,
      currentValue: evaluation.progress.kind === 'known' ? evaluation.progress.value : null,
      targetValue: evaluation.requestedTarget,
      completion: evaluation.completion.kind,
      ...(completion.kind === 'accepted_near_target' ? { evidence: completion.evidence } : {}),
    });
  }

  private observeDiagnostic(
    diag: DeferredObjectiveDiagnostic,
    key: InProgressKey,
    nowMs: number,
    activePlans: RecordedDevicePlans,
  ): void {
    const existing = this.inProgress.get(key);
    const plan = findPlanForRecord(activePlans, diag);
    if (existing && samePreparationOrigin(existing.preparation, diag.preparation)) {
      const horizonStatus = rawHorizonStatus(diag);
      const plannable = isPlannableStatus(horizonStatus);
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
      this.restoredMeteredDeliveryByKey.delete(key);
      this.pushObservedEntry(finalizeRecord(
        mergeSavedRun(recovered, restored, diag.evaluation),
        nowMs,
        'deadline_passed',
      ));
      return;
    }
    let next = startRecord(diag, nowMs, plan);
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
    this.restoredMeteredDeliveryByKey.delete(key);
    this.finalizeReplacedSavedRun(saved, nowMs);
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
      this.entries.filter((entry) => !entry.preparation).map(historyKey),
    );
    for (const config of configs) {
      if (config.deadlineAtMs <= fromMs || config.deadlineAtMs > toMs) continue;
      const key = historyKey(config);
      if (existingKeys.has(key)) continue;
      const restored = this.restoredMeteredDeliveryByKey.get(key);
      if (restored !== undefined && restored.preparation === undefined) continue;
      existingKeys.add(key);
      this.pushRecord(synthesizeBackfillEntry(config));
    }
  }

  /** Exact observed obligation, independent of whether allocation was possible. */
  hasObservedTask(deviceId: string, objective: DeferredObjectiveSettingsEntry): boolean {
    const key = historyKey({ deviceId, deadlineAtMs: objective.deadlineAtMs, run: goalRunFor(objective) });
    const current = this.inProgress.get(key);
    const restored = this.restoredMeteredDeliveryByKey.get(key);
    const observed = current ?? restored?.completion;
    const preparation = current === undefined ? restored?.preparation : current.preparation;
    return observed !== undefined && observed.objectiveKind === objective.kind
      && observed.targetValue === resolveObjectiveTargetValue(objective)
      && samePreparationOrigin(preparation, objective.preparation);
  }

  private restoreRunsForFinalization(
    deviceId: string, deadlineThroughMs: number, endingGoal?: StoredObjectiveEntry,
  ): void {
    for (const [key, state] of this.restoredMeteredDeliveryByKey) {
      if (state.deviceId !== deviceId || state.deadlineAtMs > deadlineThroughMs) continue;
      if (!matchesEndingGoal(state, endingGoal)) continue;
      const matchingGoal = endingGoal?.deadlineAtMs === state.deadlineAtMs
        && samePreparationOrigin(endingGoal.preparation, state.preparation)
        && (endingGoal.goalIdentity === undefined || state.startedAtMs >= endingGoal.goalIdentity.startsAtMs)
        ? { objectiveKind: endingGoal.kind, targetValue: resolveObjectiveTargetValue(endingGoal) } : undefined;
      const record = restoreRecordedRun(state, matchingGoal);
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
    endingGoal?: StoredObjectiveEntry,
  ): void {
    this.restoreRunsForFinalization(deviceId, Number.POSITIVE_INFINITY, endingGoal);
    this.bookHeldDraw(deviceId, nowMs, endingGoal);
    for (const [key, record] of this.inProgress) {
      if (record.deviceId !== deviceId) continue;
      if (!matchesEndingGoal(record, endingGoal)) continue;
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
  finalizeElapsedDeadline(
    deviceId: string, nowMs: number, endingGoal?: StoredObjectiveEntry,
  ): void {
    this.restoreRunsForFinalization(deviceId, nowMs, endingGoal);
    this.bookHeldDraw(deviceId, nowMs, endingGoal, nowMs);
    for (const [key, record] of this.inProgress) {
      if (record.deviceId !== deviceId) continue;
      if (!matchesEndingGoal(record, endingGoal)) continue;
      if (record.deadlineAtMs > nowMs) continue;
      this.finalizeInProgress(key, record, nowMs, 'deadline_passed');
    }
    if (endingGoal?.enabled && endingGoal.preparation === undefined) {
      this.backfillFromConfig([{
        deviceId,
        deadlineAtMs: endingGoal.deadlineAtMs,
        targetValue: resolveObjectiveTargetValue(endingGoal),
        run: goalRunFor(endingGoal),
      }], Number.NEGATIVE_INFINITY, nowMs);
    }
  }

  private bookHeldDraw(
    deviceId: string, nowMs: number, endingGoal?: StoredObjectiveEntry, throughMs = Number.POSITIVE_INFINITY,
  ): void {
    const interval = this.deps.heldDelivery(deviceId, nowMs);
    if (interval) this.bookDelivery(new Map([[deviceId, interval]]), throughMs, endingGoal);
  }

  private bookDelivery(
    intervals: DeviceDeliveryIntervals, throughMs = Number.POSITIVE_INFINITY, endingGoal?: StoredObjectiveEntry,
  ): void {
    for (const [key, record] of this.inProgress) {
      if (record.deadlineAtMs > throughMs || !matchesEndingGoal(record, endingGoal)) continue;
      const interval = intervals.get(record.deviceId);
      if (!interval) continue;
      const clipped = clipDeviceDelivery(interval, { startsAtMs: record.startedAtMs, endsAtMs: record.deadlineAtMs });
      if (!clipped) continue;
      const prices = this.deps.getMeteredPricePeriods(clipped.startsAtMs, clipped.endsAtMs);
      this.inProgress.set(key, integrateMeteredDelivery(
        record, clipped.startsAtMs, clipped.endsAtMs, clipped.drawKw, prices,
      ));
      this.dirty = true;
    }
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
    this.inProgress.delete(key);
    this.pushObservedEntry(finalizeRecord(finalRecord, nowMs, reason));
  }

  // A run the recorder observed finalizes as a full entry: it has an
  // attribution to emit and an ending to announce.
  private pushObservedEntry(entry: ResolvedDeferredObjectivePlanHistoryEntry & RunScope): void {
    const existing = entry.run && this.entries.find((held) => held.run && sameHistoryRun(held, entry));
    const prior = existing?.discoveredFrom === 'observation' ? existing : undefined;
    if (prior && !precedesResumption(prior, entry)) return;
    if (existing) this.entries = this.entries.filter((held) => held !== existing);
    const stored = toStoredPlanHistoryRecord(entry);
    this.pushRecord(prior ? joinResumedHistory(prior, stored) : stored);
    const ending: RecordedEnding = { entry, event: buildEndedEventFromEntry(entry) };
    if (entry.run && !this.persistenceSafe) this.pendingEndings.push(ending);
    else this.announceEnding(ending);
  }

  private announceEnding({ entry, event }: RecordedEnding): void {
    this.emitFinalizedAttribution(entry);
    if (event !== null) {
      this.deps.endedBus.publish(event);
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
    return this.entries.filter((entry) => entry.preparation === undefined).map(({ run: _internal, ...entry }) => entry);
  }

  // Finalized runs that missed their deadline because of the daily budget
  // alone (`budgetOnlyMiss.ts`). The daily-budget correction reads these as
  // budget damage; the recorder answers because it owns the finalized outcomes.
  getBudgetOnlyMisses(): BudgetOnlyMissRecord[] {
    return this.entries.filter(isBudgetOnlyMiss);
  }

  private recoverHistoryIfAvailable(): void {
    if (this.persistenceSafe) return;
    const recovered = this.deps.load();
    if (!recovered.persistenceSafe) return;
    this.entries = mergeRecoveredEntries(recovered.snapshot.entries, this.entries);
    for (const state of recovered.meteredDeliveryStates) {
      if (isSupersededSavedRun(state, recovered.snapshot.entries) || this.recoverFinalizedDelivery(state)) {
        this.dirty = true;
        continue;
      }
      const key = historyKey(state);
      const active = this.inProgress.get(key);
      if (active === undefined) {
        this.restoreDeliveryState(state);
      } else if (samePreparationOrigin(active.preparation, state.preparation)) {
        const merged = mergeSavedRun(active, state, null);
        this.deps.deliveryEvidence.restore(merged, state.deliveryEvidence);
        this.inProgress.set(key, merged);
      } else {
        this.finalizeReplacedSavedRun(state, active.startedAtMs);
      }
    }
    this.trimEntries();
    this.persistenceSafe = true;
    const pending = this.pendingEndings;
    this.pendingEndings = [];
    for (const ending of pending) {
      const { entry } = ending;
      if (!recovered.snapshot.entries.some((held) => held.discoveredFrom === 'observation'
        && sameHistoryRun(held, entry) && !precedesResumption(held, entry))) this.announceEnding(ending);
    }
  }

  // A read failure can outlast the deadline. Recover the pre-boot metering
  // into the locally finalized record without reopening the task or firing Flow.
  private recoverFinalizedDelivery(state: PersistedMeteredDeliveryState): boolean {
    const index = this.entries.findIndex((entry) => historyKey(entry) === historyKey(state)
      && samePreparationOrigin(entry.preparation, state.preparation)
      && !precedesResumption(entry, state) && (state.run || entry.startedAtMs >= state.startedAtMs));
    const entry = this.entries[index];
    if (!entry || entry.targetValue === null) return false;
    const objectiveKind = state.run?.objectiveKind ?? entry.objectiveKind;
    const goal = objectiveKind ? { objectiveKind, targetValue: entry.targetValue } : undefined;
    const record = restoreRecordedRun(state, goal);
    if (!record) return false;
    const saved = toStoredPlanHistoryRecord(finalizeRecord(record, entry.finalizedAtMs, 'deadline_passed'));
    this.entries[index] = entry.discoveredFrom === 'backfill'
      ? { ...saved, id: entry.id } : mergeHistoryDelivery(entry, saved, true);
    return true;
  }

  private buildMeteredDeliverySnapshot(): PersistedMeteredDeliveryState[] {
    const restored = [...this.restoredMeteredDeliveryByKey.values()];
    const active = [...this.inProgress.values()].map(toPersistedMeteredDeliveryState);
    return [...restored, ...active];
  }
}
