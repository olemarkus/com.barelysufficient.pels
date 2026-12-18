import type { MeteredPricePeriod } from '../../../packages/planner-types/src/priceHorizon';
import type { TaskEvaluation } from './taskEvaluation';
import type { GoalEndReason } from './taskCompletion';
import {
  createPlanHistoryObservation, type PlanHistoryObservation, type PlanHistoryWatermarkStore,
} from './planHistoryObservation';
import type { DeferredObjectiveRosterRead } from './objectiveStore';
import type { RecordedDevicePlans } from './deviceCommitment';
import type { StoredObjectiveEntry } from './goalIdentity';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import { reconcileIdleAtDeadline } from './deviceIdleOutcome';
import type { TaskDeliveryCheckpoint, TaskDeliveryTracker } from './taskDeliveryTracker';
import {
  clipDeviceDelivery, deliveryCreditKey, type DeviceDeliveryInterval, type TaskDeliveryIntervals,
} from './deviceDelivery';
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
import type { TaskHistoryObservation } from './diagnosticTypes';
import { readObservedPlan } from './committedUserRevision';
import {
  buildEndedEventFromEntry, type DeferredObjectiveEndedBus, type DeferredObjectiveEndedEvent,
} from './endedEventBus';
import {
  finalizeRecord,
  type InProgressKey,
  type InProgressRecord,
  lastObservedAtMs,
  mergeRecord,
  refreshRecordCompletion,
  resolveRunEvidence,
  startRecord,
  toStoredPlanHistoryRecord,
} from './planHistoryInProgressState';
import { randomUUID } from 'node:crypto';
import type { PersistedMeteredDeliveryState } from './planHistoryMeteredState';
import { captureHourStartBooking } from './planHistoryHourStartBookings';
import {
  isSupersededSavedRun, priceDelivery, mergeSavedRun, restoreRecordedRun, toPersistedMeteredDeliveryState,
} from './planHistoryMeteredRun';
import { isBudgetOnlyMiss } from './budgetOnlyMiss';
import { samePreparationOrigin } from './activePlanSignature';
import {
  buildFinalizedAttributionEvent, capPlanHistoryEntries, joinResumedHistory, mergeHistoryDelivery,
  mergeRecoveredEntries, precedesResumption, readUserTaskTrajectory, sameHistoryRun,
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
  // The owner of each run's delivery evidence, read when the run finalizes.
  deliveryEvidence: Pick<TaskDeliveryTracker, 'readRunEvidence' | 'onRelease'>;
  heldDelivery: (deviceId: string, nowMs: number, ending?: StoredObjectiveEntry) => DeviceDeliveryInterval | undefined;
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

// A saved user row stays dormant until the roster or a matching observation identifies it.
type OpenRun = InProgressRecord | PersistedMeteredDeliveryState;
const isActiveRecord = (record: OpenRun): record is InProgressRecord => !('version' in record);

const matchesDiagnostic = (record: InProgressRecord, diagnostic: TaskHistoryObservation): boolean => (
  samePreparationOrigin(record.preparation, diagnostic.preparation)
    && (record.run !== undefined || (
      record.objectiveKind === diagnostic.objectiveKind && record.targetValue === diagnostic.evaluation.requestedTarget
    ))
);

const compatibleLegacyTarget = (state: PersistedMeteredDeliveryState, goal: StoredObjectiveEntry | undefined) => (
  goal?.deadlineAtMs === state.deadlineAtMs && samePreparationOrigin(goal.preparation, state.preparation)
    && (goal.goalIdentity === undefined || state.startedAtMs >= goal.goalIdentity.startsAtMs)
    ? { objectiveKind: goal.kind, targetValue: resolveObjectiveTargetValue(goal) } : undefined
);

export class DeferredObjectivePlanHistoryRecorder {
  private readonly inProgress = new Map<InProgressKey, OpenRun>();

  private entries: (DeferredObjectivePlanHistoryRecord & RunScope)[];

  private pendingEndings: RecordedEnding[] = [];

  private dirty = false;

  private persistenceSafe: boolean;

  private readonly observation: PlanHistoryObservation;

  private restoreDeliveryState(state: PersistedMeteredDeliveryState): void {
    // Preparations have their own occurrence identity and expire without a user roster entry.
    const restored = state.preparation && restoreRecordedRun(state);
    this.inProgress.set(historyKey(state), restored ?? state);
  }

  private reconcileSavedRuns(scan?: DeferredObjectiveRosterRead): void {
    if (!this.persistenceSafe) return;
    let roster = scan;
    for (const [key, saved] of this.inProgress) {
      if (isActiveRecord(saved) || saved.preparation) continue;
      roster ??= this.deps.offlineRecovery.readFreshRoster();
      if (roster.status === 'unavailable') return;
      const goal = roster.settings.objectivesByDeviceId[saved.deviceId];
      const record = goal?.enabled && this.restoreUserRun(saved, goal);
      if (record) {
        this.inProgress.set(key, record);
      } else {
        // A goal write may have survived a failed history save. Archive only
        // the checkpoint's own observations, without announcing an ending.
        const prior = restoreRecordedRun(saved);
        const ended = prior && finalizeRecord(prior, this.readEvidence(prior), lastObservedAtMs(prior), 'abandoned');
        if (ended) this.storeObservation(ended);
        this.inProgress.delete(key);
        this.dirty = true;
      }
    }
  }

  private restoreUserRun(saved: PersistedMeteredDeliveryState, goal: StoredObjectiveEntry) {
    if (goal.preparation || (!saved.run && goal.goalIdentity)
      || saved.deadlineAtMs !== goal.deadlineAtMs || !matchesEndingGoal(saved, goal)) return null;
    const targetValue = resolveObjectiveTargetValue(goal);
    const record = restoreRecordedRun(saved, { objectiveKind: goal.kind, targetValue });
    if (!record || record.objectiveKind !== goal.kind || record.targetValue !== targetValue) return null;
    return record;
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
    deps.deliveryEvidence.onRelease((checkpoint) => this.holdReleasedEvidence(checkpoint));
    const recovery = deps.offlineRecovery;
    this.observation = createPlanHistoryObservation(
      this, recovery.watermarkStore, () => {
        const roster = recovery.readFreshRoster();
        this.reconcileSavedRuns(roster);
        return roster;
      }, recovery.bootAtMs,
    );
    this.reconcileSavedRuns();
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
    diagnostics: readonly TaskHistoryObservation[],
    nowMs: number,
    activePlans: RecordedDevicePlans,
    intervals: TaskDeliveryIntervals,
  ): void {
    const seenKeys = new Set<InProgressKey>();
    for (const observation of diagnostics) {
      const { evaluation, run } = observation;
      const { deviceId, deadlineAtMs } = evaluation;
      const key = historyKey({ deviceId, deadlineAtMs, run });
      seenKeys.add(key);
      const open = this.matchObservedRun(observation, key, nowMs, intervals);
      if (!open && deadlineAtMs <= nowMs) continue;
      const plan = readObservedPlan(activePlans.plansByDeviceId[deviceId], observation);
      const record = open
        ? this.mergeObservation(this.bookDelivery(open, intervals), observation, nowMs, plan)
        : startRecord(observation, nowMs, plan);
      const prices = this.deps.getMeteredPricePeriods(nowMs, nowMs + 1);
      this.inProgress.set(key, captureHourStartBooking(record, plan, nowMs, prices));
      this.dirty = true;
    }
    this.finalizeStaleRecords(seenKeys, nowMs, intervals);
  }

  // The tracker stops holding a goal when it leaves the roster, which can be
  // before its run finalizes. Keep the evidence it hands over for that run.
  private holdReleasedEvidence(checkpoint: TaskDeliveryCheckpoint): void {
    const key = historyKey(checkpoint);
    const open = this.inProgress.get(key);
    if (!open || !samePreparationOrigin(open.preparation, checkpoint.preparation)) return;
    this.inProgress.set(key, { ...open, deliveryEvidence: checkpoint.evidence });
    this.dirty = true;
  }

  private readEvidence(record: InProgressRecord) {
    return resolveRunEvidence(record, this.deps.deliveryEvidence.readRunEvidence(record));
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

  private matchObservedRun(
    observation: TaskHistoryObservation, key: InProgressKey, nowMs: number, intervals: TaskDeliveryIntervals,
  ): InProgressRecord | undefined {
    const open = this.inProgress.get(key);
    if (!open) return undefined;
    const record = isActiveRecord(open) ? open : restoreRecordedRun(open, {
      objectiveKind: observation.objectiveKind, targetValue: observation.evaluation.requestedTarget,
    });
    if (!record || matchesDiagnostic(record, observation)) return record ?? undefined;
    const outgoing = lastObservedAtMs(record) < this.deps.offlineRecovery.bootAtMs
      ? record : this.bookDelivery(record, intervals);
    this.finalizeInProgress(key, outgoing, nowMs, record.deadlineAtMs <= nowMs ? 'deadline_passed' : 'replaced');
    return undefined;
  }

  private mergeObservation(
    existing: InProgressRecord, diagnostic: TaskHistoryObservation, nowMs: number,
    plan: DeferredObjectiveActivePlanV1 | undefined,
  ): InProgressRecord {
    const current = mergeRecord(existing, diagnostic, nowMs, plan);
    const bootAtMs = this.deps.offlineRecovery.bootAtMs;
    this.emitCompletionChange(existing, current, diagnostic.evaluation);
    if (lastObservedAtMs(existing) >= bootAtMs || nowMs < bootAtMs) return current;
    return { ...current, observedIntervals: [...existing.observedIntervals, { fromMs: nowMs, toMs: nowMs }] };
  }

  private finalizeReplacedSavedRun(saved: PersistedMeteredDeliveryState, nowMs: number): void {
    const completed = restoreRecordedRun(saved);
    if (completed !== null) {
      const reason = saved.deadlineAtMs <= nowMs ? 'deadline_passed' : 'replaced';
      this.pushObservedEntry(finalizeRecord(completed, this.readEvidence(completed), nowMs, reason));
    }
    this.dirty = true;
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
      const restored = this.inProgress.get(key);
      if (restored !== undefined && restored.preparation === undefined) continue;
      existingKeys.add(key);
      this.pushRecord(synthesizeBackfillEntry(config));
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
    this.finalizeRuns(deviceId, nowMs, reason, endingGoal, evaluation);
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
    this.finalizeRuns(deviceId, nowMs, 'deadline_passed', endingGoal);
    if (endingGoal?.enabled && endingGoal.preparation === undefined) {
      this.backfillFromConfig([{
        deviceId,
        deadlineAtMs: endingGoal.deadlineAtMs,
        targetValue: resolveObjectiveTargetValue(endingGoal),
        run: goalRunFor(endingGoal),
      }], Number.NEGATIVE_INFINITY, nowMs);
    }
  }

  private finalizeRuns(
    deviceId: string, nowMs: number, reason: GoalEndReason,
    endingGoal?: StoredObjectiveEntry, evaluation?: TaskEvaluation,
  ): void {
    const throughMs = reason === 'deadline_passed' ? nowMs : Number.POSITIVE_INFINITY;
    const held = this.deps.heldDelivery(deviceId, nowMs, endingGoal);
    for (const [key, open] of this.inProgress) {
      if (open.deviceId !== deviceId || open.deadlineAtMs > throughMs || !matchesEndingGoal(open, endingGoal)) continue;
      const record = isActiveRecord(open) ? open : restoreRecordedRun(open, compatibleLegacyTarget(open, endingGoal));
      if (!record) continue;
      // A closing energy credit requires the exact ending goal supplied by the writer.
      const current = record.objectiveKind !== 'energy' || endingGoal?.kind === 'energy'
        ? this.withDelivery(record, held) : record;
      if (current.deadlineAtMs <= nowMs) {
        this.finalizeInProgress(key, current, nowMs, 'deadline_passed');
        continue;
      }
      const final = this.refreshClosingCompletion(current, nowMs, evaluation);
      this.finalizeInProgress(key, final, nowMs, reason);
    }
  }

  private refreshClosingCompletion(
    record: InProgressRecord, nowMs: number, evaluation: TaskEvaluation | undefined,
  ): InProgressRecord {
    if (!evaluation || record.deadlineAtMs !== evaluation.deadlineAtMs
      || record.targetValue !== evaluation.requestedTarget) return record;
    const final = refreshRecordCompletion(record, evaluation, nowMs);
    this.emitCompletionChange(record, final, evaluation);
    return final;
  }

  private bookDelivery(record: InProgressRecord, intervals: TaskDeliveryIntervals): InProgressRecord {
    const interval = intervals.get(record.deviceId);
    const accepted = record.objectiveKind === 'energy'
      ? interval?.credits?.get(deliveryCreditKey(record.deadlineAtMs, record.run?.goalId)) : interval;
    return this.withDelivery(record, accepted);
  }

  private withDelivery(record: InProgressRecord, interval: DeviceDeliveryInterval | undefined): InProgressRecord {
    if (!interval) return record;
    const clipped = clipDeviceDelivery(interval, { startsAtMs: record.startedAtMs, endsAtMs: record.deadlineAtMs });
    if (!clipped) return record;
    const prices = this.deps.getMeteredPricePeriods(clipped.startsAtMs, clipped.endsAtMs);
    return priceDelivery(record, clipped, prices);
  }

  private finalizeStaleRecords(
    seenKeys: ReadonlySet<InProgressKey>, nowMs: number, intervals: TaskDeliveryIntervals,
  ): void {
    for (const [key, record] of this.inProgress) {
      if (!isActiveRecord(record)) continue;
      const expired = record.deadlineAtMs <= nowMs;
      const seen = seenKeys.has(key);
      const lastObserved = lastObservedAtMs(record);
      // Preparations stop reporting at their occurrence. Before the first matching
      // observation no interval on this device can belong to the restored run.
      const restored = lastObserved < this.deps.offlineRecovery.bootAtMs;
      if (restored && (!expired || !record.preparation)) continue;
      const current = seen || restored ? record : this.bookDelivery(record, intervals);
      if (expired) this.finalizeInProgress(key, current, nowMs, 'deadline_passed');
      else if (!seen && nowMs - lastObserved >= ABANDON_GRACE_MS) {
        this.finalizeInProgress(key, current, nowMs, 'abandoned');
      } else if (current !== record) {
        this.inProgress.set(key, current);
        this.dirty = true;
      }
    }
  }

  private finalizeInProgress(
    key: InProgressKey,
    record: InProgressRecord,
    nowMs: number,
    reason: GoalEndReason,
  ): void {
    const evidence = this.readEvidence(record);
    const finalEvidence = reason === 'deadline_passed'
      ? reconcileIdleAtDeadline(record, evidence, lastObservedAtMs(record), this.deps.getLiveDrawAt) : evidence;
    this.inProgress.delete(key);
    this.pushObservedEntry(finalizeRecord(record, finalEvidence, nowMs, reason));
  }

  private storeObservation(entry: ResolvedDeferredObjectivePlanHistoryEntry & RunScope): boolean {
    const existing = entry.run && this.entries.find((held) => sameHistoryRun(held, entry));
    const prior = existing?.discoveredFrom === 'observation' ? existing : undefined;
    if (prior && !precedesResumption(prior, entry)) return false;
    if (existing) this.entries = this.entries.filter((held) => held !== existing);
    const stored = toStoredPlanHistoryRecord(entry);
    this.pushRecord(prior ? joinResumedHistory(prior, stored) : stored);
    return true;
  }

  private pushObservedEntry(entry: ResolvedDeferredObjectivePlanHistoryEntry & RunScope): void {
    if (!this.storeObservation(entry)) return;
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
    this.reconcileSavedRuns();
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
      if (active === undefined || !isActiveRecord(active)) {
        this.restoreDeliveryState(state);
      } else if (samePreparationOrigin(active.preparation, state.preparation)) {
        const merged = mergeSavedRun(active, state, null);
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
    const evidence = this.readEvidence(record);
    const saved = toStoredPlanHistoryRecord(finalizeRecord(record, evidence, entry.finalizedAtMs, 'deadline_passed'));
    this.entries[index] = entry.discoveredFrom === 'backfill'
      ? { ...saved, id: entry.id } : mergeHistoryDelivery(entry, saved, true);
    return true;
  }

  private buildMeteredDeliverySnapshot(): PersistedMeteredDeliveryState[] {
    return [...this.inProgress.values()].map((record) => (
      isActiveRecord(record) ? toPersistedMeteredDeliveryState(record) : record
    ));
  }
}
