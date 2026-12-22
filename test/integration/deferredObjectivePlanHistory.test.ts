import { resolveUserGoalAuthority } from '../../lib/objectives/deferredObjectives/shadowUserGoalImport';
import { createModePreparationLifecycleStore } from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import { writeLegacyObjective } from '../helpers/legacyObjectiveFixture';
import { MockSettings } from '../mocks/homey';
import { createPlanHistoryPersistence } from '../../lib/objectives/deferredObjectives/planHistoryPersistence';
import { createPlanHistoryStore } from '../../lib/objectives/deferredObjectives/planHistoryStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { TaskDeliveryTracker } from '../../lib/objectives/deferredObjectives/taskDeliveryTracker';
import { goalRunFor } from '../../lib/objectives/deferredObjectives/goalRun';
import { mergeRecoveredEntries } from '../../lib/objectives/deferredObjectives/planHistoryEntries';
import type { MeteredPricePeriod } from '../../packages/planner-types/src/priceHorizon';
import { captureDebugTopic } from '../utils/loggerCapture';
import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import { assessTaskProgress, resolveTaskCompletion } from '../../lib/objectives/deferredObjectives/taskCompletion';
import { acceptedThermalCompletion, remainingToTarget } from '../helpers/taskDiagnosticFixture';
import { inactiveTaskEvaluation, type TaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { everyReadingLive, inertPlanHistoryDeps } from '../helpers/deferredObjectiveWiringFixtures';
import { DeviceDelivery } from '../../lib/objectives/deferredObjectives/deviceDelivery';
import { resolveTaskDeliveryFacts } from '../../lib/objectives/deferredObjectives/deliveryEvidence';
import {
  DeferredObjectivePlanHistoryRecorder as PlanHistoryRecorder,
  type PlanHistoryPersistDeps,
} from '../../lib/objectives/deferredObjectives/planHistory';
import {
  appendRevisionLogIfNew,
  MAX_REVISIONS_PER_ENTRY,
} from '../../lib/objectives/deferredObjectives/planHistoryRevisions';
import type {
  DeferredObjectiveDiagnostic,
  DeferredObjectiveHorizonPlan,
} from '../../lib/objectives/deferredObjectives';
import type {
  DeferredObjectiveActivePlanRevisionV1,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';
import type {
  DeferredObjectivePlanHistoryRecord,
  DeferredObjectivePlanHistoryRevisionLogEntry,
  DeferredObjectivePlanHistoryRevisionSnapshot,
  DeferredObjectivePlanHistoryV7,
} from '../../packages/contracts/src/deferredObjectivePlanHistory';
import {
  resolveDeferredPlanHistoryMissAttribution,
} from '../../packages/shared-domain/src/deferredPlanHistoryAttribution';
import { toResolvedPlanHistoryEntry } from '../../lib/objectives/deferredObjectives/deferredPlanHistoryResolvedView';
import {
  formatMissStreakAggregateLine, formatPlanHistoryObservedCoverage, formatPlanHistoryPostmortem, getPlanHistoryOutcomeLabel,
} from '../../packages/shared-domain/src/deferredPlanHistory';
import {
  parsePersistedMeteredDeliveryState, type PersistedMeteredDeliveryState,
} from '../../lib/objectives/deferredObjectives/planHistoryMeteredState';
import { parseDeferredObjectivePlanHistory } from '../../lib/objectives/deferredObjectives/planHistorySettings';
import { testLogger } from '../utils/testLogger';

class DeferredObjectivePlanHistoryRecorder extends PlanHistoryRecorder {
  private readonly delivery: DeviceDelivery;

  private readonly evidence: TaskDeliveryTracker;

  constructor(deps: PlanHistoryPersistDeps) {
    const delivery = new DeviceDelivery(everyReadingLive);
    const evidence = new TaskDeliveryTracker();
    super({
      ...deps, heldDelivery: (deviceId, nowMs) => delivery.heldInterval(deviceId, nowMs),
      deliveryEvidence: evidence.getDeliveryEvidence,
    });
    this.delivery = delivery;
    this.evidence = evidence;
  }

  override observe(
    diagnostics: readonly DeferredObjectiveDiagnostic[], nowMs: number,
    plans: Parameters<PlanHistoryRecorder['observe']>[2], suppliedIntervals?: Parameters<PlanHistoryRecorder['observe']>[3],
  ): void {
    const intervals = suppliedIntervals ?? this.delivery.observe(diagnostics.flatMap(({ deviceId, currentDrawKw }) => (
      currentDrawKw === null ? [] : [{ id: deviceId, currentDrawKw }]
    )), nowMs);
    for (const diagnostic of diagnostics) {
      this.evidence.observe(diagnostic, resolveTaskDeliveryFacts(
        diagnostic, { kind: 'permitted' }, diagnostic.currentDrawKw !== null, { kind: 'none' }, nowMs,
      ), nowMs);
    }
    super.observe(diagnostics, nowMs, plans, intervals);
  }
}

const HOUR_MS = 60 * 60 * 1000;

const hourlyTestPrices = (startMs: number, endMs: number): MeteredPricePeriod[] => {
  const firstMs = Math.floor(startMs / HOUR_MS) * HOUR_MS;
  return Array.from({ length: Math.ceil((endMs - firstMs) / HOUR_MS) }, (_, i) => ({
    startMs: firstMs + i * HOUR_MS,
    endMs: firstMs + (i + 1) * HOUR_MS,
    priceValue: 1,
    tone: 'normal',
    costDisplay: { unit: 'kr', divisor: 100 },
  }));
};

const makeHorizon = (
  overrides: Partial<DeferredObjectiveHorizonPlan> = {},
): DeferredObjectiveHorizonPlan => ({
  objectiveId: 'dev:temperature',
  kind: 'temperature',
  enforcement: 'soft',
  status: 'on_track',
  statusDetail: 'planned_with_margin',
  horizonStartMs: 0,
  horizonEndMs: 6 * HOUR_MS,
  planningEndMs: 6 * HOUR_MS,
  deadlineMarginMs: 0,
  energyNeededKWh: 1.5,
  plannedUsefulEnergyKWh: 1.5,
  unplannedUsefulEnergyKWh: 0,
  currentBucket: null,
  plannedBuckets: [],
  usesDeadlineReserve: false,
  budgetContributedToShortfall: false,
  floorShortfallCause: 'none', budgetRole: 'none', claimReason: 'booked_with_energy',
  currentHourClaim: 'claimed' as const,
  ...overrides,
});

const makeDiag = (
  { completion: accepted, deadlineAtMs, ...overrides }: Partial<DeferredObjectiveDiagnostic> & {
    deviceId: string; deadlineAtMs: number; completion?: TaskEvaluation['completion'];
    horizonPlan?: ReturnType<typeof makeHorizon>;
  },
): DeferredObjectiveDiagnostic => {
  const { horizonPlan, ...diag } = {
    deviceName: 'Water Heater',
    objectiveId: `${overrides.deviceId}:temperature`,
    objectiveKind: 'temperature' as const,
    progressDirection: 'increasing' as const,
    enforcement: 'soft' as const,
    trajectory: { kind: 'resolved', status: 'on_track' } as const,
    reasonCode: 'planned_with_margin' as const,
    currentValue: 50,
    targetValue: 65,
    deadlineLocalTime: '06:00',
    energyNeededKWh: 22.5,
    kWhPerUnitBanded: 1.5,
    rateConfidence: 'high' as const,
    kwhPerUnitSource: 'learned' as const,
    horizonBucketCount: 6,
    dailyBudgetExhaustedBucketCount: 0,
    currentDrawKw: null,
    horizonPlan: makeHorizon(),
    ...overrides,
  } as DeferredObjectiveDiagnostic & { horizonPlan?: ReturnType<typeof makeHorizon> };
  const { currentValue, targetValue } = diag;
  const untrusted = ['objective_progress_stale', 'objective_missing_temperature', 'objective_invalid_session',
    'objective_missing_device', 'objective_invalid_deadline'].includes(diag.reasonCode);
  const progress: TaskEvaluation['progress'] = currentValue !== null
    && diag.progressDirection !== 'unknown' && !untrusted
    ? { kind: 'known', value: currentValue, direction: diag.progressDirection }
    : { kind: 'unobserved' };
  const completion = accepted ?? (progress.kind === 'known'
    ? resolveTaskCompletion({ currentValue: progress.value, requestedTarget: targetValue,
      remainingUnits: remainingToTarget(progress.value, targetValue, progress.direction),
      direction: progress.direction, thermalEvidence: { kind: 'none' } })
    : { kind: 'inactive' as const });
  const evaluation: TaskEvaluation = overrides.evaluation ?? {
    ...inactiveTaskEvaluation(diag.deviceId, deadlineAtMs, targetValue),
    progress, completion,
    // As the producer does, a plan is allocated only from known progress
    // (`buildAllocatedTaskEvaluation`): an untrusted reading cannot plan.
    planning: progress.kind === 'known' && horizonPlan !== undefined && diag.trajectory.kind === 'resolved'
      && diag.trajectory.status !== 'invalid'
      ? { kind: 'allocated', plan: horizonPlan }
      : { kind: 'inactive' },
    targetControl: diag.objectiveKind === 'temperature'
      ? { kind: 'temperature', value: targetValue }
      : { kind: 'none' },
  };
  return { ...diag, reachableTargetValue: overrides.reachableTargetValue ?? targetValue, evaluation };
};

const buildPersistDeps = (
  initial?: DeferredObjectivePlanHistoryV7,
  initialMeteredDeliveryStates: readonly PersistedMeteredDeliveryState[] = [],
): {
  deps: PlanHistoryPersistDeps;
  saved: () => DeferredObjectivePlanHistoryV7 | null;
  savedMeteredDelivery: () => readonly PersistedMeteredDeliveryState[];
} => {
  let saved: DeferredObjectivePlanHistoryV7 | null = null;
  let savedMeteredDelivery = initialMeteredDeliveryStates;
  const inert = inertPlanHistoryDeps();
  return {
    deps: {
      load: () => ({
        snapshot: initial === undefined ? { version: 7, entries: [] } : initial,
        persistenceSafe: true,
        meteredDeliveryStates: savedMeteredDelivery,
      }),
      save: (next, meteredDeliveryStates) => {
        saved = next;
        savedMeteredDelivery = meteredDeliveryStates;
        return true;
      },
      ...inert,
      // Tests without a configured user store resume runs through the first observation.
      offlineRecovery: { ...inert.offlineRecovery, readFreshRoster: () => ({ status: 'unavailable' }) },
    },
    saved: () => saved,
    savedMeteredDelivery: () => savedMeteredDelivery,
  };
};

describe('goal-scoped history', () => {
  const deadlineAtMs = 2 * HOUR_MS;
  const goal = {
    enabled: true, kind: 'temperature' as const, enforcement: 'soft' as const,
    targetTemperatureC: 65, deadlineAtMs,
    goalIdentity: { version: 1 as const, id: 'one', startsAtMs: 0, revision: 1 },
  };
  const run = goalRunFor(goal)!;
  const deviceId = 'dev';
  const diag = makeDiag({ deviceId, deadlineAtMs, run, currentValue: 65, currentDrawKw: 1 });
  const plans = createEmptyActivePlans();

  it.each(['initial', 'delayed'])('retires an orphan without an ending even if the first save fails (%s)', (load) => {
    const persisted = buildPersistDeps();
    const first = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
    first.observe([makeDiag({ deviceId, deadlineAtMs, run, currentValue: 40 })], 0, plans);
    first.flushIfDirty();
    const ended = vi.fn();
    persisted.deps.endedBus.onEnded(ended);
    let readable = load === 'initial';
    let writable = false;
    const restarted = new DeferredObjectivePlanHistoryRecorder({
      ...persisted.deps,
      offlineRecovery: { ...inertPlanHistoryDeps().offlineRecovery, bootAtMs: 24 * HOUR_MS },
      load: () => readable ? persisted.deps.load()
        : { persistenceSafe: false, snapshot: { version: 7, entries: [] }, meteredDeliveryStates: [] },
      save: (...args) => writable && persisted.deps.save(...args),
    });
    readable = true;
    expect(restarted.flushIfDirty()).toBe(false);
    expect(restarted.getInProgressTrajectory(deviceId, run)).toBeNull();
    expect(persisted.savedMeteredDelivery()).toHaveLength(1);
    writable = true;
    expect(restarted.flushIfDirty()).toBe(true);
    expect(persisted.savedMeteredDelivery()).toEqual([]);
    expect(restarted.getHistorySnapshot().entries).toMatchObject([
      { run, outcome: 'abandoned', finalizedAtMs: 0, finalProgressValue: 40 },
    ]);
    expect(ended).not.toHaveBeenCalled();
  });

  it.each(['captured history', '3.59.1 metering'])('archives %s before the upgrade without ending the task', (format) => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const settings = new MockSettings();
    writeLegacyObjective(settings, deviceId, { ...goal, goalIdentity: undefined });
    const first = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder({ ...first.deps, getMeteredPricePeriods: hourlyTestPrices });
    const legacyStartedAtMs = HOUR_MS;
    const cutoverMs = legacyStartedAtMs + HOUR_MS / 2;
    const legacy = { ...diag, run: undefined };
    recorder.observe([legacy], legacyStartedAtMs, plans);
    recorder.observe([legacy], legacyStartedAtMs + HOUR_MS / 4, plans);
    recorder.flushIfDirty();
    const checkpoint = first.savedMeteredDelivery().map((row) => {
      if (format === 'captured history') return row;
      const { capture: _capture, completion: _completion, ...metering } = row;
      return metering;
    });
    first.deps.save({ version: 7, entries: [] }, checkpoint);
    const authority = resolveUserGoalAuthority(db, settings, createModePreparationLifecycleStore(db), cutoverMs);
    if (authority.kind !== 'canonical') throw Error('Expected the user goal to migrate');
    const imported = authority.goals.readGoal(deviceId);
    if (imported.state !== 'present' || !imported.entry.goalIdentity) throw Error('Expected a stamped goal');
    expect(authority.goals.compareWrite(deviceId, imported, {
      ...imported.entry, rescue: { exemptFromBudget: 'always' },
      goalIdentity: { ...imported.entry.goalIdentity, revision: 2 },
    })).toBe('applied');
    const offlineRecovery = { ...first.deps.offlineRecovery, readFreshRoster: authority.goals.readRoster, bootAtMs: cutoverMs };
    const ended = vi.fn();
    first.deps.endedBus.onEnded(ended);
    const restarted = new DeferredObjectivePlanHistoryRecorder({ ...first.deps, offlineRecovery });
    restarted.flushIfDirty();
    expect(first.savedMeteredDelivery()).toEqual([]);
    const archived = first.saved()!;
    expect(archived.entries).toMatchObject([{
      outcome: 'recorded_before_upgrade', finalizedAtMs: cutoverMs, totalCost: 0.25, deliveredKWh: 0.25,
      targetValue: format === 'captured history' ? 65 : null,
    }]);
    expect(ended).not.toHaveBeenCalled();
    const historyStore = createPlanHistoryStore(db);
    historyStore.write(archived);
    const archivedId = archived.entries[0]!.id;
    const row = db.prepare('SELECT entry_json FROM deferred_objective_plan_history WHERE id = ?').get(archivedId);
    if (typeof row?.entry_json !== 'string') throw Error('Expected the persisted archive');
    // Earlier v7 readers accept the ordinary outcome and preserve the private marker.
    const envelope: unknown = JSON.parse(row.entry_json);
    expect(envelope).toMatchObject({
      version: 7,
      entries: [{
        outcome: 'abandoned', recordedBeforeUpgrade: true, totalCost: 0.25, deliveredKWh: 0.25,
      }],
    });
    expect(parseDeferredObjectivePlanHistory(envelope)).toMatchObject({
      state: 'resolved', snapshot: { entries: [{ outcome: 'abandoned', recordedBeforeUpgrade: true }] },
    });
    const reopened = createPlanHistoryStore(db);
    const restored = reopened.read();
    expect(restored).toEqual(archived);
    expect(restored?.entries[0]).not.toHaveProperty('recordedBeforeUpgrade');
    const boundary = toResolvedPlanHistoryEntry(restored!.entries[0]!, {
      name: 'Water Heater', objectiveKind: 'temperature',
    });
    expect(getPlanHistoryOutcomeLabel(boundary.outcome)).toBe('Recorded before upgrade');
    expect(formatPlanHistoryPostmortem(boundary).sentence).toBe('PELS recorded this activity before the upgrade.');
    expect(formatMissStreakAggregateLine([
      boundary, ...Array.from({ length: 4 }, () => ({ deviceId, outcome: 'missed' as const })),
    ], deviceId)).toBe('4 of last 4 runs missed');

    const interrupted = buildPersistDeps(archived, checkpoint);
    const retry = new DeferredObjectivePlanHistoryRecorder({ ...interrupted.deps, offlineRecovery });
    retry.flushIfDirty();
    expect(interrupted.saved()?.entries).toEqual(archived.entries);
    expect(interrupted.savedMeteredDelivery()).toEqual([]);

    const current = authority.goals.readGoal(deviceId);
    if (current.state !== 'present') throw Error('Expected the current goal after the upgrade');
    const currentRun = goalRunFor(current.entry);
    expect(currentRun?.goalId).toBe(imported.entry.goalIdentity.id);
    restarted.observe([{ ...diag, run: currentRun }], cutoverMs, plans);
    restarted.flushIfDirty();
    expect(first.savedMeteredDelivery()).toMatchObject([{
      run: currentRun, startedAtMs: cutoverMs, deliveredKWh: 0,
    }]);
    expect(first.saved()?.entries).toEqual(archived.entries);
    expect(ended).not.toHaveBeenCalled();
    db.close();
  });

  it('keeps an imported ending separate from its pre-import history on delayed recovery', () => {
    const prior = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(prior.deps);
    recorder.observe([{ ...diag, run: undefined }], 0, plans);
    recorder.finalizeForUserChange(deviceId, HOUR_MS, 'abandoned');
    recorder.flushIfDirty();

    const next = buildPersistDeps(prior.saved()!);
    const ended = vi.fn();
    next.deps.endedBus.onEnded(ended);
    let readable = false;
    const delayed = new DeferredObjectivePlanHistoryRecorder({
      ...next.deps,
      load: () => readable ? next.deps.load()
        : { persistenceSafe: false, snapshot: { version: 7, entries: [] }, meteredDeliveryStates: [] },
    });
    delayed.observe([diag], HOUR_MS, plans);
    delayed.finalizeElapsedDeadline(deviceId, deadlineAtMs, goal);
    expect(ended).not.toHaveBeenCalled();
    readable = true;
    delayed.flushIfDirty();
    expect(next.saved()?.entries).toHaveLength(2);
    expect(ended).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ historyRunId: run.historyRunId }));
  });

  it('removes orphaned SQL rows and retains the exact future run when the watermark needs no scan', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = createPlanHistoryStore(db);
    const deps = { ...inertPlanHistoryDeps(), ...createPlanHistoryPersistence(store, testLogger) };
    const first = new DeferredObjectivePlanHistoryRecorder(deps);
    const bootAtMs = deadlineAtMs + 24 * HOUR_MS;
    const future = { ...goal, deadlineAtMs: bootAtMs + HOUR_MS };
    first.observe([diag, makeDiag({ deviceId: 'live', deadlineAtMs: future.deadlineAtMs, run })], 0, plans);
    first.flushIfDirty();
    const [saved, matching] = store.readMeteredDelivery();
    store.writeMeteredDelivery([saved!, matching!, {
      ...saved!, deviceId: 'legacy', capture: undefined, completion: undefined, run: undefined,
    }]);

    const restarted = new DeferredObjectivePlanHistoryRecorder({
      ...deps, offlineRecovery: {
        bootAtMs, watermarkStore: { read: () => ({ kind: 'present', atMs: bootAtMs }), write: () => true },
        readFreshRoster: () => ({ status: 'resolved', settings: { objectivesByDeviceId: { live: future } } }),
      },
    });
    expect(restarted.getInProgressTrajectory(deviceId, run)).toBeNull();
    expect(restarted.getInProgressTrajectory('live', run)?.startProgressValue).toBe(50);
    expect(restarted.flushIfDirty()).toBe(true);
    expect(createPlanHistoryStore(db).readMeteredDelivery()).toEqual([matching]);
    expect(restarted.getHistorySnapshot().entries).toMatchObject([
      { run, outcome: 'met', finalizedAtMs: 0 },
    ]);
  });

  it('keeps an unreadable roster separate from replacement delivery and concurrent preparation', () => {
    const persisted = buildPersistDeps();
    const first = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
    const preparation = { scheduleId: 'schedule', occurrenceKey: '2026-01-01|02:00', mode: 'Home', atMs: deadlineAtMs };
    const prepare = { ...diag, preparation, run: goalRunFor({ ...goal, goalIdentity: undefined, preparation }) };
    first.observe([diag, prepare], 0, plans);
    first.observe([diag, prepare], HOUR_MS / 4, plans);
    first.flushIfDirty();

    const next = { ...goal, goalIdentity: { ...goal.goalIdentity, id: 'next', startsAtMs: HOUR_MS / 2 } };
    const replacement = { ...diag, run: goalRunFor(next) };
    let readable = false;
    const restarted = new DeferredObjectivePlanHistoryRecorder({
      ...persisted.deps,
      offlineRecovery: {
        ...persisted.deps.offlineRecovery, bootAtMs: HOUR_MS / 2,
        readFreshRoster: () => readable ? { status: 'resolved', settings: { objectivesByDeviceId: { dev: next } } }
          : { status: 'unavailable' },
      },
    });
    restarted.observe([replacement, prepare], HOUR_MS / 2, plans);
    restarted.observe([replacement, prepare], HOUR_MS, plans);
    restarted.flushIfDirty();
    expect(persisted.savedMeteredDelivery()).toMatchObject([
      { run, deliveredKWh: 0.25 }, { preparation, deliveredKWh: 0.75 }, { run: replacement.run, deliveredKWh: 0.5 },
    ]);
    readable = true;
    restarted.flushIfDirty();
    expect(persisted.savedMeteredDelivery()).toMatchObject([
      { preparation, deliveredKWh: 0.75 }, { run: replacement.run, deliveredKWh: 0.5 },
    ]);
    expect(restarted.getHistorySnapshot().entries).toMatchObject([
      { run, deliveredKWh: 0.25, finalizedAtMs: HOUR_MS / 4 },
    ]);
  });

  it('keeps same-deadline histories independent and closes only the addressed goal', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const preparation = { scheduleId: 'schedule', occurrenceKey: '2026-01-01|02:00', mode: 'Home', atMs: deadlineAtMs };
    const preparationGoal = { ...goal, goalIdentity: { ...goal.goalIdentity, id: 'prepare' }, preparation };
    const other = goalRunFor(preparationGoal)!;
    const events = vi.fn();
    deps.endedBus.onEnded(events);
    recorder.observe([diag, makeDiag({ deviceId, deadlineAtMs, preparation, run: other })], 0, plans);
    expect(recorder.getInProgressTrajectory(deviceId, run)?.startProgressValue).toBe(65);
    expect(recorder.getInProgressTrajectory(deviceId, { ...run, historyRunId: 'old' })).toBeNull();
    recorder.finalizeForUserChange(deviceId, 1000, 'abandoned', undefined, goal);
    expect(recorder.getInProgressTrajectory(deviceId, run)).toBeNull();
    recorder.finalizeElapsedDeadline(deviceId, deadlineAtMs);
    expect(events).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ historyRunId: run.historyRunId }));
    expect(recorder.getUserHistoryEntries()).toHaveLength(1);
    expect(recorder.getUserHistoryEntries()[0]).not.toHaveProperty('run');
    expect(recorder.getHistorySnapshot().entries).toHaveLength(2);
  });

  it.each(['live', 'late history', 'resumed checkpoint'])(
    'keeps one deadline outcome and both observed deliveries after abandonment (%s)',
    (read) => {
      const earlier = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder({
        ...earlier.deps, getMeteredPricePeriods: hourlyTestPrices,
      });
      const unmet = makeDiag({ deviceId, deadlineAtMs, run, currentValue: 40, currentDrawKw: 1 });
      recorder.observe([unmet], 0, plans);
      recorder.observe([unmet], HOUR_MS / 4, plans);
      recorder.observe([], HOUR_MS * 1.25, plans, new Map());
      recorder.flushIfDirty();
      const abandoned = earlier.saved()!;
      expect(abandoned.entries).toMatchObject([{ outcome: 'abandoned', deliveredKWh: 0.25 }]);

      let readable = false;
      const late = buildPersistDeps();
      const resumed = read === 'late history' ? new DeferredObjectivePlanHistoryRecorder({
        ...late.deps, getMeteredPricePeriods: hourlyTestPrices,
        load: () => ({ snapshot: readable ? abandoned : { version: 7, entries: [] },
          meteredDeliveryStates: [], persistenceSafe: readable }),
      }) : recorder;
      resumed.observe([diag], HOUR_MS * 1.5, plans);
      resumed.observe([diag], HOUR_MS * 1.75, plans);
      resumed.flushIfDirty();
      const restored = buildPersistDeps(earlier.saved()!, earlier.savedMeteredDelivery());
      const restart = read === 'resumed checkpoint';
      const ending = restart ? new DeferredObjectivePlanHistoryRecorder({
        ...restored.deps, getMeteredPricePeriods: hourlyTestPrices,
      }) : resumed;
      const events = vi.fn();
      const activeDeps = resumed === recorder ? earlier.deps : late.deps;
      (restart ? restored.deps : activeDeps).endedBus.onEnded(events);
      if (restart) ending.observe([diag], HOUR_MS * 1.75, plans);
      ending.observe([diag], deadlineAtMs, plans);
      readable = true;
      ending.flushIfDirty();
      ending.observe([diag], deadlineAtMs, plans);
      ending.flushIfDirty();
      expect(ending.getHistorySnapshot().entries).toMatchObject([{
        run, outcome: 'met', startedAtMs: 0, startProgressValue: 40, finalizedAtMs: deadlineAtMs,
        deliveredKWh: 0.75, totalCost: 0.75,
      }]);
      expect(events).toHaveBeenCalledTimes(1);
      expect(events).toHaveBeenCalledWith(expect.objectContaining({
        outcome: 'succeeded', historyRunId: run.historyRunId, finalizedAtMs: deadlineAtMs,
      }));
    },
  );

  it('recovers the saved cost after the local run has already expired, without duplicating Flow', () => {
    const saved = buildPersistDeps();
    const first = new DeferredObjectivePlanHistoryRecorder({ ...saved.deps, getMeteredPricePeriods: hourlyTestPrices });
    first.observe([diag], 0, plans);
    first.observe([diag], HOUR_MS / 2, plans);
    first.flushIfDirty();
    const stored = saved.savedMeteredDelivery();
    expect(stored[0]?.run).toEqual(run);
    const local = buildPersistDeps();
    const events = vi.fn();
    let readable = false;
    const second = new DeferredObjectivePlanHistoryRecorder({
      ...local.deps, getMeteredPricePeriods: hourlyTestPrices,
      load: () => ({ snapshot: { version: 7, entries: [] }, persistenceSafe: readable,
        meteredDeliveryStates: readable ? stored : [] }),
    });
    local.deps.endedBus.onEnded(events);
    second.observe([diag], HOUR_MS, plans);
    second.observe([diag], deadlineAtMs, plans);
    expect(second.flushIfDirty()).toBe(false);
    readable = true;
    expect(second.flushIfDirty()).toBe(true);
    expect(local.saved()?.entries).toMatchObject([{ deliveredKWh: 1.5, totalCost: 1.5, outcome: 'met' }]);
    expect(local.savedMeteredDelivery()).toEqual([]);
    expect(events).toHaveBeenCalledTimes(1);

    // A restart after a successful history write but a failed metered-row deletion.
    const before = buildPersistDeps(local.saved()!, stored);
    const third = new DeferredObjectivePlanHistoryRecorder(before.deps);
    before.deps.endedBus.onEnded(events);
    third.observe([diag], deadlineAtMs, plans);
    third.flushIfDirty();
    expect(before.saved()?.entries).toMatchObject([{ deliveredKWh: 1.5, totalCost: 1.5 }]);
    expect(events).toHaveBeenCalledTimes(1);
  });

  it('silently replaces an offline backfill when its saved run becomes readable after expiry', () => {
    const saved = buildPersistDeps();
    const first = new DeferredObjectivePlanHistoryRecorder({ ...saved.deps, getMeteredPricePeriods: hourlyTestPrices });
    first.observe([diag], 0, plans);
    first.observe([diag], HOUR_MS, plans);
    first.flushIfDirty();
    const local = buildPersistDeps();
    let readable = false;
    const second = new DeferredObjectivePlanHistoryRecorder({
      ...local.deps,
      load: () => ({ snapshot: { version: 7, entries: [] }, persistenceSafe: readable,
        meteredDeliveryStates: readable ? saved.savedMeteredDelivery() : [] }),
    });
    const events = vi.fn();
    local.deps.endedBus.onEnded(events);
    second.finalizeElapsedDeadline(deviceId, deadlineAtMs, goal);
    expect(second.getUserHistoryEntries()).toMatchObject([{ discoveredFrom: 'backfill' }]);
    readable = true;
    second.flushIfDirty();
    expect(second.getUserHistoryEntries()).toMatchObject([{
      outcome: 'met', discoveredFrom: 'observation', deliveredKWh: 1, totalCost: 1,
    }]);
    expect(events).not.toHaveBeenCalled();
    expect(local.savedMeteredDelivery()).toEqual([]);
  });

  it('keeps the durable observation and adds only unseen price periods for that run', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder({ ...deps, getMeteredPricePeriods: hourlyTestPrices });
    recorder.observe([diag], 0, plans);
    recorder.observe([diag], HOUR_MS, plans);
    recorder.finalizeElapsedDeadline(deviceId, deadlineAtMs, goal);
    const [durable] = recorder.getHistorySnapshot().entries;
    const period = durable.hourlyContributions![0];
    const local = { ...durable, id: 'local', deliveredKWh: 2, totalCost: 2, hourlyContributions: [
      period, { ...period, atMs: HOUR_MS, endsAtMs: deadlineAtMs },
    ] };
    const merged = mergeRecoveredEntries([durable], [local, local]);
    expect(merged).toMatchObject([{ id: durable.id, deliveredKWh: 2, totalCost: 2 }]);
    expect(mergeRecoveredEntries(merged, [{ ...local, run: { ...run, historyRunId: 'next' } }])).toHaveLength(2);
  });
});

describe('DeferredObjectivePlanHistoryRecorder', () => {
  it('exposes the live in-progress trajectory (start progress + sorted samples) for an open run', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 58 })], 3 * HOUR_MS, createEmptyActivePlans());

    const trajectory = recorder.getInProgressTrajectory('dev');
    expect(trajectory).not.toBeNull();
    expect(trajectory!.startProgressValue).toBe(50);
    // One sample per occupied 15-minute bucket, sorted ascending by atMs.
    expect(trajectory!.progressSamples.map((s) => s.value)).toEqual([50, 58]);
    const ats = trajectory!.progressSamples.map((s) => s.atMs);
    expect(ats).toEqual([...ats].sort((a, b) => a - b));

    // Reading does not mutate or finalize the open record.
    expect(recorder.getInProgressTrajectory('absent')).toBeNull();
  });

  it('finalizes a run as `met` when status reaches satisfied during the horizon', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 60 })], 3 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      currentValue: 65,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], 4 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans()); // deadline-passed sweep
    recorder.flushIfDirty();

    const persisted = saved();
    expect(persisted?.entries).toHaveLength(1);
    const entry = persisted!.entries[0]!;
    expect(entry.outcome).toBe('met');
    expect(entry.metAtMs).toBe(4 * HOUR_MS);
    expect(entry.startProgressValue).toBe(50);
    expect(entry.finalProgressValue).toBe(65);
    expect(entry.finalizedAtMs).toBe(6 * HOUR_MS);
  });

  it('does not keep a run met when progress drops below target before the deadline', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      currentValue: 65,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], 3 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      currentValue: 60,
      trajectory: { kind: 'resolved', status: 'on_track' },
      horizonPlan: makeHorizon({ status: 'on_track', statusDetail: 'planned_with_margin' }),
    })], 5 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans());
    recorder.flushIfDirty();

    const entry = saved()!.entries[0]!;
    expect(entry.outcome).toBe('missed');
    expect(entry.metAtMs).toBeNull();
    expect(entry.finalProgressValue).toBe(60);
  });

  it('clears a met run when fresh progress drops below target during an unknown cycle', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      currentValue: 65,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], 0, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      currentValue: 60,
      trajectory: { kind: 'unavailable', reasonCode: 'objective_missing_price_horizon' },
      reasonCode: 'objective_missing_price_horizon',
      horizonPlan: undefined,
    })], 5 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans());
    recorder.flushIfDirty();

    const entry = saved()!.entries[0]!;
    expect(entry.outcome).toBe('missed');
    expect(entry.metAtMs).toBeNull();
    expect(entry.finalProgressValue).toBe(60);
  });

  it('clears a met run when fresh progress drops below target while price planning is disabled', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      currentValue: 65,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], 0, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      currentValue: 60,
      trajectory: { kind: 'unavailable', reasonCode: 'objective_price_feature_disabled' },
      reasonCode: 'objective_price_feature_disabled',
      horizonPlan: undefined,
    })], 5 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans());
    recorder.flushIfDirty();

    const entry = saved()!.entries[0]!;
    expect(entry.outcome).toBe('missed');
    expect(entry.metAtMs).toBeNull();
    expect(entry.finalProgressValue).toBe(60);
  });

  it('keeps the last met marker when an unknown cycle only has stale progress', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      currentValue: 65,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], 0, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      currentValue: 60,
      trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' },
      reasonCode: 'objective_progress_stale',
      horizonPlan: undefined,
    })], 5 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans());
    recorder.flushIfDirty();

    const entry = saved()!.entries[0]!;
    expect(entry.outcome).toBe('met');
    expect(entry.metAtMs).toBe(0);
    expect(entry.finalProgressValue).toBe(65);
  });

  it('records the later met time when progress recovers before the deadline', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      currentValue: 65,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], 2 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      currentValue: 60,
      trajectory: { kind: 'resolved', status: 'on_track' },
      horizonPlan: makeHorizon({ status: 'on_track', statusDetail: 'planned_with_margin' }),
    })], 3 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      currentValue: 66,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], 5 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans());
    recorder.flushIfDirty();

    const entry = saved()!.entries[0]!;
    expect(entry.outcome).toBe('met');
    expect(entry.metAtMs).toBe(5 * HOUR_MS);
    expect(entry.finalProgressValue).toBe(66);
  });

  describe('restoring completion history', () => {
    const deadlineAtMs = 6 * HOUR_MS;
    const plans = createEmptyActivePlans();
    const observeTemperature = (
      recorder: DeferredObjectivePlanHistoryRecorder,
      atMs: number,
      currentTemperatureC: number | null,
      targetTemperatureC = 65,
      completion?: TaskEvaluation['completion'],
    ): void => recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs, currentValue: currentTemperatureC, targetValue: targetTemperatureC,
      ...(completion === undefined ? {} : { completion }),
    })], atMs, plans);
    const saveCompletedRun = (stalled = false): ReturnType<typeof buildPersistDeps> => {
      const persisted = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      observeTemperature(recorder, 0, 50);
      observeTemperature(recorder, HOUR_MS, stalled ? 62 : 65, 65,
        stalled ? acceptedThermalCompletion : undefined);
      expect(recorder.flushIfDirty()).toBe(true);
      return persisted;
    };
    const finish = (
      recorder: DeferredObjectivePlanHistoryRecorder,
      persisted: ReturnType<typeof buildPersistDeps>,
    ): DeferredObjectivePlanHistoryRecord => {
      recorder.observe([], deadlineAtMs, plans);
      recorder.flushIfDirty();
      return persisted.saved()!.entries[0]!;
    };

    it('keeps the earlier completion time when the first restored reading is satisfied', () => {
      const persisted = saveCompletedRun();
      expect(persisted.savedMeteredDelivery()[0]?.completion?.metAtMs).toBe(HOUR_MS);
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      observeTemperature(recorder, 4 * HOUR_MS, 66);
      expect(finish(recorder, persisted)).toMatchObject({
        outcome: 'met', metAtMs: HOUR_MS, finalProgressValue: 66,
      });
    });

    it('restores a completion through unavailable startup readings', () => {
      const persisted = saveCompletedRun(true);
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      observeTemperature(recorder, 4 * HOUR_MS, null);
      observeTemperature(recorder, 5 * HOUR_MS, null);
      expect(finish(recorder, persisted)).toMatchObject({
        outcome: 'met', metAtMs: HOUR_MS, metReason: 'stalled', finalProgressValue: 62,
      });
    });

    it('lets the live observer confirm the same accepted plateau on the first restored tick', () => {
      const persisted = saveCompletedRun(true);
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      const objective = {
        kind: 'temperature' as const, enabled: true, enforcement: 'soft' as const,
        targetTemperatureC: 65, deadlineAtMs,
      };
      const { completion } = assessTaskProgress(objective, {
        reasonCode: null, remainingUnits: 4, currentValue: 61, progressDirection: 'increasing',
      }, { kind: 'accepted', evidence: acceptedThermalCompletion.evidence });
      expect(completion.kind).toBe('accepted_near_target');
      observeTemperature(recorder, 4 * HOUR_MS, 61, 65, completion);
      observeTemperature(recorder, 5 * HOUR_MS, 60, 65, completion);
      expect(finish(recorder, persisted)).toMatchObject({
        outcome: 'met', metAtMs: HOUR_MS, metReason: 'stalled', finalProgressValue: 62,
      });
    });

    it('preserves the prior reading when a reached target becomes an accepted plateau', () => {
      const persisted = saveCompletedRun();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      observeTemperature(recorder, 4 * HOUR_MS, 62, 65, acceptedThermalCompletion);
      expect(finish(recorder, persisted)).toMatchObject({
        outcome: 'met', metAtMs: HOUR_MS, metReason: 'stalled', finalProgressValue: 65,
      });
    });

    it('uses a newly reached target after an accepted plateau', () => {
      const persisted = saveCompletedRun(true);
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      observeTemperature(recorder, 4 * HOUR_MS, 66);
      expect(finish(recorder, persisted)).toMatchObject({
        outcome: 'met', metAtMs: HOUR_MS, finalProgressValue: 66,
      });
      expect(persisted.saved()!.entries[0]?.metReason).toBeUndefined();
    });

    it('consumes the saved run on clear before observation and starts a recreated task afresh', () => {
      const savedRun = saveCompletedRun().savedMeteredDelivery()[0]!;
      const persisted = buildPersistDeps(undefined, [{
        ...savedRun, deliveredKWh: 3, capture: { ...savedRun.capture!, hasDeliveryContribution: true },
      }]);
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      recorder.finalizeForUserChange('dev', 3 * HOUR_MS, 'abandoned');
      recorder.flushIfDirty();
      expect(persisted.saved()!.entries[0]).toMatchObject({
        outcome: 'met', metAtMs: HOUR_MS, deliveredKWh: 3,
      });
      expect(persisted.savedMeteredDelivery()).toEqual([]);
      observeTemperature(recorder, 4 * HOUR_MS, 55);
      observeTemperature(recorder, 5 * HOUR_MS, 66);
      recorder.observe([], deadlineAtMs, plans);
      recorder.flushIfDirty();
      expect(persisted.saved()!.entries).toHaveLength(2);
      expect(persisted.saved()!.entries[1]).toMatchObject({
        outcome: 'met', metAtMs: 5 * HOUR_MS, startProgressValue: 55,
      });
    });

    it.each(['abandoned', 'replaced'] as const)('refreshes a restored run before %s finalization', (reason) => {
      const persisted = saveCompletedRun();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      const evaluation = makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 55 }).evaluation;
      recorder.finalizeForUserChange('dev', 3 * HOUR_MS, reason, evaluation);
      recorder.flushIfDirty();
      expect(persisted.saved()!.entries[0]).toMatchObject({
        outcome: reason, metAtMs: null, finalProgressValue: 55,
      });
      expect(persisted.savedMeteredDelivery()).toEqual([]);
    });

    it('finalizes an elapsed restored completion and keeps future restored rows', () => {
      const savedRun = saveCompletedRun().savedMeteredDelivery()[0]!;
      const future = { ...savedRun, deadlineAtMs: 8 * HOUR_MS };
      const persisted = buildPersistDeps(undefined, [savedRun, future]);
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      recorder.finalizeElapsedDeadline('dev', deadlineAtMs);
      recorder.flushIfDirty();
      expect(persisted.saved()!.entries[0]).toMatchObject({ outcome: 'met', metAtMs: HOUR_MS });
      expect(persisted.savedMeteredDelivery()).toEqual([future]);
    });

    it('retains saved delivery when an expired goal has no new progress reading', () => {
      const savedRun = saveCompletedRun().savedMeteredDelivery()[0]!;
      const persisted = buildPersistDeps(undefined, [{ ...savedRun, capture: undefined, completion: undefined }]);
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      recorder.finalizeElapsedDeadline('dev', deadlineAtMs, {
        enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 65, deadlineAtMs,
      });
      recorder.flushIfDirty();
      expect(persisted.saved()!.entries).toEqual([
        expect.objectContaining({ deviceId: 'dev', deadlineAtMs, outcome: 'abandoned',
          finalProgressValue: null, deliveredKWh: savedRun.deliveredKWh }),
      ]);
      expect(persisted.savedMeteredDelivery()).toEqual([]);
    });

    it('clears a restored completion when a trusted reading reopens the task', () => {
      const persisted = saveCompletedRun(true);
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      observeTemperature(recorder, 4 * HOUR_MS, 55);
      recorder.flushIfDirty();
      expect(persisted.savedMeteredDelivery()[0]?.completion).toBeUndefined();
      observeTemperature(recorder, 5 * HOUR_MS, 65);
      expect(finish(recorder, persisted)).toMatchObject({
        outcome: 'met', metAtMs: 5 * HOUR_MS,
      });
    });

    it('does not restore completion for a replacement goal at the same deadline', () => {
      const persisted = saveCompletedRun();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      observeTemperature(recorder, 4 * HOUR_MS, 65, 60);
      finish(recorder, persisted);
      expect(persisted.saved()?.entries).toContainEqual(expect.objectContaining({
        outcome: 'met', targetValue: 60, metAtMs: 4 * HOUR_MS,
      }));
    });

    it('restores the saved time when the first diagnostic arrives after the deadline', () => {
      const persisted = saveCompletedRun();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      observeTemperature(recorder, deadlineAtMs + 1000, 65);
      recorder.flushIfDirty();
      expect(persisted.saved()!.entries[0]).toMatchObject({
        outcome: 'met', metAtMs: HOUR_MS,
      });
    });

    it.each([false, true])('merges late persistence recovery (trusted regression: %s)', (regressed) => {
      const persisted = saveCompletedRun();
      let recovered = false;
      const recorder = new DeferredObjectivePlanHistoryRecorder({
        ...persisted.deps,
        load: () => recovered
          ? persisted.deps.load()
          : { snapshot: { version: 7, entries: [] }, persistenceSafe: false, meteredDeliveryStates: [] },
      });
      observeTemperature(recorder, 3 * HOUR_MS, null);
      observeTemperature(recorder, 4 * HOUR_MS, regressed ? 60 : 65);
      observeTemperature(recorder, 5 * HOUR_MS, 65);
      recovered = true;
      recorder.flushIfDirty();
      expect(finish(recorder, persisted)).toMatchObject({
        outcome: 'met', metAtMs: regressed ? 5 * HOUR_MS : HOUR_MS,
      });
    });
  });

  it('records an energy run in kWh', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 8 * HOUR_MS;
    // An energy task: its progress is the energy fed so far (`currentValue`),
    // with no temperature or percent column.
    const energyDiag = (
      deliveredKWh: number,
      overrides: Pick<Partial<Parameters<typeof makeDiag>[0]>, 'trajectory' | 'horizonPlan'> = {},
    ): DeferredObjectiveDiagnostic => {
      return makeDiag({
        objectiveKind: 'energy',
        deviceId: 'relay',
        deadlineAtMs,
        objectiveId: 'relay:energy',
        currentValue: deliveredKWh,
        targetValue: 16,
        kwhPerUnitSource: 'exact',
        ...overrides,
      });
    };

    recorder.observe([energyDiag(0)], 0, createEmptyActivePlans());
    recorder.observe([energyDiag(8)], 3 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([energyDiag(16, {
      trajectory: { kind: 'resolved', status: 'satisfied' },
      horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], 5 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], deadlineAtMs, createEmptyActivePlans());
    recorder.flushIfDirty();

    const entry = saved()!.entries[0]!;
    expect(entry).toMatchObject({
      outcome: 'met',
      targetValue: 16,
      startProgressValue: 0,
      finalProgressValue: 16,
    });
  });

  it('finalizes as `missed` when the deadline passes with progress below target', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 55 })], 3 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans()); // deadline-passed sweep, target was 65 °C
    recorder.flushIfDirty();

    const entry = saved()!.entries[0]!;
    expect(entry.outcome).toBe('missed');
    expect(entry.metAtMs).toBeNull();
    expect(entry.finalProgressValue).toBe(55);
  });

  it.each([
    { finalC: 64.5, expectedOutcome: 'met' },
    { finalC: 64.4, expectedOutcome: 'missed' },
  ] as const)('records a heating run that ends at $finalC °C of a 65 °C target as $expectedOutcome', ({
    finalC, expectedOutcome,
  }) => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
    recorder.observe(
      [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: finalC })], 5 * HOUR_MS, createEmptyActivePlans(),
    );
    recorder.observe([], deadlineAtMs, createEmptyActivePlans());
    recorder.flushIfDirty();

    const entry = saved()!.entries[0]!;
    expect(entry.outcome).toBe(expectedOutcome);
    expect(entry.metAtMs).toBeNull();
    expect(entry.finalProgressValue).toBe(finalC);
  });

  it.each([
    { finalPercent: 79, expectedOutcome: 'met' },
    { finalPercent: 78, expectedOutcome: 'missed' },
  ] as const)('records a car that ends at $finalPercent % of an 80 % target as $expectedOutcome', ({
    finalPercent, expectedOutcome,
  }) => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 9 * HOUR_MS;
    const evDiag = (currentPercent: number): DeferredObjectiveDiagnostic => makeDiag({
      deviceId: 'ev',
      deadlineAtMs,
      objectiveKind: 'ev_soc',
      objectiveId: 'ev:ev_soc',
      targetValue: 80,
      currentValue: currentPercent,
      trajectory: { kind: 'resolved', status: 'on_track' },
    });

    recorder.observe([evDiag(35)], 0, createEmptyActivePlans());
    recorder.observe([evDiag(finalPercent)], 8 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], deadlineAtMs, createEmptyActivePlans());
    recorder.flushIfDirty();

    expect(saved()!.entries[0]!.outcome).toBe(expectedOutcome);
  });

  it.each([
    { finalKWh: 6.96, expectedOutcome: 'met' },
    { finalKWh: 6.89, expectedOutcome: 'missed' },
  ] as const)('records an energy run that ends at $finalKWh of 7 kWh as $expectedOutcome', ({
    finalKWh, expectedOutcome,
  }) => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;
    const energyDiag = (deliveredKWh: number): DeferredObjectiveDiagnostic => {
      return makeDiag({
        objectiveKind: 'energy',
        deviceId: 'relay',
        deadlineAtMs,
        objectiveId: 'relay:energy',
        currentValue: deliveredKWh,
        targetValue: 7,
        kwhPerUnitSource: 'exact',
      });
    };

    recorder.observe([energyDiag(0)], 0, createEmptyActivePlans());
    recorder.observe([energyDiag(finalKWh)], 5 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], deadlineAtMs, createEmptyActivePlans());
    recorder.flushIfDirty();

    expect(saved()!.entries[0]!.outcome).toBe(expectedOutcome);
  });

  it.each([
    { currentTemperatureC: 24, expectedOutcome: 'missed' },
    { currentTemperatureC: 22.5, expectedOutcome: 'met' },
    { currentTemperatureC: 20, expectedOutcome: 'met' },
  ] as const)(
    'classifies cooling progress at $currentTemperatureC °C against a 22 °C target as $expectedOutcome',
    ({ currentTemperatureC, expectedOutcome }) => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      const coolingDiag = (temperatureC: number): DeferredObjectiveDiagnostic => makeDiag({
        deviceId: 'cooling-device',
        deadlineAtMs,
        objectiveId: 'cooling-device:temperature',
        progressDirection: 'decreasing',
        currentValue: temperatureC,
        targetValue: 22,
        reachableTargetValue: 22,
      });

      recorder.observe([coolingDiag(26)], 0, createEmptyActivePlans());
      recorder.observe([coolingDiag(currentTemperatureC)], 5 * HOUR_MS, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      expect(saved()!.entries[0]!.outcome).toBe(expectedOutcome);
    },
  );

  it('does not mark a cooling task met from a stall above its lower target', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;
    const coolingDiag = (temperatureC: number): DeferredObjectiveDiagnostic => makeDiag({
      deviceId: 'cooling-device',
      deadlineAtMs,
      objectiveId: 'cooling-device:temperature',
      progressDirection: 'decreasing',
      currentValue: temperatureC,
      targetValue: 22,
      reachableTargetValue: 22,
    });

    recorder.observe([coolingDiag(26)], 0, createEmptyActivePlans());
    recorder.observe([coolingDiag(25)], 5 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], deadlineAtMs, createEmptyActivePlans());
    recorder.flushIfDirty();

    expect(saved()!.entries[0]!.outcome).toBe('missed');
    expect(saved()!.entries[0]!.metReason).toBeUndefined();
  });

  it('publishes ended events to the bus on finalization for met / missed / abandoned only', () => {
    // Three runs in parallel: one reaches target, one misses, one disappears.
    // A fourth user-replace and a backfilled entry must stay quiet.
    const events: Array<{ deviceId: string; outcome: string }> = [];
    const { deps: persist } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder({
      ...persist,
      endedBus: {
        publish: (event) => events.push({ deviceId: event.deviceId, outcome: event.outcome }),
        onEnded: () => () => undefined,
      },
    });
    const deadlineAtMs = 6 * HOUR_MS;

    // met: hits target during the run.
    recorder.observe([makeDiag({
      deviceId: 'met-dev', deadlineAtMs, trajectory: { kind: 'resolved', status: 'satisfied' }, currentValue: 70,
    })], HOUR_MS, createEmptyActivePlans());
    // missed: progress stays below target until the deadline sweep.
    recorder.observe([makeDiag({
      deviceId: 'missed-dev', deadlineAtMs, currentValue: 55,
    })], HOUR_MS, createEmptyActivePlans());
    // abandoned-via-user: cleared explicitly.
    recorder.observe([makeDiag({ deviceId: 'abandoned-dev', deadlineAtMs })], HOUR_MS, createEmptyActivePlans());
    recorder.finalizeForUserChange('abandoned-dev', 2 * HOUR_MS, 'abandoned');
    // replaced-via-user: must NOT publish (run continues under new params).
    recorder.observe([makeDiag({ deviceId: 'replaced-dev', deadlineAtMs })], HOUR_MS, createEmptyActivePlans());
    recorder.finalizeForUserChange('replaced-dev', 2 * HOUR_MS, 'replaced');
    // Deadline sweep finalizes the met and missed runs.
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans());

    expect(events).toEqual([
      { deviceId: 'abandoned-dev', outcome: 'abandoned' },
      { deviceId: 'met-dev', outcome: 'succeeded' },
      { deviceId: 'missed-dev', outcome: 'missed' },
    ]);

    // Backfill entries describe deadlines that elapsed before PELS observed
    // them — they must never reach the bus retroactively.
    recorder.backfillFromConfig([{
      deviceId: 'backfill-dev',
      deadlineAtMs: 5 * HOUR_MS,
      targetValue: 65,
    }], 0, 7 * HOUR_MS);
    expect(events).toHaveLength(3);
  });

  it('finalizes as `abandoned` when the diagnostic disappears before the deadline', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs })], 0, createEmptyActivePlans());
    // Diagnostic stops appearing at hour 1; abandon grace is 1 hour, so by hour 3 the run is abandoned.
    recorder.observe([], 3 * HOUR_MS, createEmptyActivePlans());
    recorder.flushIfDirty();

    const entry = saved()!.entries[0]!;
    expect(entry.outcome).toBe('abandoned');
    expect(entry.finalizedAtMs).toBe(3 * HOUR_MS);
  });

  it('keeps an in-progress run alive across transient unknown statuses', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
    // Two cycles of unknown — should refresh lastSeenAtMs so the abandon grace doesn't trip.
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs, trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' }, horizonPlan: undefined,
    })], HOUR_MS, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs, trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' }, horizonPlan: undefined,
    })], 2 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs, currentValue: 65, trajectory: { kind: 'resolved', status: 'satisfied' },
      horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], 3 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans());
    recorder.flushIfDirty();

    const entries = saved()!.entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.outcome).toBe('met');
  });

  it('treats two diagnostics with different deadlineAtMs as separate runs', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);

    // Day 1: deadline at 6h, goal met.
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, currentValue: 50 })], 0, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, currentValue: 65, trajectory: { kind: 'resolved', status: 'satisfied' },
      horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], 4 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans()); // first run finalized.
    // Day 2: new deadline at 30h, goal missed.
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 30 * HOUR_MS, currentValue: 50 })], 24 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], 30 * HOUR_MS, createEmptyActivePlans());
    recorder.flushIfDirty();

    const entries = saved()!.entries;
    expect(entries).toHaveLength(2);
    expect(entries[0]!.outcome).toBe('met');
    expect(entries[0]!.deadlineAtMs).toBe(6 * HOUR_MS);
    expect(entries[1]!.outcome).toBe('missed');
    expect(entries[1]!.deadlineAtMs).toBe(30 * HOUR_MS);
  });

  it('caps the rolling buffer to 30 entries, dropping the oldest', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    for (let i = 0; i < 35; i += 1) {
      const dayStart = i * 24 * HOUR_MS;
      const deadline = dayStart + 6 * HOUR_MS;
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: deadline })], dayStart, createEmptyActivePlans());
      recorder.observe([], deadline, createEmptyActivePlans());
    }
    recorder.flushIfDirty();

    const entries = saved()!.entries;
    expect(entries).toHaveLength(30);
    // Oldest entry should now be from cycle index 5 (35 total - 30 kept).
    expect(entries[0]!.deadlineAtMs).toBe(5 * 24 * HOUR_MS + 6 * HOUR_MS);
    expect(entries[entries.length - 1]!.deadlineAtMs).toBe(34 * 24 * HOUR_MS + 6 * HOUR_MS);
  });

  it('keeps preparation history separate from user history and endings through restart and same-goal takeover', () => {
    const { deps, saved, savedMeteredDelivery } = buildPersistDeps();
    const ended = vi.fn();
    deps.endedBus.onEnded(ended);
    const plans = createEmptyActivePlans();
    const deadlineAtMs = 6 * HOUR_MS;
    const preparation = { scheduleId: 'morning', occurrenceKey: '1970-01-01|06:00', atMs: deadlineAtMs, mode: 'Home' };
    const beforeRestart = new DeferredObjectivePlanHistoryRecorder(deps);
    beforeRestart.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 65, preparation })],
      HOUR_MS, plans);
    expect(beforeRestart.flushIfDirty()).toBe(true);
    expect(savedMeteredDelivery().filter((row) => parsePersistedMeteredDeliveryState(row) !== undefined)).toEqual([
      expect.objectContaining({ preparation }),
    ]);

    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 65 })], 2 * HOUR_MS, plans);
    expect(recorder.getUserHistoryEntries()).toEqual([]);
    expect(ended).not.toHaveBeenCalled();
    recorder.observe([], deadlineAtMs, plans);
    expect(recorder.flushIfDirty()).toBe(true);

    expect(parseDeferredObjectivePlanHistory(saved())).toMatchObject({
      state: 'resolved',
      snapshot: { entries: [{ preparation, metAtMs: HOUR_MS }, { metAtMs: 2 * HOUR_MS }] },
    });
    expect(recorder.getUserHistoryEntries()).toEqual([expect.objectContaining({ metAtMs: 2 * HOUR_MS })]);
    expect(ended).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      outcome: 'succeeded', metAtMs: 2 * HOUR_MS,
    }));
  });

  it('caps preparation entries without evicting a user task', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const plans = createEmptyActivePlans();
    recorder.observe([makeDiag({ deviceId: 'user-device', deadlineAtMs: HOUR_MS })], 0, plans);
    recorder.observe([], HOUR_MS, plans);
    for (let day = 1; day <= 31; day += 1) {
      const atMs = (day * 24 + 6) * HOUR_MS;
      const occurrenceKey = `${new Date(atMs).toISOString().slice(0, 10)}|06:00`;
      recorder.observe([makeDiag({
        deviceId: 'prep-device', deadlineAtMs: atMs,
        preparation: { scheduleId: 'morning', occurrenceKey, atMs, mode: 'Home' },
      })], atMs - HOUR_MS, plans);
      recorder.observe([], atMs, plans);
    }

    expect(recorder.getHistorySnapshot().entries).toHaveLength(31);
    expect(recorder.getUserHistoryEntries()).toEqual([expect.objectContaining({ deviceId: 'user-device' })]);
  });

  it('does not start a new record when the diagnostic\'s deadline has already passed', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);

    // Diagnostic shows up with a deadline that is already in the past relative to nowMs.
    // Without the guard this would start a record and immediately finalize it on the same
    // cycle, leaving a garbage entry behind.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 5 * HOUR_MS,
    })], 6 * HOUR_MS, createEmptyActivePlans());
    recorder.flushIfDirty();

    expect(saved()).toBeNull();
  });

  it('starts a record on first sight of an unknown-status diagnostic with a future deadline', () => {
    // Models the price-horizon-missing case: the diagnostic exists with valid deadline + target
    // + current progress but never becomes plannable. Pre-fix, the recorder dropped these on
    // the floor; now they should finalize as `missed` (progress below target) when the deadline
    // passes.
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs, currentValue: 19, trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' },
      reasonCode: 'objective_missing_price_horizon', horizonPlan: undefined,
    })], 0, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs, currentValue: 22, trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' },
      reasonCode: 'objective_missing_price_horizon', horizonPlan: undefined,
    })], 3 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans());
    recorder.flushIfDirty();

    const entries = saved()!.entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.outcome).toBe('missed');
    expect(entries[0]!.startProgressValue).toBe(19);
    expect(entries[0]!.finalProgressValue).toBe(22); // Unknown planning status does not invalidate trusted progress.
    expect(entries[0]!.discoveredFrom).toBe('observation');
    expect(entries[0]!.observedIntervals.length).toBeGreaterThan(0);
  });

  it('does not anchor startProgress on a stale first reading; backfills from the first trustworthy one', () => {
    // The first observed diagnostic carries a stale reading (value present but
    // flagged `objective_progress_stale`). Seeding `startProgressC` from it would
    // make a wrong anchor sticky and could flip the directional miss attribution
    // (final − start) to `no_delivery`. The start must instead adopt the first
    // trustworthy reading (18 °C), not the stale 50 °C.
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs, currentValue: 50, trajectory: { kind: 'resolved', status: 'cannot_meet' },
      reasonCode: 'objective_progress_stale',
    })], 0, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs, currentValue: 18, trajectory: { kind: 'resolved', status: 'cannot_meet' },
    })], 2 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans());
    recorder.flushIfDirty();

    const entry = saved()!.entries[0]!;
    expect(entry.startProgressValue).toBe(18);
    expect(entry.startProgressValue).not.toBe(50);
  });

  it('leaves startProgress null when no cycle is ever trustworthy (no false anchor)', () => {
    // Every read is stale, so the start anchor never gets a trustworthy value.
    // It must stay null rather than sticking on a stale reading — a null start
    // disables the directional `final − start` miss-attribution check (see
    // deferredPlanHistoryAttribution: `resolveNoDelivery` returns false on null
    // progress), so the run can never be falsely attributed to `no_delivery`.
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs, currentValue: 50, trajectory: { kind: 'resolved', status: 'cannot_meet' },
      reasonCode: 'objective_progress_stale',
    })], 0, createEmptyActivePlans());
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs, currentValue: 51, trajectory: { kind: 'resolved', status: 'cannot_meet' },
      reasonCode: 'objective_progress_stale',
    })], 3 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans());
    recorder.flushIfDirty();

    expect(saved()!.entries[0]!.startProgressValue).toBeNull();
  });

  it('records a `met` entry when the device is already at target across an unknown-throughout window', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs, currentValue: 66, trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' },
      reasonCode: 'objective_missing_price_horizon', horizonPlan: undefined,
    })], 0, createEmptyActivePlans());
    recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans());
    recorder.flushIfDirty();

    const entries = saved()!.entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.outcome).toBe('met');
  });

  const dayMs = 24 * HOUR_MS;
  const deadlineA = 100 * dayMs;
  const deadlineB = 101 * dayMs;
  const deadlineC = 102 * dayMs;

  it('backfillFromConfig synthesizes one abandoned entry per missed one-shot deadline', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    recorder.backfillFromConfig(
      [
        {
          deviceId: 'dev_a',
          deadlineAtMs: deadlineA,
          targetValue: 65,
        },
        {
          deviceId: 'dev_b',
          deadlineAtMs: deadlineC,
          targetValue: 28,
        },
      ],
      deadlineA - HOUR_MS,
      deadlineC + HOUR_MS,
    );
    recorder.flushIfDirty();

    const entries = saved()!.entries;
    expect(entries.map((e) => e.deadlineAtMs).sort((a, b) => a - b)).toEqual([deadlineA, deadlineC]);
    for (const entry of entries) {
      expect(entry.outcome).toBe('abandoned');
      expect(entry.discoveredFrom).toBe('backfill');
      expect(entry.observedIntervals).toEqual([]);
    }
  });

  it('backfillFromConfig skips configs whose deadlineAtMs is outside (fromMs, toMs]', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    recorder.backfillFromConfig(
      [
        // Inside window — included.
        {
          deviceId: 'in_window',
          deadlineAtMs: deadlineB,
          targetValue: 65,
        },
        // At fromMs (strict >) — excluded.
        {
          deviceId: 'on_lower_boundary',
          deadlineAtMs: deadlineA,
          targetValue: 65,
        },
        // Past toMs — excluded.
        {
          deviceId: 'future',
          deadlineAtMs: deadlineC + HOUR_MS,
          targetValue: 65,
        },
      ],
      deadlineA,
      deadlineC,
    );
    recorder.flushIfDirty();

    expect(saved()!.entries.map((e) => e.deviceId)).toEqual(['in_window']);
  });

  it('backfillFromConfig is idempotent across repeated calls', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    const configs = [{
      deviceId: 'dev',
      deadlineAtMs: deadlineA,
      targetValue: 65,
    }];
    recorder.backfillFromConfig(configs, deadlineA - HOUR_MS, deadlineA + HOUR_MS);
    recorder.backfillFromConfig(configs, deadlineA - HOUR_MS, deadlineA + HOUR_MS);
    recorder.flushIfDirty();
    expect(saved()!.entries).toHaveLength(1);
  });

  it('backfillFromConfig does not overwrite an observed entry for the same deadline', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
    // Observe and finalize one deadline naturally.
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: deadlineA, currentValue: 65,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], deadlineA - HOUR_MS, createEmptyActivePlans());
    recorder.observe([], deadlineA, createEmptyActivePlans());
    recorder.backfillFromConfig(
      [{
        deviceId: 'dev',
        deadlineAtMs: deadlineA,
        targetValue: 65,
      }],
      deadlineA - HOUR_MS,
      deadlineA + HOUR_MS,
    );
    recorder.flushIfDirty();
    const entries = saved()!.entries.filter((e) => e.deadlineAtMs === deadlineA);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.discoveredFrom).toBe('observation');
    expect(entries[0]!.outcome).toBe('met');
  });

  it('keeps the recorder dirty and returns false from flushIfDirty when save fails', () => {
    // Save failure must not move the recorder into a clean state — otherwise the watermark
    // in appInit would advance past entries that never landed on disk.
    let saveCalls = 0;
    const recorder = new DeferredObjectivePlanHistoryRecorder({
      ...inertPlanHistoryDeps(),
      load: () => ({ snapshot: { version: 7, entries: [] }, persistenceSafe: true, meteredDeliveryStates: [] }),
      save: () => {
        saveCalls += 1;
        return false;
      },
    });
    const deadlineAtMs = 6 * HOUR_MS;
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
    recorder.observe([], deadlineAtMs, createEmptyActivePlans());
    expect(recorder.isDirty()).toBe(true);
    expect(recorder.flushIfDirty()).toBe(false);
    expect(recorder.isDirty()).toBe(true);
    // A second flush attempt retries the save callback rather than silently skipping.
    expect(recorder.flushIfDirty()).toBe(false);
    expect(saveCalls).toBe(2);
  });

  it('hydrates recovered durable history on a clean lifecycle flush without writing', () => {
    const durable: DeferredObjectivePlanHistoryRecord = {
      deliveryExplanation: { kind: 'legacy_unrecorded' },
      id: 'durable-after-recovery',
      deviceId: 'dev',
      targetValue: 65,
      deadlineAtMs: 2 * HOUR_MS,
      startedAtMs: HOUR_MS,
      finalizedAtMs: 2 * HOUR_MS,
      startProgressValue: 50,
      finalProgressValue: 65,
      initialEnergyNeededKWh: 22.5,
      outcome: 'met',
      metAtMs: 2 * HOUR_MS - 1,
      usedDeadlineReserve: false,
      observedIntervals: [{ fromMs: HOUR_MS, toMs: 2 * HOUR_MS }],
      discoveredFrom: 'observation',
      originalPlan: null,
      finalPlan: null,
    };
    let recovered = false;
    let saveCalls = 0;
    const recorder = new DeferredObjectivePlanHistoryRecorder({
      ...inertPlanHistoryDeps(),
      load: () => recovered
        ? { snapshot: { version: 7, entries: [durable] }, persistenceSafe: true, meteredDeliveryStates: [] }
        : { snapshot: { version: 7, entries: [] }, persistenceSafe: false, meteredDeliveryStates: [] },
      save: () => { saveCalls += 1; return true; },
    });

    expect(recorder.flushIfDirty()).toBe(false);
    expect(recorder.getHistorySnapshot().entries).toEqual([]);
    recovered = true;
    expect(recorder.flushIfDirty()).toBe(false);
    expect(recorder.getHistorySnapshot().entries).toEqual([durable]);
    expect(saveCalls).toBe(0);
  });

  it('does not overwrite durable history after a transient-empty load and merges on recovery', () => {
    const durableDeadline = 2 * HOUR_MS;
    const localDeadline = 3 * HOUR_MS;
    const durable: DeferredObjectivePlanHistoryRecord = {
      deliveryExplanation: { kind: 'legacy_unrecorded' },
      id: 'durable-observed',
      deviceId: 'dev',
      targetValue: 65,
      deadlineAtMs: durableDeadline,
      startedAtMs: HOUR_MS,
      finalizedAtMs: durableDeadline,
      startProgressValue: 50,
      finalProgressValue: 65,
      initialEnergyNeededKWh: 22.5,
      outcome: 'met',
      metAtMs: durableDeadline - 1,
      usedDeadlineReserve: false,
      observedIntervals: [{ fromMs: HOUR_MS, toMs: durableDeadline }],
      discoveredFrom: 'observation',
      originalPlan: null,
      finalPlan: null,
    };
    const durableReplacement: DeferredObjectivePlanHistoryRecord = {
      ...durable,
      id: 'durable-replacement',
      targetValue: 70,
      outcome: 'replaced',
      metAtMs: null,
    };
    let recovered = false;
    let saved: DeferredObjectivePlanHistoryV7 | null = null;
    const recorder = new DeferredObjectivePlanHistoryRecorder({
      ...inertPlanHistoryDeps(),
      load: () => recovered
        ? {
          snapshot: { version: 7, entries: [durableReplacement, durable] },
          persistenceSafe: true,
          meteredDeliveryStates: [],
        }
        : { snapshot: { version: 7, entries: [] }, persistenceSafe: false, meteredDeliveryStates: [] },
      save: (next) => { saved = next; return true; },
    });
    const config = (deadlineAtMs: number) => ({
      deviceId: 'dev',
      deviceName: 'Water Heater',
      deadlineAtMs,
      targetValue: 65,
    });
    recorder.backfillFromConfig(
      [config(durableDeadline), config(localDeadline)],
      HOUR_MS,
      4 * HOUR_MS,
    );

    expect(recorder.flushIfDirty()).toBe(false);
    expect(saved).toBeNull();
    expect(recorder.isDirty()).toBe(true);

    recovered = true;
    expect(recorder.flushIfDirty()).toBe(true);
    expect(saved!.entries).toHaveLength(3);
    expect(saved!.entries.filter((entry) => entry.deadlineAtMs === durableDeadline).map((entry) => entry.id))
      .toEqual(['durable-replacement', 'durable-observed']);
    expect(saved!.entries.find((entry) => entry.deadlineAtMs === localDeadline)?.outcome)
      .toBe('abandoned');
  });

  it('keeps a local observed replacement run beside a durable same-deadline run', () => {
    const deadlineAtMs = 3 * HOUR_MS;
    const durable: DeferredObjectivePlanHistoryRecord = {
      deliveryExplanation: { kind: 'legacy_unrecorded' },
      id: 'durable-replaced',
      deviceId: 'dev',
      targetValue: 60,
      deadlineAtMs,
      startedAtMs: 0,
      finalizedAtMs: HOUR_MS,
      startProgressValue: 50,
      finalProgressValue: 52,
      initialEnergyNeededKWh: 10,
      outcome: 'replaced',
      metAtMs: null,
      usedDeadlineReserve: false,
      observedIntervals: [{ fromMs: 0, toMs: HOUR_MS }],
      discoveredFrom: 'observation',
      originalPlan: null,
      finalPlan: null,
    };
    let recovered = false;
    let saved: DeferredObjectivePlanHistoryV7 | null = null;
    const recorder = new DeferredObjectivePlanHistoryRecorder({
      ...inertPlanHistoryDeps(),
      load: () => recovered
        ? { snapshot: { version: 7, entries: [durable] }, persistenceSafe: true, meteredDeliveryStates: [] }
        : { snapshot: { version: 7, entries: [] }, persistenceSafe: false, meteredDeliveryStates: [] },
      save: (next) => { saved = next; return true; },
    });
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      targetValue: 70,
      currentValue: 70,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], 2 * HOUR_MS, createEmptyActivePlans());
    recorder.observe([], deadlineAtMs, createEmptyActivePlans());

    expect(recorder.flushIfDirty()).toBe(false);
    recovered = true;
    expect(recorder.flushIfDirty()).toBe(true);
    expect(saved!.entries).toHaveLength(2);
    expect(saved!.entries.map((entry) => entry.outcome)).toEqual(['replaced', 'met']);
    expect(saved!.entries.map((entry) => entry.targetValue)).toEqual([60, 70]);
  });

  it('hydrates from persisted history on construction', () => {
    const initial: DeferredObjectivePlanHistoryV7 = {
      version: 7,
      entries: [
        {
          deliveryExplanation: { kind: 'legacy_unrecorded' },
          id: 'hydration-entry-1',
          deviceId: 'dev',
          targetValue: 65,
          deadlineAtMs: HOUR_MS,
          startedAtMs: 0,
          finalizedAtMs: HOUR_MS,
          startProgressValue: 50,
          finalProgressValue: 65,
          initialEnergyNeededKWh: 22.5,
          outcome: 'met',
          metAtMs: HOUR_MS - 1,
          usedDeadlineReserve: false,
          observedIntervals: [{ fromMs: 0, toMs: HOUR_MS }],
          discoveredFrom: 'observation',
          originalPlan: null,
          finalPlan: null,
        },
      ],
    };
    const recorder = new DeferredObjectivePlanHistoryRecorder({
      ...inertPlanHistoryDeps(),
      load: () => ({ snapshot: initial, persistenceSafe: true, meteredDeliveryStates: [] }),
      save: () => true,
    });
    expect(recorder.getHistorySnapshot().entries).toHaveLength(1);
  });

  describe('finalizeForUserChange', () => {
    it('finalizes the in-progress run as `replaced` when the user picks a new deadline', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const originalDeadline = 6 * HOUR_MS;

      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: originalDeadline, currentValue: 50 })], 0, createEmptyActivePlans());
      recorder.finalizeForUserChange('dev', 2 * HOUR_MS, 'replaced');
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('replaced');
      expect(entry.deadlineAtMs).toBe(originalDeadline);
      expect(entry.finalizedAtMs).toBe(2 * HOUR_MS);
      // Same target as the original run; the new deadline starts a separate entry once observed.
      expect(entry.targetValue).toBe(65);
    });

    it('finalizes as `replaced` when the user keeps the deadline but bumps the target', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs,
        targetValue: 60,
        currentValue: 50,
      })], 0, createEmptyActivePlans());
      recorder.finalizeForUserChange('dev', HOUR_MS, 'replaced');
      // Next cycle: new diagnostic with the bumped target starts a fresh in-progress record.
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs,
        targetValue: 70,
        currentValue: 52,
      })], HOUR_MS, createEmptyActivePlans());
      recorder.observe([], 6 * HOUR_MS, createEmptyActivePlans()); // deadline sweep finalizes the bumped run as `missed`
      recorder.flushIfDirty();

      const entries = saved()!.entries;
      expect(entries).toHaveLength(2);
      const [first, second] = entries;
      expect(first!.outcome).toBe('replaced');
      expect(first!.targetValue).toBe(60);
      expect(second!.outcome).toBe('missed');
      expect(second!.targetValue).toBe(70);
    });

    it('finalizes as `abandoned` when the user clears the objective', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
      recorder.finalizeForUserChange('dev', 30 * 60 * 1000, 'abandoned');
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('abandoned');
      expect(entry.finalizedAtMs).toBe(30 * 60 * 1000);
    });

    it('still reports `met` if the user replaced after the target was already reached', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs,
        currentValue: 65,
        trajectory: { kind: 'resolved', status: 'satisfied' },
        horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
      })], 2 * HOUR_MS, createEmptyActivePlans());
      recorder.finalizeForUserChange('dev', 3 * HOUR_MS, 'replaced');
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('met');
      expect(entry.metAtMs).toBe(2 * HOUR_MS);
    });

    it.each([
      { initial: 65, current: 65, completion: 'target_reached', outcome: 'met' },
      { initial: 61.8, current: 61.5, completion: 'accepted_near_target', outcome: 'met' },
      { initial: 65, current: 55, completion: 'unmet', outcome: 'replaced' },
      { initial: 61.8, current: 55, completion: 'unmet', outcome: 'replaced' },
      { initial: 61.8, current: null, completion: 'inactive', outcome: 'met' },
    ] as const)('refreshes completion at replacement: $initial → $current gives $outcome', (scenario) => {
      const { deps, saved } = buildPersistDeps();
      const ended = vi.fn();
      deps.endedBus.onEnded(ended);
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      const initial = makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: scenario.initial,
        completion: scenario.initial >= 65 ? { kind: 'target_reached' } : acceptedThermalCompletion });
      recorder.observe([initial], 0, createEmptyActivePlans());
      recorder.observe([initial], 30_000, createEmptyActivePlans());
      // Current observer state is read at the edit, before the next recorder tick.
      const current = makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: scenario.current });
      recorder.finalizeForUserChange('dev', 35_000, 'replaced', {
        ...current.evaluation, completion: scenario.completion === 'accepted_near_target'
          ? acceptedThermalCompletion : { kind: scenario.completion },
      });
      recorder.flushIfDirty();
      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe(scenario.outcome);
      if (scenario.outcome === 'replaced') {
        expect(entry.finalProgressValue).toBe(55);
        expect(entry.metAtMs).toBeNull();
        expect(entry.metReason).toBeUndefined();
        expect(ended).not.toHaveBeenCalled();
      } else {
        expect(ended).toHaveBeenCalledOnce();
        expect(ended).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'succeeded' }));
      }
      // Reusing the same deadline with a higher target starts a separate run.
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs,
        targetValue: 75, currentValue: 55 })], 40_000, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();
      expect(saved()!.entries[1]!.outcome).toBe('missed');
    });

    it('refreshes only the evaluated obligation when an older run survives an unreadable clear', () => {
      const { deps, saved } = buildPersistDeps();
      const ended = vi.fn();
      deps.endedBus.onEnded(ended);
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const olderDeadline = 6 * HOUR_MS;
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: olderDeadline,
        targetValue: 75, currentValue: 55 })], 0, createEmptyActivePlans());
      // An unreadable clear cannot identify the old settings entry to finalize it.
      // The subsequent task appears while that history record is still in its grace period.
      const current = makeDiag({ deviceId: 'dev', deadlineAtMs: 7 * HOUR_MS,
        targetValue: 65, currentValue: 55 });
      recorder.observe([current], 30_000, createEmptyActivePlans());
      const reached = makeDiag({ deviceId: 'dev', deadlineAtMs: 7 * HOUR_MS,
        targetValue: 65, currentValue: 65 });
      recorder.finalizeForUserChange('dev', 35_000, 'replaced', reached.evaluation);
      recorder.flushIfDirty();
      expect(saved()!.entries).toEqual([
        expect.objectContaining({ deadlineAtMs: olderDeadline, targetValue: 75,
          finalProgressValue: 55, outcome: 'replaced', metAtMs: null }),
        expect.objectContaining({ deadlineAtMs: 7 * HOUR_MS, targetValue: 65,
          finalProgressValue: 65, outcome: 'met' }),
      ]);
      expect(ended).toHaveBeenCalledOnce();
      expect(ended).toHaveBeenCalledWith(expect.objectContaining({ deadlineAtMs: 7 * HOUR_MS }));
    });

    it.each(['on_track', 'at_risk', 'cannot_meet'] as const)(
      'records an unfinished %s task as replaced rather than missed', (status) => {
        const { deps, saved } = buildPersistDeps();
        const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
        const diag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
          trajectory: { kind: 'resolved', status }, horizonPlan: makeHorizon({ status }) });
        recorder.observe([diag], 0, createEmptyActivePlans());
        recorder.finalizeForUserChange('dev', 5_000, 'replaced', diag.evaluation);
        recorder.flushIfDirty();
        expect(saved()!.entries[0]!.outcome).toBe('replaced');
      },
    );

    it('is a no-op when there is no in-progress run for the device', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);

      recorder.finalizeForUserChange('dev', 0, 'replaced');
      expect(recorder.flushIfDirty()).toBe(false);
      expect(saved()).toBeNull();
    });

    it('does not touch in-progress runs for other devices', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe([
        makeDiag({ deviceId: 'dev-a', deadlineAtMs, currentValue: 50 }),
        makeDiag({ deviceId: 'dev-b', deadlineAtMs, currentValue: 40 }),
      ], 0, createEmptyActivePlans());
      recorder.finalizeForUserChange('dev-a', HOUR_MS, 'abandoned');
      recorder.flushIfDirty();

      const entries = saved()!.entries;
      expect(entries).toHaveLength(1);
      expect(entries[0]!.deviceId).toBe('dev-a');
      expect(entries[0]!.outcome).toBe('abandoned');
    });
  });

  describe('finalizeElapsedDeadline', () => {
    it('synchronously finalizes the in-progress run as `deadline_passed` when the deadline has elapsed', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
      recorder.finalizeElapsedDeadline('dev', deadlineAtMs);
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      // Outcome resolves via the same `'deadline_passed'` reason the stale-records sweep uses,
      // so it lands as `missed` here (progress < target, no satisfied marker).
      expect(entry.outcome).toBe('missed');
      expect(entry.deadlineAtMs).toBe(deadlineAtMs);
      expect(entry.finalizedAtMs).toBe(deadlineAtMs);
    });

    it('resolves to `met` when the device had already reached the target', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs,
        currentValue: 65,
        trajectory: { kind: 'resolved', status: 'satisfied' },
        horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
      })], 2 * HOUR_MS, createEmptyActivePlans());
      recorder.finalizeElapsedDeadline('dev', deadlineAtMs);
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('met');
    });

    it('leaves in-progress records with future deadlines untouched (safety guard)', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const futureDeadline = 6 * HOUR_MS;

      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: futureDeadline, currentValue: 50 })], 0, createEmptyActivePlans());
      recorder.flushIfDirty();
      recorder.finalizeElapsedDeadline('dev', HOUR_MS);

      expect(recorder.flushIfDirty()).toBe(false);
      expect(saved()?.entries).toEqual([]);
    });

    it('is a no-op when there is no in-progress run for the device', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);

      recorder.finalizeElapsedDeadline('dev', 6 * HOUR_MS);
      expect(recorder.flushIfDirty()).toBe(false);
      expect(saved()).toBeNull();
    });

    it('does not touch in-progress runs for other devices', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe([
        makeDiag({ deviceId: 'dev-a', deadlineAtMs, currentValue: 50 }),
        makeDiag({ deviceId: 'dev-b', deadlineAtMs, currentValue: 40 }),
      ], 0, createEmptyActivePlans());
      recorder.finalizeElapsedDeadline('dev-a', deadlineAtMs);
      recorder.flushIfDirty();

      const entries = saved()!.entries;
      expect(entries).toHaveLength(1);
      expect(entries[0]!.deviceId).toBe('dev-a');
      expect(entries[0]!.outcome).toBe('missed');
    });
  });

  describe('v3 plan snapshots', () => {
    const buildActivePlans = (
      params: { deviceId: string; deadlineAtMs: number; originalKwh?: number; latestKwh?: number },
    ) => ({
      version: 2 as const,
      plansByDeviceId: {
        [params.deviceId]: {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: params.deviceId,
          deviceName: 'Water Heater',
          objectiveKind: 'temperature' as const,
          targetValue: 65,
          deadlineAtMs: params.deadlineAtMs,
          startedAtMs: 0,
          pending: false,
          objectiveSignature: 'sig',
          original: {
            revision: 1,
            revisedAtMs: 0,
            computedFromPricesUpTo: null,
            reason: 'flow_card' as const,
            hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: params.originalKwh ?? 1.0 }],
            energyNeededKWh: 2.0,
            planStatus: 'on_track' as const,
          },
          latest: {
            revision: 2,
            revisedAtMs: HOUR_MS,
            computedFromPricesUpTo: null,
            reason: 'prices_revised' as const,
            hours: [{ startsAtMs: HOUR_MS, endsAtMs: (HOUR_MS) + HOUR_MS, plannedKWh: params.latestKwh ?? 2.0 }],
            energyNeededKWh: 2.0,
            planStatus: 'on_track' as const,
          },
        },
      },
    });

    it('captures original + final plan snapshots and assigns a stable uuid on finalize', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      // First cycle: only original revision exists (latest matches it). The recorder should
      // capture this as both original and final at start time.
      const firstPlans = buildActivePlans({ deviceId: 'dev', deadlineAtMs, originalKwh: 1.0, latestKwh: 1.0 });
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })],
        0,
        firstPlans,
      );
      // Second cycle: replanning produced a different `latest`. The final snapshot must
      // reflect the new latest while the original snapshot stays at the first observed plan.
      const revisedPlans = buildActivePlans({ deviceId: 'dev', deadlineAtMs, originalKwh: 1.0, latestKwh: 3.5 });
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 60 })],
        2 * HOUR_MS,
        revisedPlans,
      );
      // Deadline sweep finalizes the run.
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(typeof entry.id).toBe('string');
      expect(entry.id.length).toBeGreaterThan(10);
      expect(entry.originalPlan).not.toBeNull();
      expect(entry.finalPlan).not.toBeNull();
      // Original captured at first observation: 1.0 kWh in hour 0.
      expect(entry.originalPlan!.hours[0]!.plannedKWh).toBeCloseTo(1.0);
      // Final reflects the revised latest: 3.5 kWh in hour 1.
      expect(entry.finalPlan!.hours[0]!.plannedKWh).toBeCloseTo(3.5);
    });

    it('does not capture a prior goal revision as the plan for an edited target with the same deadline', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      const plans = buildActivePlans({ deviceId: 'dev', deadlineAtMs });
      recorder.observe([
        makeDiag({ deviceId: 'dev', deadlineAtMs, targetValue: 68, currentValue: 60 }),
      ], HOUR_MS, plans);
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      expect(saved()?.entries[0]).toMatchObject({ targetValue: 68, originalPlan: null, finalPlan: null });
    });

    it('adopts a richer latest as originalPlan when the planner expands the schedule mid-run', () => {
      // Regression: a run where the planner's first written revision is a degenerate
      // 1-hour allocation (prices arrived late) but a later replan expands to a full
      // 8-hour schedule. The recorded `originalPlan` must reflect the richer
      // intent ("we wanted 8 charging hours") rather than the first poor revision.
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 9 * HOUR_MS;

      const skinnyPlans = {
        version: 2 as const,
        plansByDeviceId: {
          dev: {
            liveCompletion: { kind: 'unavailable' as const },
            deviceId: 'dev',
            deviceName: 'EV',
            objectiveKind: 'ev_soc' as const,
            targetValue: 80,
            deadlineAtMs,
            startedAtMs: 0,
            pending: false,
            objectiveSignature: 'sig',
            original: {
              revision: 1, revisedAtMs: 0, computedFromPricesUpTo: null,
              reason: 'prices_arrived' as const,
              hours: [{ startsAtMs: 8 * HOUR_MS, endsAtMs: (8 * HOUR_MS) + HOUR_MS, plannedKWh: 2.0 }],
              energyNeededKWh: 2.0, planStatus: 'cannot_meet' as const,
            },
            latest: {
              revision: 1, revisedAtMs: 0, computedFromPricesUpTo: null,
              reason: 'prices_arrived' as const,
              hours: [{ startsAtMs: 8 * HOUR_MS, endsAtMs: (8 * HOUR_MS) + HOUR_MS, plannedKWh: 2.0 }],
              energyNeededKWh: 2.0, planStatus: 'cannot_meet' as const,
            },
          },
        },
      };
      const richPlans = {
        ...skinnyPlans,
        plansByDeviceId: {
          dev: {
            ...skinnyPlans.plansByDeviceId.dev,
            latest: {
              revision: 2, revisedAtMs: HOUR_MS, computedFromPricesUpTo: null,
              reason: 'prices_revised' as const,
              hours: Array.from({ length: 8 }, (_, i) => ({
                startsAtMs: (i + 1) * HOUR_MS, endsAtMs: ((i + 1) * HOUR_MS) + HOUR_MS, plannedKWh: 1.5,
              })),
              energyNeededKWh: 12.0, planStatus: 'on_track' as const,
            },
          },
        },
      };
      const collapsedPlans = {
        ...skinnyPlans,
        plansByDeviceId: {
          dev: {
            ...skinnyPlans.plansByDeviceId.dev,
            latest: {
              revision: 3, revisedAtMs: 7 * HOUR_MS, computedFromPricesUpTo: null,
              reason: 'prices_revised' as const,
              hours: [{ startsAtMs: 8 * HOUR_MS, endsAtMs: (8 * HOUR_MS) + HOUR_MS, plannedKWh: 1.5 }],
              energyNeededKWh: 1.5, planStatus: 'cannot_meet' as const,
            },
          },
        },
      };

      const observation = (currentValue: number) => makeDiag({
        deviceId: 'dev', deadlineAtMs, currentValue, targetValue: 80, objectiveKind: 'ev_soc',
      });
      recorder.observe([observation(30)], 0, skinnyPlans);
      recorder.observe([observation(35)], HOUR_MS, richPlans);
      recorder.observe([observation(40)], 7 * HOUR_MS, collapsedPlans);
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.originalPlan).not.toBeNull();
      // The richest schedule the planner ever produced was 8 hours — preserve it
      // so the past-plan view can show what the run was aiming for.
      expect(entry.originalPlan!.hours).toHaveLength(8);
      // Final reflects the actually-executed shape: collapsed back to 1 hour.
      expect(entry.finalPlan!.hours).toHaveLength(1);
    });

    it('leaves plan snapshots null when no active plan exists during observation', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.id.length).toBeGreaterThan(0);
      expect(entry.originalPlan).toBeNull();
      expect(entry.finalPlan).toBeNull();
      // Without a plan we never observed a revision; the field stays absent so
      // legacy entries persisted before this field shipped remain byte-stable.
      expect(entry.revisionCount).toBeUndefined();
    });

    it('captures the recorder revision count on the entry so the history detail can render "Replanned N times"', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      const plans = buildActivePlans({ deviceId: 'dev', deadlineAtMs, originalKwh: 1.0, latestKwh: 2.0 });
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, plans);
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      // `buildActivePlans` sets `latest.revision = 2` so the count tracks
      // "original + 1 replan" — the UI renders this as "Replanned once".
      expect(entry.revisionCount).toBe(2);
    });

    it('does not write revisionCount when the run never had a plannable revision', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      // No `activePlans` argument: recorder never sees a revision.
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      expect(saved()!.entries[0]!.revisionCount).toBeUndefined();
    });

    it('assigns distinct ids to entries finalized at the same millisecond', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe([
        makeDiag({ deviceId: 'dev-a', deadlineAtMs, currentValue: 50 }),
        makeDiag({ deviceId: 'dev-b', deadlineAtMs, currentValue: 40 }),
      ], 0, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans()); // both finalize on the same sweep
      recorder.flushIfDirty();

      const entries = saved()!.entries;
      expect(entries).toHaveLength(2);
      expect(entries[0]!.id).not.toBe(entries[1]!.id);
    });
  });

  // Regression: live-Homey walk on 2026-05-16 found the four most recent past
  // entries for Connected 300 rendered as device-only rows because
  // `formatPlanHistoryProgressLine` returns null when `startProgressC` is null.
  // Root cause: `startRecord` stamps `startProgressC` once at create time and
  // never back-fills, so a run that begins with a null diagnostic (transient
  // SDK miss / `objective_progress_stale` / `objective_missing_temperature`)
  // keeps the field null for the lifetime of the run even when later cycles
  // report a real reading. See notes/smart-task-ui/README.md.
  describe('back-fills start progress from the first non-null observation', () => {
    it('temperature path: stamps `startProgressC` once a real reading arrives', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      // First cycle: diagnostic reports the deadline + target but no
      // `currentValue` yet (Homey SDK temperature read transiently
      // failed; the bridge surfaces `objective_missing_temperature` with
      // current = null). Without the fix `startProgressC` is captured as
      // null and stays null forever.
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs,
        currentValue: null,
        trajectory: { kind: 'unavailable', reasonCode: 'objective_missing_temperature' },
        reasonCode: 'objective_missing_temperature',
        horizonPlan: undefined,
      })], 0, createEmptyActivePlans());
      // Second cycle: device is back, planner produces a real allocation.
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs,
        currentValue: 52,
        trajectory: { kind: 'resolved', status: 'on_track' },
      })], HOUR_MS, createEmptyActivePlans());
      // Third cycle: continues with a richer reading — must NOT overwrite the
      // back-filled start value (start is "first real reading", not "latest").
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs,
        currentValue: 60,
        trajectory: { kind: 'resolved', status: 'on_track' },
      })], 3 * HOUR_MS, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.startProgressValue).toBe(52); // first real reading wins
      expect(entry.finalProgressValue).toBe(60);
      expect(entry.observedIntervals.length).toBeGreaterThan(0);
    });

    it('temperature path: a transient null cycle in the middle does not clear an already-set start', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      // Start with a real reading.
      recorder.observe([makeDiag({
        deviceId: 'dev', deadlineAtMs, currentValue: 50, trajectory: { kind: 'resolved', status: 'on_track' },
      })], 0, createEmptyActivePlans());
      // Mid-run SDK miss.
      recorder.observe([makeDiag({
        deviceId: 'dev', deadlineAtMs, currentValue: null, trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' },
        reasonCode: 'objective_progress_stale', horizonPlan: undefined,
      })], HOUR_MS, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      expect(saved()!.entries[0]!.startProgressValue).toBe(50);
    });

    it('EV path: stamps `startProgressPercent` once a real percent arrives', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 9 * HOUR_MS;

      // First cycle: EV charging session not yet known (e.g. plug-state still
      // settling, `currentValue` null). The diagnostic carries the deadline
      // and target but no progress.
      recorder.observe([makeDiag({
        deviceId: 'ev',
        deadlineAtMs,
        objectiveKind: 'ev_soc',
        objectiveId: 'ev:ev_soc',
        targetValue: 80,
        currentValue: null,
        trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' },
        reasonCode: 'objective_progress_stale',
        horizonPlan: undefined,
      })], 0, createEmptyActivePlans());
      // Second cycle: SoC is now fresh.
      recorder.observe([makeDiag({
        deviceId: 'ev',
        deadlineAtMs,
        objectiveKind: 'ev_soc',
        objectiveId: 'ev:ev_soc',
        targetValue: 80,
        currentValue: 35,
        trajectory: { kind: 'resolved', status: 'on_track' },
      })], HOUR_MS, createEmptyActivePlans());
      recorder.observe([makeDiag({
        deviceId: 'ev',
        deadlineAtMs,
        objectiveKind: 'ev_soc',
        objectiveId: 'ev:ev_soc',
        targetValue: 80,
        currentValue: 70,
        trajectory: { kind: 'resolved', status: 'on_track' },
      })], 6 * HOUR_MS, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.startProgressValue).toBe(35); // first real reading wins
      expect(entry.finalProgressValue).toBe(70);
      expect(entry.observedIntervals.length).toBeGreaterThan(0);
    });

    it('non-plannable cycles also back-fill start progress when a fresh reading arrives', () => {
      // `objective_missing_price_horizon` is non-plannable but carries a fresh
      // `currentValue`. The non-plannable tick path must also adopt
      // the first real reading as `startProgressC`.
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe([makeDiag({
        deviceId: 'dev', deadlineAtMs, currentValue: null,
        trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' }, reasonCode: 'objective_missing_temperature',
        horizonPlan: undefined,
      })], 0, createEmptyActivePlans());
      recorder.observe([makeDiag({
        deviceId: 'dev', deadlineAtMs, currentValue: 48,
        trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' }, reasonCode: 'objective_missing_price_horizon',
        horizonPlan: undefined,
      })], HOUR_MS, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      expect(saved()!.entries[0]!.startProgressValue).toBe(48);
    });
  });

  // PR 1 of the v2.7.2 train added four optional fields to the history entry:
  // `progressSamples`, `deliveredKWh` + `totalCost`, and `revisions[]`, plus
  // `kwhPerUnitMean` on the revision snapshot. The tests below cover the
  // recorder side of each addition. UI consumption is the subject of later
  // PRs in the train.
  describe('v4 history-detail trio', () => {
    const buildActivePlansV4 = (params: {
      deviceId: string;
      deadlineAtMs: number;
      latestRevision: number;
      latestRevisedAtMs: number;
      latestReason?: 'flow_card' | 'prices_arrived' | 'prices_revised' | 'rate_refined' | 'objective_changed';
      latestHourStarts: number[];
      originalHourStarts?: number[];
      kwhPerUnit?: number | null;
      // Mirrors `DeferredObjectiveActivePlanRevisionV1.dailyBudgetExhaustedBucketCount`
      // — applied to the latest revision so v2.7.2 PR 3 can assert the
      // snapshot capture path. Original revision keeps the field absent
      // (matches the typical timeline: budget collapse appears mid-run).
      // Mirrors `DeferredObjectiveActivePlanRevisionV1.floorShortfallCause` —
      // the signal that REPLACED the retired count above.
      latestFloorShortfallCause?: 'budget' | 'step_power' | 'estimate' | 'time_capacity' | 'none';
      latestPlanStatus?: 'at_risk' | 'cannot_meet' | 'invalid' | 'on_track' | 'satisfied';
    }) => ({
      version: 2 as const,
      plansByDeviceId: {
        [params.deviceId]: {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: params.deviceId,
          deviceName: 'Water Heater',
          objectiveKind: 'temperature' as const,
          targetValue: 65,
          deadlineAtMs: params.deadlineAtMs,
          startedAtMs: 0,
          pending: false,
          objectiveSignature: 'sig',
          ...(params.kwhPerUnit !== undefined ? {
            kwhPerUnitProvenance: {
              source: 'learned' as const,
              kWhPerUnit: params.kwhPerUnit,
              acceptedSamples: 8,
              confidence: 'medium' as const,
              lastAcceptedAtMs: 0,
            },
          } : {}),
          original: {
            revision: 1,
            revisedAtMs: 0,
            computedFromPricesUpTo: null,
            reason: 'flow_card' as const,
            hours: (params.originalHourStarts ?? [0]).map((startsAtMs) => ({ startsAtMs, endsAtMs: startsAtMs + HOUR_MS, plannedKWh: 1.0 })),
            energyNeededKWh: 2.0,
            planStatus: 'on_track' as const,
          },
          latest: {
            revision: params.latestRevision,
            revisedAtMs: params.latestRevisedAtMs,
            computedFromPricesUpTo: null,
            reason: params.latestReason ?? 'prices_revised' as const,
            hours: params.latestHourStarts.map((startsAtMs) => ({ startsAtMs, endsAtMs: startsAtMs + HOUR_MS, plannedKWh: 1.0 })),
            energyNeededKWh: 2.0,
            planStatus: params.latestPlanStatus ?? 'on_track' as const,
            ...(params.latestFloorShortfallCause !== undefined
              ? { floorShortfallCause: params.latestFloorShortfallCause }
              : {}),
          },
        },
      },
    });

    it('drains the 15-minute progress ring into the entry at finalization', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      const MIN_MS = 60 * 1000;
      // Cycles in distinct 15-minute buckets each produce a sample; two
      // cycles in the same quarter-hour collapse to the most recent reading.
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 51 })], 5 * MIN_MS, createEmptyActivePlans());
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 52 })], 30 * MIN_MS, createEmptyActivePlans());
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 55 })], HOUR_MS, createEmptyActivePlans());
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 60 })], 2 * HOUR_MS, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.progressSamples).toBeDefined();
      // Four quarter-hour buckets (0:00 / 0:30 / 1:00 / 2:00). The 0:05
      // sample upserts the 0:00 bucket, so the persisted `atMs` for that
      // bucket is the 0:05 timestamp (the latest observation kept) and not
      // the bucket-start timestamp — the UI gets the most precise time PELS
      // actually saw the reading. The half-hour reading now keeps its own
      // bucket instead of collapsing into the hour (the whole point of the
      // 15-minute grid: a heat→coast→heat run stops rendering as an angular
      // 3-point line).
      const sampleAtMs = entry.progressSamples!.map((s) => s.atMs);
      expect(sampleAtMs).toEqual([5 * MIN_MS, 30 * MIN_MS, HOUR_MS, 2 * HOUR_MS]);
      // Within the 0:00 bucket: latest reading wins (51 °C, not the initial 50).
      expect(entry.progressSamples!.map((s) => s.value)).toEqual([51, 52, 55, 60]);
    });

    it('caps progressSamples at 200 by re-bucketing to a coarser grid, preserving the run start', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const QUARTER_MS = 15 * 60 * 1000;
      // A 60-hour deadline is unrealistic for production but exercises the
      // cap: 240 quarter-hour observations exceed the 200-sample cap.
      const deadlineAtMs = 60 * HOUR_MS;
      const cycles = 240;
      for (let i = 0; i < cycles; i += 1) {
        recorder.observe([makeDiag({
          deviceId: 'dev', deadlineAtMs, currentValue: 20 + i * 0.1,
        })], i * QUARTER_MS, createEmptyActivePlans());
      }
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      const samples = entry.progressSamples!;
      expect(samples.length).toBeLessThanOrEqual(200);
      expect(samples.length).toBeGreaterThan(100);
      // Eviction re-buckets onto a coarser grid (15 → 30 min) instead of
      // dropping the oldest readings, so the run's START survives: the first
      // persisted sample still falls inside the first coarse bucket rather
      // than hours into the run (the old drop-oldest behavior).
      expect(samples[0]!.atMs).toBeLessThan(2 * QUARTER_MS);
      // The latest reading is always retained.
      expect(samples[samples.length - 1]!.atMs).toBe((cycles - 1) * QUARTER_MS);
      // Sorted ascending and strictly increasing in value (latest-per-bucket
      // keeps the trajectory monotone for this monotone input).
      for (let i = 1; i < samples.length; i += 1) {
        expect(samples[i]!.atMs).toBeGreaterThan(samples[i - 1]!.atMs);
        expect(samples[i]!.value!).toBeGreaterThan(samples[i - 1]!.value!);
      }
    });

    it('preserves the progress ring on abandon-grace finalization', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      // One sample before the diagnostic stops appearing.
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
      // Abandon grace (ABANDON_GRACE_MS = 1h) elapses → run finalized as `abandoned`.
      recorder.observe([], 2 * HOUR_MS, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('abandoned');
      // The samples observed before the diagnostic stream stopped are still
      // drained into the entry so the history chart can show the partial run.
      expect(entry.progressSamples).toHaveLength(1);
      expect(entry.progressSamples![0]!.value).toBe(50);
    });

    it('ignores stale diagnostics so untrusted telemetry never lands in progressSamples', () => {
      // Regression: `buildProgressSample` previously persisted any non-null
      // `currentValue`, including readings whose
      // reason code says they are stale or otherwise untrustworthy. The
      // recorder now gates writes on known operational progress (same predicate
      // `finalProgress*` uses) so the history chart never disagrees with the
      // headline value the UI shows.
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      // Cycle 1: fresh reading. Lands in the ring.
      recorder.observe([makeDiag({
        deviceId: 'dev', deadlineAtMs, currentValue: 50,
      })], 0, createEmptyActivePlans());
      // Cycle 2: the sensor has gone stale. Must NOT land in the ring (no
      // new 0:30 bucket entry, no overwrite of anything).
      recorder.observe([makeDiag({
        deviceId: 'dev', deadlineAtMs, currentValue: 99,
        reasonCode: 'objective_progress_stale',
      })], 30 * 60 * 1000, createEmptyActivePlans());
      // Cycle 3: still stale on another bucket. Must NOT add a new sample.
      recorder.observe([makeDiag({
        deviceId: 'dev', deadlineAtMs, currentValue: 99,
        reasonCode: 'objective_progress_stale',
      })], HOUR_MS, createEmptyActivePlans());
      // Cycle 4: fresh again. Lands in the ring on hour 2.
      recorder.observe([makeDiag({
        deviceId: 'dev', deadlineAtMs, currentValue: 55,
      })], 2 * HOUR_MS, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.progressSamples).toHaveLength(2);
      // The 0:00 bucket kept the trusted 50 °C reading; the stale 99 °C
      // readings never landed in the ring at all (neither the 0:30 nor the
      // 1:00 bucket exists).
      expect(entry.progressSamples![0]!.atMs).toBe(0);
      expect(entry.progressSamples![0]!.value).toBe(50);
      // The 2:00 bucket has the next trusted reading.
      expect(entry.progressSamples![1]!.atMs).toBe(2 * HOUR_MS);
      expect(entry.progressSamples![1]!.value).toBe(55);
    });

    it('captures `kwhPerUnitMean` from the active plan onto the revision snapshots', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      const plans = buildActivePlansV4({
        deviceId: 'dev',
        deadlineAtMs,
        latestRevision: 2,
        latestRevisedAtMs: HOUR_MS,
        latestHourStarts: [HOUR_MS, 2 * HOUR_MS],
        originalHourStarts: [HOUR_MS],
        kwhPerUnit: 0.59,
      });
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, plans);
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.originalPlan?.kwhPerUnitMean).toBeCloseTo(0.59);
      expect(entry.finalPlan?.kwhPerUnitMean).toBeCloseTo(0.59);
    });

    it('omits `kwhPerUnitMean` when the active plan has no provenance snapshot', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      const plans = buildActivePlansV4({
        deviceId: 'dev',
        deadlineAtMs,
        latestRevision: 1,
        latestRevisedAtMs: 0,
        latestHourStarts: [HOUR_MS],
        // No kwhPerUnit passed → no provenance on the plan.
      });
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, plans);
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.originalPlan?.kwhPerUnitMean).toBeUndefined();
      expect(entry.finalPlan?.kwhPerUnitMean).toBeUndefined();
    });

    it('captures `floorShortfallCause` on the final snapshot as planning metadata', () => {
      // Persist planning metadata for schedule inspection independently of delivery causes.
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      const plans = buildActivePlansV4({
        deviceId: 'dev',
        deadlineAtMs,
        latestRevision: 2,
        latestRevisedAtMs: HOUR_MS,
        latestHourStarts: [HOUR_MS, 2 * HOUR_MS],
        latestPlanStatus: 'at_risk',
        latestFloorShortfallCause: 'budget',
      });
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, plans);
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.finalPlan?.floorShortfallCause).toBe('budget');
    });

    it('omits `floorShortfallCause` when the revision reports no shortfall', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      const plans = buildActivePlansV4({
        deviceId: 'dev',
        deadlineAtMs,
        latestRevision: 1,
        latestRevisedAtMs: 0,
        latestHourStarts: [HOUR_MS],
        latestFloorShortfallCause: 'none',
      });
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, plans);
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      expect(saved()!.entries[0]!.finalPlan?.floorShortfallCause).toBeUndefined();
    });

    it('appends a revision-log entry per replan with reason + +/- hour counts', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 8 * HOUR_MS;
      // Cycle 1: revision 1, hours = [0h].
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, buildActivePlansV4({
        deviceId: 'dev',
        deadlineAtMs,
        latestRevision: 1,
        latestRevisedAtMs: 0,
        latestHourStarts: [0],
        originalHourStarts: [0],
        kwhPerUnit: 0.5,
      }));
      // Cycle 2: revision 2 (prices_revised), hours = [0h, 1h, 2h] → +2 hours.
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 52 })], HOUR_MS, buildActivePlansV4({
        deviceId: 'dev',
        deadlineAtMs,
        latestRevision: 2,
        latestRevisedAtMs: HOUR_MS,
        latestReason: 'prices_revised',
        latestHourStarts: [0, HOUR_MS, 2 * HOUR_MS],
        originalHourStarts: [0],
        kwhPerUnit: 0.5,
      }));
      // Cycle 3: revision 3 (rate_refined), hours = [HOUR_MS, 2h] → -1 hour (0h removed).
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 55 })], 2 * HOUR_MS, buildActivePlansV4({
        deviceId: 'dev',
        deadlineAtMs,
        latestRevision: 3,
        latestRevisedAtMs: 2 * HOUR_MS,
        latestReason: 'rate_refined',
        latestHourStarts: [HOUR_MS, 2 * HOUR_MS],
        originalHourStarts: [0],
        kwhPerUnit: 0.5,
      }));
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.revisions).toHaveLength(2);
      expect(entry.revisions![0]!.atMs).toBe(HOUR_MS);
      expect(entry.revisions![0]!.reasonId).toBe('prices_revised');
      expect(entry.revisions![0]!.hoursAdded).toBe(2);
      expect(entry.revisions![0]!.hoursRemoved).toBe(0);
      expect(entry.revisions![1]!.atMs).toBe(2 * HOUR_MS);
      expect(entry.revisions![1]!.reasonId).toBe('rate_refined');
      expect(entry.revisions![1]!.hoursAdded).toBe(0);
      expect(entry.revisions![1]!.hoursRemoved).toBe(1);
    });

    it('does not log a phantom revision entry when the recorder picks up mid-run at revision ≥ 2', () => {
      // Regression: when `startRecord` seeds `finalPlan` with an already-
      // replanned revision (e.g. PELS restarts mid-run with `latest.revision = 2`),
      // the next `refreshPlanSnapshots` cycle would previously append a
      // phantom `+0/-0` revision-log entry comparing `rev2` against itself.
      // The recorder can't honestly count replans it didn't witness, so it
      // must skip the log when `previousFinalPlan.revisedAtMs` already
      // matches the next revision's timestamp.
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      const plans = buildActivePlansV4({
        deviceId: 'dev',
        deadlineAtMs,
        latestRevision: 2,
        latestRevisedAtMs: HOUR_MS,
        latestHourStarts: [HOUR_MS],
        originalHourStarts: [0],
        kwhPerUnit: 0.5,
      });
      // Three consecutive cycles with the same already-replanned revision —
      // no real replan transition occurs during the recorder's lifetime, so
      // nothing should land on `revisions[]`.
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, plans);
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 51 })], HOUR_MS, plans);
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 52 })], 2 * HOUR_MS, plans);
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.revisions).toBeUndefined();
    });

    it('omits `revisions[]` entirely when the run never replanned past the seed revision', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      const plans = buildActivePlansV4({
        deviceId: 'dev',
        deadlineAtMs,
        latestRevision: 1, // never replanned
        latestRevisedAtMs: 0,
        latestHourStarts: [0],
        kwhPerUnit: 0.5,
      });
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, plans);
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      expect(saved()!.entries[0]!.revisions).toBeUndefined();
    });
  });

  describe('metered delivery', () => {
    // The recorder books each device's draw over its own tick clock: the draw a
    // tick sees holds until the next tick, whatever the gap.
    const tick = (
      recorder: DeferredObjectivePlanHistoryRecorder,
      nowMs: number,
      deadlineAtMs: number,
      currentDrawKw: number | null,
      overrides: Partial<Parameters<typeof makeDiag>[0]> = {},
    ): void => {
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentDrawKw, ...overrides })], nowMs, createEmptyActivePlans());
    };

    const run = (params: {
      drawKw: number;
      getMeteredPricePeriods?: PlanHistoryPersistDeps['getMeteredPricePeriods'];
      progressAtEnd?: number;
    }) => {
      const persisted = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder({
        ...persisted.deps,
        ...(params.getMeteredPricePeriods ? { getMeteredPricePeriods: params.getMeteredPricePeriods } : {}),
      });
      const deadlineAtMs = 10 * 60_000;
      tick(recorder, 0, deadlineAtMs, params.drawKw, { currentValue: 50 });
      tick(recorder, 5 * 60_000, deadlineAtMs, params.drawKw, { currentValue: params.progressAtEnd ?? 50 });
      tick(recorder, deadlineAtMs, deadlineAtMs, params.drawKw);
      recorder.flushIfDirty();
      return persisted.saved()!.entries[0]!;
    };

    const quarterPrices = (baseMs: number, prices: number[]): MeteredPricePeriod[] => prices.map((priceValue, i) => ({
      startMs: baseMs + i * 15 * 60_000,
      endMs: baseMs + (i + 1) * 15 * 60_000,
      priceValue,
      tone: 'normal',
      costDisplay: { unit: 'SEK', divisor: 1 },
    }));

    it('books held draw to the outgoing preparation when the diagnostic origin changes', () => {
      const persisted = buildPersistDeps();
      const deps = { ...persisted.deps, getMeteredPricePeriods: () => quarterPrices(0, [2]) };
      const deadlineAtMs = 6 * HOUR_MS;
      const preparation = {
        scheduleId: 'morning', occurrenceKey: '1970-01-01|06:00', atMs: deadlineAtMs, mode: 'Home',
      };
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      tick(recorder, 0, deadlineAtMs, 2, { preparation });
      tick(recorder, 30_000, deadlineAtMs, 0);
      recorder.flushIfDirty();

      const [previous] = persisted.saved()!.entries;
      expect(previous).toMatchObject({ preparation, outcome: 'replaced' });
      expect(previous?.deliveredKWh).toBeCloseTo(1 / 60, 6);
      expect(previous?.totalCost).toBeCloseTo(1 / 30, 6);
      expect(persisted.savedMeteredDelivery()).toEqual([expect.objectContaining({ deliveredKWh: 0 })]);
    });

    it('keeps unfinished preparation delivery when a user takes over after restart', () => {
      const persisted = buildPersistDeps();
      const deps = { ...persisted.deps, getMeteredPricePeriods: () => quarterPrices(0, [2]) };
      const deadlineAtMs = 6 * HOUR_MS;
      const preparation = {
        scheduleId: 'morning', occurrenceKey: '1970-01-01|06:00', atMs: deadlineAtMs, mode: 'Home',
      };
      const beforeRestart = new DeferredObjectivePlanHistoryRecorder(deps);
      tick(beforeRestart, 0, deadlineAtMs, 2, { preparation });
      tick(beforeRestart, 5 * 60_000, deadlineAtMs, 2, { preparation, currentValue: 51 });
      beforeRestart.flushIfDirty();
      const previous = persisted.savedMeteredDelivery()[0]!;
      expect(previous.completion).toBeUndefined();
      expect(previous.deliveredKWh).toBeGreaterThan(0);

      const afterRestart = new DeferredObjectivePlanHistoryRecorder(deps);
      tick(afterRestart, 10 * 60_000, deadlineAtMs, 0);
      afterRestart.flushIfDirty();

      expect(persisted.saved()?.entries).toEqual([expect.objectContaining({
        preparation, targetValue: 65, outcome: 'replaced',
        deliveredKWh: previous.deliveredKWh, totalCost: previous.totalCost,
      })]);
      expect(afterRestart.getUserHistoryEntries()).toEqual([]);
    });

    it.each(['stamped', 'legacy'] as const)('archives a %s preparation that expired during a restart gap', (format) => {
      const persisted = buildPersistDeps();
      const startedAtMs = HOUR_MS;
      const deadlineAtMs = 2 * HOUR_MS;
      const bootAtMs = 3 * HOUR_MS;
      const preparation = { scheduleId: 'morning', occurrenceKey: '1970-01-01|02:00', atMs: deadlineAtMs, mode: 'Home' };
      const run = format === 'legacy' ? undefined : goalRunFor({
        enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 65, deadlineAtMs, preparation,
      });
      const ended = vi.fn();
      persisted.deps.endedBus.onEnded(ended);
      const deps = { ...persisted.deps, getMeteredPricePeriods: () => quarterPrices(startedAtMs, [2]) };
      const beforeRestart = new DeferredObjectivePlanHistoryRecorder(deps);
      tick(beforeRestart, startedAtMs, deadlineAtMs, 2, { currentValue: 50, preparation, run });
      const lastObservedAtMs = startedAtMs + 5 * 60_000;
      tick(beforeRestart, lastObservedAtMs, deadlineAtMs, 2, { currentValue: 51, preparation, run });
      expect(beforeRestart.flushIfDirty()).toBe(true);
      const checkpoint = persisted.savedMeteredDelivery()[0]!;

      const afterRestart = new DeferredObjectivePlanHistoryRecorder({
        ...deps, offlineRecovery: { ...deps.offlineRecovery, bootAtMs },
      });
      afterRestart.observeTick([], bootAtMs, createEmptyActivePlans(), new Map());

      const history = persisted.saved()!;
      expect(history.entries).toEqual([expect.objectContaining({
        preparation, run, outcome: 'missed', finalizedAtMs: bootAtMs, finalProgressValue: 51,
        deliveredKWh: 1 / 6, totalCost: 1 / 3,
        observedIntervals: [{ fromMs: startedAtMs, toMs: lastObservedAtMs }],
      })]);
      expect(persisted.savedMeteredDelivery()).toEqual([]);
      expect(ended).not.toHaveBeenCalled();

      const interruptedSave = buildPersistDeps(history, [checkpoint]);
      const nextBoot = bootAtMs + 60_000;
      const afterInterruptedSave = new DeferredObjectivePlanHistoryRecorder({
        ...interruptedSave.deps,
        offlineRecovery: { ...interruptedSave.deps.offlineRecovery, bootAtMs: nextBoot },
      });
      afterInterruptedSave.observeTick([], nextBoot, createEmptyActivePlans(), new Map());
      expect(interruptedSave.saved()).toEqual(history);
      expect(interruptedSave.savedMeteredDelivery()).toEqual([]);
    });

    it('integrates a held reading across quarter prices and partial endpoints', () => {
      const baseMs = Date.UTC(2026, 9, 25, 0);
      const deadlineAtMs = baseMs + 35 * 60_000;
      const persisted = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder({
        ...persisted.deps,
        getMeteredPricePeriods: () => quarterPrices(baseMs, [-2, 4, 1, 3]),
      });
      tick(recorder, baseMs + 10 * 60_000, deadlineAtMs, 2);
      tick(recorder, deadlineAtMs, deadlineAtMs, 2);
      recorder.flushIfDirty();
      const entry = persisted.saved()!.entries[0]!;
      expect(entry.deliveredKWh).toBeCloseTo(5 / 6);
      expect(entry.totalCost).toBeCloseTo(11 / 6);
      expect(entry.costDisplay).toEqual({ unit: 'SEK', divisor: 1 });
      expect(entry.hourlyContributions).toEqual([
        { atMs: baseMs, endsAtMs: baseMs + 15 * 60_000, deliveredKWh: 1 / 6, priceValue: -2, tone: 'normal' },
        { atMs: baseMs + 15 * 60_000, endsAtMs: baseMs + 30 * 60_000, deliveredKWh: 0.5, priceValue: 4, tone: 'normal' },
        { atMs: baseMs + 30 * 60_000, endsAtMs: baseMs + 45 * 60_000, deliveredKWh: 1 / 6, priceValue: 1, tone: 'normal' },
      ]);
    });

    it('keeps all energy across a missing quarter while marking its cost incomplete', () => {
      const baseMs = Date.UTC(2026, 9, 25, 0);
      const deadlineAtMs = baseMs + 45 * 60_000;
      const persisted = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder({
        ...persisted.deps,
        getMeteredPricePeriods: () => quarterPrices(baseMs, [2, 4, 1]).filter((_, i) => i !== 1),
      });
      tick(recorder, baseMs, deadlineAtMs, 2);
      tick(recorder, deadlineAtMs - 60_000, deadlineAtMs, 2);
      recorder.flushIfDirty();
      expect(persisted.savedMeteredDelivery()[0]!.deliveryPriceComplete).toBe(false);
      tick(recorder, deadlineAtMs, deadlineAtMs, 2);
      recorder.flushIfDirty();
      const entry = persisted.saved()!.entries[0]!;
      expect(entry.deliveredKWh).toBeCloseTo(1.5);
      expect(entry.totalCost).toBeUndefined();
      expect(entry.hourlyContributions).toHaveLength(2);
      expect(entry.hourlyContributions!.reduce((sum, period) => sum + period.deliveredKWh, 0)).toBeCloseTo(1);
    });

    it('resumes within a quarter without billing downtime or losing recorded cost', () => {
      const baseMs = Date.UTC(2026, 9, 25, 0);
      const deadlineAtMs = baseMs + 30 * 60_000;
      const persisted = buildPersistDeps();
      const deps = { ...persisted.deps, getMeteredPricePeriods: () => quarterPrices(baseMs, [2, 4]) };
      const before = new DeferredObjectivePlanHistoryRecorder(deps);
      tick(before, baseMs, deadlineAtMs, 2);
      tick(before, baseMs + 10 * 60_000, deadlineAtMs, 2);
      before.flushIfDirty();
      const after = new DeferredObjectivePlanHistoryRecorder(deps);
      tick(after, baseMs + 12 * 60_000, deadlineAtMs, 2);
      tick(after, deadlineAtMs, deadlineAtMs, 2);
      after.flushIfDirty();
      const entry = persisted.saved()!.entries[0]!;
      expect(entry.deliveredKWh).toBeCloseTo(14 / 15);
      expect(entry.totalCost).toBeCloseTo(43 / 15);
      expect(entry.hourlyContributions).toHaveLength(2);
      expect(entry.hourlyContributions![0]!.endsAtMs).toBe(baseMs + 15 * 60_000);
    });

    it('integrates the draw independently of objective progress', () => {
      const entry = run({
        drawKw: 2,
        progressAtEnd: 50,
        getMeteredPricePeriods: (startMs, endMs) => hourlyTestPrices(startMs, endMs)
          .map((period) => ({ ...period, priceValue: 0.5, tone: 'cheap' })),
      });
      expect(entry.deliveredKWh).toBeCloseTo(2 / 6, 6);
      expect(entry.totalCost).toBeCloseTo(1 / 6, 6);
      expect(entry.hourlyContributions).toEqual([{
        atMs: 0, endsAtMs: (0) + HOUR_MS,
        deliveredKWh: 2 / 6,
        priceValue: 0.5,
        tone: 'cheap',
      }]);
    });

    it('persists exact zero delivery from a real meter', () => {
      const entry = run({ drawKw: 0, progressAtEnd: 55 });
      expect(entry.deliveredKWh).toBe(0);
      expect(entry.totalCost).toBe(0);
    });

    it('keeps delivery when price data is absent and omits incomplete cost', () => {
      const entry = run({ drawKw: 3 });
      expect(entry.deliveredKWh).toBeCloseTo(0.5, 6);
      expect(entry.totalCost).toBeUndefined();
      expect(entry.hourlyContributions).toBeUndefined();
    });

    it('does not integrate beyond the task deadline when the lifecycle tick is late', () => {
      const persisted = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      const deadlineAtMs = 5 * 60_000;
      tick(recorder, 0, deadlineAtMs, 2);
      tick(recorder, 10 * 60_000, deadlineAtMs, 2);
      recorder.flushIfDirty();

      expect(persisted.saved()!.entries[0]!.deliveredKWh).toBeCloseTo(1 / 6, 6);
    });

    // Regression, prod 2026-09-23/24: a water heater drew a steady 2.865 kW from
    // 20:00:44 to 21:06:00. Homey reports `measure_power` only on change, and
    // delivery was booked from those source reports with a 10-min "sample gap"
    // cap, which dropped the whole stretch: a run that delivered ≥ 4.1 kWh
    // finalized at 0.24 kWh.
    it('books a steady draw across a long stretch without a change', () => {
      const persisted = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      const deadlineAtMs = 2 * HOUR_MS;
      tick(recorder, 0, deadlineAtMs, 0);
      tick(recorder, 30 * 60_000, deadlineAtMs, 3);
      tick(recorder, 95 * 60_000, deadlineAtMs, 0);
      tick(recorder, deadlineAtMs, deadlineAtMs, 0);
      recorder.flushIfDirty();

      expect(persisted.saved()!.entries[0]!.deliveredKWh).toBeCloseTo(3 * (65 / 60), 6);
    });

    it('books up to a tick where the device is missing, then nothing until it returns', () => {
      const persisted = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      const deadlineAtMs = 15 * 60_000;
      tick(recorder, 0, deadlineAtMs, 2);
      tick(recorder, 5 * 60_000, deadlineAtMs, null);
      tick(recorder, 10 * 60_000, deadlineAtMs, 2);
      tick(recorder, deadlineAtMs, deadlineAtMs, 2);
      recorder.flushIfDirty();

      // 0–5 min at 2 kW, the absent 5–10 min booked as nothing, 10–15 min at 2 kW.
      expect(persisted.saved()!.entries[0]!.deliveredKWh).toBeCloseTo(1 / 3, 6);
    });

    // A device leaves the lifecycle's device list for a lasting reason (the owner
    // turned "Managed by PELS" off, moved it to a sub-home, deleted it) while its
    // task stays open. Its last draw is not a reading of what it drew since.
    it('does not book a device that stays out of the device list until the deadline', () => {
      const persisted = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      const deadlineAtMs = 8 * HOUR_MS;
      tick(recorder, 0, deadlineAtMs, 3);
      tick(recorder, 30_000, deadlineAtMs, null, { reasonCode: 'objective_device_unmanaged' });
      for (let nowMs = HOUR_MS; nowMs < deadlineAtMs; nowMs += HOUR_MS) {
        tick(recorder, nowMs, deadlineAtMs, null, { reasonCode: 'objective_device_unmanaged' });
      }
      tick(recorder, deadlineAtMs, deadlineAtMs, null, { reasonCode: 'objective_device_unmanaged' });
      recorder.flushIfDirty();

      expect(persisted.saved()!.entries[0]!.deliveredKWh).toBeCloseTo(3 * (30 / 3600), 6);
    });

    it('books up to the moment a user replaces the task', () => {
      const persisted = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      const deadlineAtMs = HOUR_MS;
      tick(recorder, 0, deadlineAtMs, 2);
      recorder.finalizeForUserChange('dev', 15 * 60_000, 'replaced');
      recorder.flushIfDirty();

      expect(persisted.saved()!.entries[0]!.deliveredKWh).toBeCloseTo(0.5, 6);
    });

    it('books up to the deadline when a change finalizes an elapsed run between ticks', () => {
      const persisted = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      const deadlineAtMs = 10 * 60_000;
      tick(recorder, 0, deadlineAtMs, 2);
      recorder.finalizeElapsedDeadline('dev', deadlineAtMs + 5_000);
      recorder.flushIfDirty();

      expect(persisted.saved()!.entries[0]!.deliveredKWh).toBeCloseTo(1 / 3, 6);
    });

    it('restores the original commitment rather than the remaining need after restart', () => {
      const persisted = buildPersistDeps();
      const deadlineAtMs = 20 * 60_000;
      const beforeRestart = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      tick(beforeRestart, 0, deadlineAtMs, 36, { energyExpectedKWh: 10 });
      tick(beforeRestart, 10 * 60_000, deadlineAtMs, 36, { energyExpectedKWh: 10 });
      beforeRestart.flushIfDirty();

      const afterRestart = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      afterRestart.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, energyExpectedKWh: 4 })], 11 * 60_000, createEmptyActivePlans());
      afterRestart.observe([], deadlineAtMs, createEmptyActivePlans());
      afterRestart.flushIfDirty();
      expect(persisted.saved()!.entries[0]).toMatchObject({
        initialEnergyExpectedKWh: 10, deliveredKWh: 6, outcome: 'missed',
      });
    });

    // A row saved as unknown (including every row an older build saved for a
    // run still learning) stays unknown, even where a row saved as learning
    // would pass the restart gate: nothing delivered, progress unchanged.
    it('keeps a restored unknown commitment unknown after zero delivery and later ticks', () => {
      const deadlineAtMs = 20 * 60_000;
      const persisted = buildPersistDeps(undefined, [{
        version: 1,
        deliveryEvidence: { explanation: { kind: 'legacy_unrecorded' }, nonDelivery: { kind: 'none' } },
        deviceId: 'dev', deadlineAtMs, startedAtMs: 0, startProgressValue: 50,
        commitment: { kind: 'unknown' }, deliveredKWh: 0, totalCost: 0,
        costDisplay: null, deliveryPriceComplete: true, hourlyContributions: [], hourStartBookings: [],
      }]);
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, energyExpectedKWh: 4 })], 10 * 60_000, createEmptyActivePlans());
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, energyExpectedKWh: 3 })], 11 * 60_000, createEmptyActivePlans());
      recorder.flushIfDirty();
      expect(persisted.savedMeteredDelivery()[0]!.commitment).toEqual({ kind: 'unknown' });
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();
      expect(persisted.saved()!.entries[0]!.initialEnergyExpectedKWh).toBeUndefined();
      expect(persisted.saved()!.entries[0]!.deliveredKWh).toBe(0);
    });

    describe('a run still learning when PELS restarts', () => {
      // Regression, prod 2026-10-01/02: an EV task started ten minutes before a
      // restart while its rate was still being learned. The run was saved as
      // `unknown`, so it never captured its requirement after the restart.
      // Main now saves every open run, so every run still learning at a
      // restart lost its chance this way.
      const learning = { energyNeededKWh: null, energyExpectedKWh: null };
      const resolved = { energyNeededKWh: 5, energyExpectedKWh: 3 };
      const deadlineAtMs = 2 * HOUR_MS;

      const saveWhileLearning = (drawKw: number, overrides: Partial<Parameters<typeof makeDiag>[0]> = {}) => {
        const persisted = buildPersistDeps();
        const before = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
        tick(before, 0, deadlineAtMs, drawKw, { ...learning, ...overrides });
        tick(before, 10 * 60_000, deadlineAtMs, drawKw, { ...learning, ...overrides });
        expect(before.flushIfDirty()).toBe(true);
        return persisted;
      };

      // Restart, then two post-restart ticks: the first restores the run, the
      // second is the first cycle that can capture.
      type DiagOverrides = Partial<Parameters<typeof makeDiag>[0]>;
      const resumeAndFinish = (
        persisted: ReturnType<typeof buildPersistDeps>,
        afterRestart: DiagOverrides,
        finish: [DiagOverrides, DiagOverrides] = [{ currentValue: 55 }, { currentValue: 58 }],
      ) => {
        const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
        tick(recorder, 15 * 60_000, deadlineAtMs, 0, { ...resolved, ...afterRestart });
        tick(recorder, 20 * 60_000, deadlineAtMs, 2, { ...resolved, ...afterRestart });
        recorder.flushIfDirty();
        const savedCommitment = persisted.savedMeteredDelivery()[0]!.commitment;
        tick(recorder, HOUR_MS, deadlineAtMs, 2, finish[0]);
        tick(recorder, deadlineAtMs, deadlineAtMs, 0, finish[1]);
        recorder.flushIfDirty();
        return { savedCommitment, entry: persisted.saved()!.entries[0]! };
      };

      it('saves the run as learning with its start progress', () => {
        const persisted = saveWhileLearning(0);
        expect(persisted.savedMeteredDelivery()[0]).toMatchObject({
          commitment: { kind: 'learning', startProgressValue: 50 }, startProgressValue: 50, deliveredKWh: 0,
        });
      });

      it('captures the requirement when nothing was delivered and progress stood still', () => {
        const { savedCommitment, entry } = resumeAndFinish(saveWhileLearning(0), {});
        expect(savedCommitment).toEqual({ kind: 'known', kwh: 3 });
        expect(entry).toMatchObject({ outcome: 'missed', initialEnergyExpectedKWh: 3, startProgressValue: 50 });
      });

      it('treats a reading that fell back while PELS was down as no progress', () => {
        const { entry } = resumeAndFinish(saveWhileLearning(0), { currentValue: 49 });
        expect(entry.initialEnergyExpectedKWh).toBe(3);
      });

      it('treats a rise below the restart deadband as a sensor tick, not progress', () => {
        // 0.3 °C is under the 0.5 °C temperature deadband.
        const { savedCommitment } = resumeAndFinish(saveWhileLearning(0), { currentValue: 50.3 });
        expect(savedCommitment).toEqual({ kind: 'known', kwh: 3 });
      });

      it('saves a learning run that was delivered energy as unknown, and keeps it unknown', () => {
        const persisted = saveWhileLearning(1);
        // What the next plannable tick decides anyway; an older build rejects a
        // `learning` row and would delete it with its delivery.
        expect(persisted.savedMeteredDelivery()[0]!.commitment).toEqual({ kind: 'unknown' });
        expect(persisted.savedMeteredDelivery()[0]!.deliveredKWh).toBeCloseTo(1 / 6, 6);
        const { savedCommitment, entry } = resumeAndFinish(persisted, {});
        expect(savedCommitment).toEqual({ kind: 'unknown' });
        expect(entry.initialEnergyExpectedKWh).toBeUndefined();
      });

      it('keeps the commitment unknown when progress moved while PELS was down', () => {
        const { savedCommitment, entry } = resumeAndFinish(saveWhileLearning(0), { currentValue: 53 });
        expect(savedCommitment).toEqual({ kind: 'unknown' });
        expect(entry.initialEnergyExpectedKWh).toBeUndefined();
        // The run began where it stood before the restart.
        expect(entry.startProgressValue).toBe(50);
      });

      it('saves a learning run with no trusted start as unknown, and keeps it unknown', () => {
        // Nothing could show after a restart that the run stood still while
        // PELS was down, and a start adopted after it would measure only from
        // the restart.
        const persisted = saveWhileLearning(0, { reasonCode: 'objective_progress_stale' });
        expect(persisted.savedMeteredDelivery()[0]).toMatchObject({
          commitment: { kind: 'unknown' }, startProgressValue: null,
        });
        const { savedCommitment, entry } = resumeAndFinish(persisted, {});
        expect(savedCommitment).toEqual({ kind: 'unknown' });
        expect(entry.initialEnergyExpectedKWh).toBeUndefined();
        // Nothing trusted before the restart, so the first trusted reading after it.
        expect(entry.startProgressValue).toBe(50);
      });

      it('finalizes a learning run whose deadline passed while PELS was down, without a commitment', () => {
        const persisted = buildPersistDeps(undefined, [{
        version: 1,
          deliveryEvidence: { explanation: { kind: 'legacy_unrecorded' }, nonDelivery: { kind: 'none' } },
          deviceId: 'dev', deadlineAtMs, startedAtMs: 0, startProgressValue: 50,
          commitment: { kind: 'learning', startProgressValue: 50 }, deliveredKWh: 0, totalCost: 0, costDisplay: null,
          deliveryPriceComplete: true, hourlyContributions: [], hourStartBookings: [{ atMs: 0, endsAtMs: (0) + HOUR_MS, bookedKWh: 2 }],
        }]);
        const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
        // The first tick back is past the deadline; a requirement stated now is
        // not one the run started with.
        tick(recorder, deadlineAtMs + 10 * 60_000, deadlineAtMs, 0, resolved);
        recorder.flushIfDirty();
        const entry = persisted.saved()!.entries[0]!;
        expect(entry).toMatchObject({
          outcome: 'missed', startedAtMs: 0, startProgressValue: 50, deliveredKWh: 0,
          hourStartBookings: [{ atMs: 0, endsAtMs: (0) + HOUR_MS, bookedKWh: 2 }],
        });
        expect(entry.initialEnergyExpectedKWh).toBeUndefined();
        expect(persisted.savedMeteredDelivery()).toEqual([]);
      });

      it('stale ticks after a restart cannot plan and leave the resumed learning state untouched', () => {
        // An untrusted reading allocates no plan, so the tick is not plannable
        // and the restart gate is not asked; the first trusted tick decides.
        const persisted = saveWhileLearning(0);
        const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
        const stale = { ...resolved, reasonCode: 'objective_progress_stale' as const };
        tick(recorder, 15 * 60_000, deadlineAtMs, 0, stale);
        tick(recorder, 20 * 60_000, deadlineAtMs, 0, stale);
        recorder.flushIfDirty();
        expect(persisted.savedMeteredDelivery()[0]!.commitment).toEqual({ kind: 'learning', startProgressValue: 50 });
        tick(recorder, 25 * 60_000, deadlineAtMs, 0, resolved);
        recorder.flushIfDirty();
        expect(persisted.savedMeteredDelivery()[0]!.commitment).toEqual({ kind: 'known', kwh: 3 });
      });

      it('applies the restart gate to a run recovered after a failed boot read', () => {
        const savedRun: PersistedMeteredDeliveryState = {
          version: 1,
          deliveryEvidence: { explanation: { kind: 'legacy_unrecorded' }, nonDelivery: { kind: 'none' } },
          deviceId: 'dev', deadlineAtMs, startedAtMs: 0, startProgressValue: 50,
          commitment: { kind: 'learning', startProgressValue: 50 }, deliveredKWh: 0, totalCost: 0, costDisplay: null,
          deliveryPriceComplete: true, hourlyContributions: [], hourStartBookings: [],
        };
        let recovered = false;
        let savedMetered: readonly PersistedMeteredDeliveryState[] = [];
        const recorder = new DeferredObjectivePlanHistoryRecorder({
          ...inertPlanHistoryDeps(),
          load: () => (recovered
            ? { snapshot: { version: 7, entries: [] }, persistenceSafe: true, meteredDeliveryStates: [savedRun] }
            : { snapshot: { version: 7, entries: [] }, persistenceSafe: false, meteredDeliveryStates: [] }),
          save: (_history, states) => { savedMetered = states; return true; },
        });
        // The boot read failed, so the run starts afresh and states its
        // requirement at once, from progress that has moved.
        const moved = { ...resolved, currentValue: 53 };
        tick(recorder, 15 * 60_000, deadlineAtMs, 0, moved);
        tick(recorder, 16 * 60_000, deadlineAtMs, 0, moved);

        recovered = true;
        expect(recorder.flushIfDirty()).toBe(true);
        expect(savedMetered).toHaveLength(1);
        // The saved learning state and start replace the live capture.
        expect(savedMetered[0]).toMatchObject({
          startedAtMs: 0, startProgressValue: 50, commitment: { kind: 'learning', startProgressValue: 50 },
        });

        // The restart gate now applies: progress moved from the saved start.
        tick(recorder, 20 * 60_000, deadlineAtMs, 0, moved);
        recorder.flushIfDirty();
        expect(savedMetered[0]!.commitment).toEqual({ kind: 'unknown' });
      });

      describe('an EV charge', () => {
        // The production regression was an EV task: SoC in %, 1 % deadband.
        const ev = (currentPercent: number): DiagOverrides => ({
          objectiveKind: 'ev_soc',
          objectiveId: 'dev:ev_soc',
          targetValue: 80,
          currentValue: currentPercent,
        });
        const finish: [DiagOverrides, DiagOverrides] = [ev(55), ev(67)];

        it('captures the requirement after the restart when the SoC did not move', () => {
          const persisted = saveWhileLearning(0, ev(40));
          expect(persisted.savedMeteredDelivery()[0]!.commitment).toEqual({ kind: 'learning', startProgressValue: 40 });
          const { savedCommitment, entry } = resumeAndFinish(persisted, ev(40), finish);
          expect(savedCommitment).toEqual({ kind: 'known', kwh: 3 });
          expect(entry).toMatchObject({ outcome: 'missed', initialEnergyExpectedKWh: 3, startProgressValue: 40 });
        });

        it('stays unknown when the SoC rose by the deadband while PELS was down', () => {
          const { savedCommitment, entry } = resumeAndFinish(saveWhileLearning(0, ev(40)), ev(41), finish);
          expect(savedCommitment).toEqual({ kind: 'unknown' });
          expect(entry.initialEnergyExpectedKWh).toBeUndefined();
          expect(entry.startProgressValue).toBe(40);
        });
      });
    });

    it('restores accumulated metered delivery after a restart without billing the downtime', () => {
      const persisted = buildPersistDeps();
      const deadlineAtMs = 15 * 60_000;
      const beforeRestart = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      tick(beforeRestart, 0, deadlineAtMs, 2);
      tick(beforeRestart, 5 * 60_000, deadlineAtMs, 2);
      expect(beforeRestart.flushIfDirty()).toBe(true);
      expect(persisted.savedMeteredDelivery()[0]?.deliveredKWh).toBeCloseTo(1 / 6, 6);

      // The first tick after a restart only re-anchors: PELS was not running.
      const afterRestart = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      afterRestart.observe([], 6 * 60_000, createEmptyActivePlans());
      expect(afterRestart.flushIfDirty()).toBe(false);
      expect(persisted.savedMeteredDelivery()[0]?.deliveredKWh).toBeCloseTo(1 / 6, 6);
      tick(afterRestart, 10 * 60_000, deadlineAtMs, 2);
      tick(afterRestart, deadlineAtMs, deadlineAtMs, 2);
      afterRestart.flushIfDirty();

      expect(persisted.saved()!.entries[0]!.deliveredKWh).toBeCloseTo(1 / 3, 6);
      expect(persisted.savedMeteredDelivery()).toEqual([]);
    });

    it('retains restored delivery and cost when the first post-restart price read throws', () => {
      const persisted = buildPersistDeps();
      const deadlineAtMs = 15 * 60_000;
      const deps = { ...persisted.deps, getMeteredPricePeriods: () => quarterPrices(0, [2]) };
      const beforeRestart = new DeferredObjectivePlanHistoryRecorder(deps);
      tick(beforeRestart, 0, deadlineAtMs, 2);
      tick(beforeRestart, 5 * 60_000, deadlineAtMs, 2);
      beforeRestart.flushIfDirty();
      const savedDelivery = persisted.savedMeteredDelivery()[0]!;
      const getMeteredPricePeriods = vi.fn(deps.getMeteredPricePeriods)
        .mockImplementationOnce(() => { throw new Error('transient settings read'); });
      const afterRestart = new DeferredObjectivePlanHistoryRecorder({ ...deps, getMeteredPricePeriods });
      expect(() => tick(afterRestart, 10 * 60_000, deadlineAtMs, 0)).toThrow('transient settings read');
      tick(afterRestart, 11 * 60_000, deadlineAtMs, 0);
      tick(afterRestart, deadlineAtMs, deadlineAtMs, 0);
      afterRestart.flushIfDirty();
      expect(persisted.saved()!.entries[0]).toMatchObject({
        deliveredKWh: savedDelivery.deliveredKWh, totalCost: savedDelivery.totalCost,
      });
      expect(persisted.saved()!.entries[0]!.hourlyContributions).toEqual(savedDelivery.hourlyContributions);
    });

    it('retains a restored run through missing diagnostics after a long restart gap', () => {
      const persisted = buildPersistDeps();
      const deadlineAtMs = 6 * HOUR_MS;
      const beforeRestart = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      tick(beforeRestart, 0, deadlineAtMs, 2);
      tick(beforeRestart, 5 * 60_000, deadlineAtMs, 2);
      expect(beforeRestart.flushIfDirty()).toBe(true);

      const afterRestart = new DeferredObjectivePlanHistoryRecorder({
        ...persisted.deps,
        offlineRecovery: { ...persisted.deps.offlineRecovery, bootAtMs: 2 * HOUR_MS },
      });
      afterRestart.observe([], 2 * HOUR_MS, createEmptyActivePlans());
      expect(afterRestart.getHistorySnapshot().entries).toEqual([]);

      tick(afterRestart, 3 * HOUR_MS, deadlineAtMs, 0);
      tick(afterRestart, deadlineAtMs, deadlineAtMs, 0);
      expect(afterRestart.getHistorySnapshot().entries).toEqual([
        expect.objectContaining({ outcome: 'missed', deliveredKWh: 1 / 6 }),
      ]);
    });

    it('finalizes restored metered delivery when the first post-restart tick is after the deadline', () => {
      const persisted = buildPersistDeps();
      const deadlineAtMs = 10 * 60_000;
      const beforeRestart = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      tick(beforeRestart, 0, deadlineAtMs, 2);
      tick(beforeRestart, 5 * 60_000, deadlineAtMs, 2);
      expect(beforeRestart.flushIfDirty()).toBe(true);

      const afterRestart = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      afterRestart.backfillFromConfig([{
        deviceId: 'dev',
        deadlineAtMs,
        targetValue: 65,
      }], 0, 11 * 60_000);
      expect(afterRestart.getHistorySnapshot().entries).toEqual([]);

      afterRestart.observe([
        makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 }),
      ], 11 * 60_000, createEmptyActivePlans());
      afterRestart.flushIfDirty();

      expect(persisted.saved()!.entries).toHaveLength(1);
      expect(persisted.saved()!.entries[0]).toMatchObject({
        outcome: 'missed',
        startedAtMs: 0,
        observedIntervals: [{ fromMs: 0, toMs: 5 * 60_000 }, { fromMs: 11 * 60_000, toMs: 11 * 60_000 }],
      });
      expect(persisted.saved()!.entries[0]!.deliveredKWh).toBeCloseTo(1 / 6, 6);
      expect(persisted.savedMeteredDelivery()).toEqual([]);
    });
  });

  describe('hour-start bookings', () => {
    // Regression, prod 2026-10-01/02: the active-plan recorder re-plans every
    // hour and each revision drops the hours that have passed, so an overnight
    // EV run's final revision held one hour shrunk to 0.03 kWh, and history
    // reported plannedKWh 0.03 against 29.6 kWh delivered.
    const buildBookingDeps = (): ReturnType<typeof buildPersistDeps> => {
      const persisted = buildPersistDeps();
      return { ...persisted, deps: { ...persisted.deps, getMeteredPricePeriods: hourlyTestPrices } };
    };
    const H0 = Date.UTC(2026, 9, 1, 19, 0, 0);
    const MIN_MS = 60_000;
    type PlanHour = DeferredObjectiveActivePlanRevisionV1['hours'][number];

    const revision = (index: number, revisedAtMs: number, hours: PlanHour[]): DeferredObjectiveActivePlanRevisionV1 => ({
      revision: index,
      revisedAtMs,
      computedFromPricesUpTo: null,
      reason: index === 1 ? 'flow_card' : 'prices_revised',
      hours,
      energyNeededKWh: 10,
      planStatus: 'on_track',
    });

    const plansFor = (
      deadlineAtMs: number,
      original: DeferredObjectiveActivePlanRevisionV1 | null,
      latest: DeferredObjectiveActivePlanRevisionV1 | null,
      // Most-recent-first log of the revisions before `latest`.
      history: DeferredObjectiveActivePlanRevisionV1[] = [],
    ) => ({
      version: 2 as const,
      plansByDeviceId: {
        dev: {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'dev',
          deviceName: 'Water Heater',
          objectiveKind: 'temperature' as const,
          targetValue: 65,
          deadlineAtMs,
          startedAtMs: H0,
          pending: latest === null,
          objectiveSignature: 'sig',
          original,
          latest,
          history,
        },
      },
    });

    const tickWith = (
      recorder: DeferredObjectivePlanHistoryRecorder,
      nowMs: number,
      deadlineAtMs: number,
      plans: ReturnType<typeof plansFor>,
    ): void => {
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentDrawKw: 2 })], nowMs, plans);
    };

    it('records each hour\'s booking at its start, so the planned total survives hourly re-plans', () => {
      const objectiveDebug = captureDebugTopic('deferred_objectives');
      const persisted = buildBookingDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      const deadlineAtMs = H0 + 4 * HOUR_MS;
      const plans = (original: DeferredObjectiveActivePlanRevisionV1 | null, latest: typeof original) => (
        plansFor(deadlineAtMs, original, latest)
      );
      // The run's first plan arrives inside its first hour, trimmed to "now".
      const rev1 = revision(1, H0 + 5 * MIN_MS, [
        { startsAtMs: H0, endsAtMs: (H0) + HOUR_MS, plannedKWh: 1.8, coversFromMs: H0 + 5 * MIN_MS },
        { startsAtMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, plannedKWh: 3 },
        { startsAtMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, plannedKWh: 3 },
        { startsAtMs: H0 + 3 * HOUR_MS, endsAtMs: (H0 + 3 * HOUR_MS) + HOUR_MS, plannedKWh: 3 },
      ]);
      // Each `:58` settle drops the hour that is ending.
      const rev2 = revision(2, H0 + 58 * MIN_MS, [
        { startsAtMs: H0, endsAtMs: (H0) + HOUR_MS, plannedKWh: 0.1, coversFromMs: H0 + 58 * MIN_MS },
        { startsAtMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, plannedKWh: 2.5 },
        { startsAtMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, plannedKWh: 3 },
        { startsAtMs: H0 + 3 * HOUR_MS, endsAtMs: (H0 + 3 * HOUR_MS) + HOUR_MS, plannedKWh: 3 },
      ]);
      // A mid-hour coordination change: not what the second hour began under.
      const rev3 = revision(3, H0 + HOUR_MS + 20 * MIN_MS, [
        { startsAtMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, plannedKWh: 1, coversFromMs: H0 + HOUR_MS + 20 * MIN_MS },
        { startsAtMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, plannedKWh: 4 },
        { startsAtMs: H0 + 3 * HOUR_MS, endsAtMs: (H0 + 3 * HOUR_MS) + HOUR_MS, plannedKWh: 3 },
      ]);
      const rev4 = revision(4, H0 + 2 * HOUR_MS + 58 * MIN_MS, [
        { startsAtMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, plannedKWh: 0.1, coversFromMs: H0 + 2 * HOUR_MS + 58 * MIN_MS },
        { startsAtMs: H0 + 3 * HOUR_MS, endsAtMs: (H0 + 3 * HOUR_MS) + HOUR_MS, plannedKWh: 2 },
      ]);
      // The final revision: one hour, shrunk to its last two minutes.
      const rev5 = revision(5, H0 + 3 * HOUR_MS + 58 * MIN_MS, [
        { startsAtMs: H0 + 3 * HOUR_MS, endsAtMs: (H0 + 3 * HOUR_MS) + HOUR_MS, plannedKWh: 0.03, coversFromMs: H0 + 3 * HOUR_MS + 58 * MIN_MS },
      ]);

      tickWith(recorder, H0 + 5 * MIN_MS, deadlineAtMs, plans(null, null));
      tickWith(recorder, H0 + 5 * MIN_MS + 30_000, deadlineAtMs, plans(rev1, rev1));
      tickWith(recorder, H0 + 58 * MIN_MS, deadlineAtMs, plans(rev1, rev1));
      tickWith(recorder, H0 + HOUR_MS + 10_000, deadlineAtMs, plans(rev1, rev2));
      tickWith(recorder, H0 + HOUR_MS + 30 * MIN_MS, deadlineAtMs, plans(rev1, rev3));
      tickWith(recorder, H0 + 2 * HOUR_MS + 10_000, deadlineAtMs, plans(rev1, rev3));
      tickWith(recorder, H0 + 3 * HOUR_MS + 10_000, deadlineAtMs, plans(rev1, rev4));
      tickWith(recorder, H0 + 3 * HOUR_MS + 58 * MIN_MS + 30_000, deadlineAtMs, plans(rev1, rev5));
      tickWith(recorder, deadlineAtMs, deadlineAtMs, plans(rev1, rev5));
      recorder.flushIfDirty();

      const entry = persisted.saved()!.entries[0]!;
      expect(entry.finalPlan!.hours).toHaveLength(1);
      expect(entry.hourStartBookings).toEqual([
        { atMs: H0 + 5 * MIN_MS, endsAtMs: H0 + HOUR_MS, bookedKWh: 1.8 },
        { atMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, bookedKWh: 2.5 },
        { atMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, bookedKWh: 4 },
        { atMs: H0 + 3 * HOUR_MS, endsAtMs: (H0 + 3 * HOUR_MS) + HOUR_MS, bookedKWh: 2 },
      ]);
      const resolvedEntry = toResolvedPlanHistoryEntry(entry, { name: 'Water Heater', objectiveKind: 'temperature' });
      expect(resolveDeferredPlanHistoryMissAttribution(resolvedEntry).plannedKWh).toBeCloseTo(10.3);
      const finalized = objectiveDebug.findEvents('deferred_objective_history_finalized')[0];
      expect(finalized?.plannedKWh).toBeCloseTo(10.3);
      // The sum includes energy re-booked after a short hour: telemetry, never
      // compared with delivery.
      // Every booked hour was observed by construction, so the coverage line
      // is hidden on an entry that carries the record.
      expect(formatPlanHistoryObservedCoverage(resolvedEntry)).toBeNull();
    });

    it('keeps saved bookings across a restart and leaves an hour that began under a rebuilt plan unrecorded', () => {
      const persisted = buildBookingDeps();
      const deadlineAtMs = H0 + 3 * HOUR_MS;
      const settled = revision(1, H0 - 2 * MIN_MS, [
        { startsAtMs: H0, endsAtMs: (H0) + HOUR_MS, plannedKWh: 3 },
        { startsAtMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, plannedKWh: 3 },
        { startsAtMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, plannedKWh: 3 },
      ]);
      const beforeRestart = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      tickWith(beforeRestart, H0 + 10_000, deadlineAtMs, plansFor(deadlineAtMs, settled, settled));
      tickWith(beforeRestart, H0 + 20 * MIN_MS, deadlineAtMs, plansFor(deadlineAtMs, settled, settled));
      beforeRestart.flushIfDirty();
      expect(persisted.savedMeteredDelivery()[0]!.hourStartBookings).toEqual([{ atMs: H0, endsAtMs: (H0) + HOUR_MS, bookedKWh: 3 }]);

      // Restart inside the first hour under a plan rebuilt after it began: the
      // hour keeps the booking saved at its start.
      const rebuiltMidHour = revision(1, H0 + 30 * MIN_MS, [
        { startsAtMs: H0, endsAtMs: (H0) + HOUR_MS, plannedKWh: 1.2, coversFromMs: H0 + 30 * MIN_MS },
        { startsAtMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, plannedKWh: 3 },
        { startsAtMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, plannedKWh: 3 },
      ]);
      const afterRestart = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      tickWith(afterRestart, H0 + 30 * MIN_MS, deadlineAtMs, plansFor(deadlineAtMs, rebuiltMidHour, rebuiltMidHour));
      tickWith(afterRestart, H0 + 45 * MIN_MS, deadlineAtMs, plansFor(deadlineAtMs, rebuiltMidHour, rebuiltMidHour));
      afterRestart.flushIfDirty();

      // Down across the second hour's start, and the persisted plan was lost:
      // the plan rebuilt after the hour began is the only revision, so no
      // revision was in force at that hour's start and it has no booking. The
      // third began under the rebuilt plan.
      const rebuiltAfterOutage = revision(1, H0 + HOUR_MS + 10 * MIN_MS, [
        { startsAtMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, plannedKWh: 2, coversFromMs: H0 + HOUR_MS + 10 * MIN_MS },
        { startsAtMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, plannedKWh: 3.5 },
      ]);
      const afterOutage = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      const outagePlans = plansFor(deadlineAtMs, rebuiltAfterOutage, rebuiltAfterOutage);
      tickWith(afterOutage, H0 + HOUR_MS + 10 * MIN_MS, deadlineAtMs, outagePlans);
      tickWith(afterOutage, H0 + 2 * HOUR_MS + 10_000, deadlineAtMs, outagePlans);
      tickWith(afterOutage, deadlineAtMs, deadlineAtMs, outagePlans);
      afterOutage.flushIfDirty();

      expect(persisted.saved()!.entries[0]!.hourStartBookings).toEqual([
        { atMs: H0, endsAtMs: (H0) + HOUR_MS, bookedKWh: 3 },
        { atMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, bookedKWh: 3.5 },
      ]);
    });

    it('reads the revision in force at an hour start from the plan history when a write lands just after it', () => {
      const persisted = buildBookingDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      const deadlineAtMs = H0 + 3 * HOUR_MS;
      const first = revision(1, H0 + 10_000, [
        { startsAtMs: H0, endsAtMs: (H0) + HOUR_MS, plannedKWh: 2, coversFromMs: H0 + 10_000 },
        { startsAtMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, plannedKWh: 3 },
        { startsAtMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, plannedKWh: 3 },
      ]);
      const settled = revision(2, H0 + 58 * MIN_MS, [
        { startsAtMs: H0, endsAtMs: (H0) + HOUR_MS, plannedKWh: 0.1, coversFromMs: H0 + 58 * MIN_MS },
        { startsAtMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, plannedKWh: 2.5 },
        { startsAtMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, plannedKWh: 3 },
      ]);
      // A coordination change written seconds into the second hour, before the
      // recorder's first tick in it.
      const coordinated = revision(3, H0 + HOUR_MS + 5_000, [
        { startsAtMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, plannedKWh: 0.8, coversFromMs: H0 + HOUR_MS + 5_000 },
        { startsAtMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, plannedKWh: 4 },
      ]);
      tickWith(recorder, H0 + 10_000, deadlineAtMs, plansFor(deadlineAtMs, first, first));
      tickWith(recorder, H0 + 59 * MIN_MS, deadlineAtMs, plansFor(deadlineAtMs, first, settled, [first]));
      tickWith(recorder, H0 + HOUR_MS + 20_000, deadlineAtMs,
        plansFor(deadlineAtMs, first, coordinated, [settled, first]));
      tickWith(recorder, deadlineAtMs - HOUR_MS + 10_000, deadlineAtMs,
        plansFor(deadlineAtMs, first, coordinated, [settled, first]));
      tickWith(recorder, deadlineAtMs, deadlineAtMs, plansFor(deadlineAtMs, first, coordinated, [settled, first]));
      recorder.flushIfDirty();

      expect(persisted.saved()!.entries[0]!.hourStartBookings).toEqual([
        { atMs: H0 + 10_000, endsAtMs: H0 + HOUR_MS, bookedKWh: 2 },
        // The second hour began under the `:58` settle, not the later write.
        { atMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, bookedKWh: 2.5 },
        { atMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, bookedKWh: 4 },
      ]);
    });

    it('records an hour that began during an outage from the revision still in force when PELS came back', () => {
      const persisted = buildBookingDeps();
      const deadlineAtMs = H0 + 3 * HOUR_MS;
      const settled = revision(1, H0 + 10_000, [
        { startsAtMs: H0, endsAtMs: (H0) + HOUR_MS, plannedKWh: 3, coversFromMs: H0 + 10_000 },
        { startsAtMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, plannedKWh: 3 },
        { startsAtMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, plannedKWh: 3 },
      ]);
      const plans = plansFor(deadlineAtMs, settled, settled);
      const beforeOutage = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      tickWith(beforeOutage, H0 + 10_000, deadlineAtMs, plans);
      tickWith(beforeOutage, H0 + 50 * MIN_MS, deadlineAtMs, plans);
      beforeOutage.flushIfDirty();

      // Down from :50 to 10 past the next hour; nothing wrote a revision, so the
      // persisted one is what the second hour began under.
      const afterOutage = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      tickWith(afterOutage, H0 + HOUR_MS + 10 * MIN_MS, deadlineAtMs, plans);
      tickWith(afterOutage, deadlineAtMs, deadlineAtMs, plans);
      afterOutage.flushIfDirty();

      expect(persisted.saved()!.entries[0]!.hourStartBookings).toEqual([
        { atMs: H0 + 10_000, endsAtMs: H0 + HOUR_MS, bookedKWh: 3 },
        { atMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, bookedKWh: 3 },
      ]);
    });

    it('books every later hour from the revision in force after a restart whose store write failed', () => {
      const persisted = buildBookingDeps();
      const deadlineAtMs = H0 + 4 * HOUR_MS;
      const stable = revision(1, H0 + 10_000, [
        { startsAtMs: H0, endsAtMs: (H0) + HOUR_MS, plannedKWh: 2, coversFromMs: H0 + 10_000 },
        { startsAtMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, plannedKWh: 3 },
        { startsAtMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, plannedKWh: 3.5 },
        { startsAtMs: H0 + 3 * HOUR_MS, endsAtMs: (H0 + 3 * HOUR_MS) + HOUR_MS, plannedKWh: 2.5 },
      ]);
      const plans = plansFor(deadlineAtMs, stable, stable);
      // The lifecycle flushes right after every observe, so the one way to
      // restart with no saved metered row is a store write that failed: the
      // run's history record then starts over after the restart, later than the
      // plan it runs under.
      const beforeRestart = new DeferredObjectivePlanHistoryRecorder({ ...persisted.deps, save: () => false });
      tickWith(beforeRestart, H0 + 10_000, deadlineAtMs, plans);
      expect(beforeRestart.flushIfDirty()).toBe(false);
      expect(persisted.savedMeteredDelivery()).toEqual([]);

      const afterRestart = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      tickWith(afterRestart, H0 + HOUR_MS + 20 * MIN_MS, deadlineAtMs, plans);
      tickWith(afterRestart, H0 + 2 * HOUR_MS + 10_000, deadlineAtMs, plans);
      tickWith(afterRestart, H0 + 3 * HOUR_MS + 10_000, deadlineAtMs, plans);
      tickWith(afterRestart, deadlineAtMs, deadlineAtMs, plans);
      afterRestart.flushIfDirty();

      expect(persisted.saved()!.entries[0]!.hourStartBookings).toEqual([
        { atMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, bookedKWh: 3 },
        { atMs: H0 + 2 * HOUR_MS, endsAtMs: (H0 + 2 * HOUR_MS) + HOUR_MS, bookedKWh: 3.5 },
        { atMs: H0 + 3 * HOUR_MS, endsAtMs: (H0 + 3 * HOUR_MS) + HOUR_MS, bookedKWh: 2.5 },
      ]);
    });

    it('merges a run recovered after a failed boot read under the live one, saved bookings first', () => {
      const deadlineAtMs = H0 + 2 * HOUR_MS;
      const savedRun: PersistedMeteredDeliveryState = {
      version: 1,
        deliveryEvidence: {
          explanation: { kind: 'legacy_unrecorded' },
          nonDelivery: { kind: 'confirmed', sinceMs: H0 },
          energyIdle: { kind: 'accepted' },
        },
        commitment: { kind: 'known', kwh: 5 },
        deviceId: 'dev', deadlineAtMs, startedAtMs: H0, startProgressValue: 50,
        deliveredKWh: 0.5, totalCost: 0, costDisplay: null,
        deliveryPriceComplete: true, hourlyContributions: [], hourStartBookings: [{ atMs: H0, endsAtMs: (H0) + HOUR_MS, bookedKWh: 3 }],
      };
      let recovered = false;
      let savedHistory: DeferredObjectivePlanHistoryV7 | null = null;
      let savedMetered: readonly PersistedMeteredDeliveryState[] = [];
      const deps = inertPlanHistoryDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder({
        ...deps,
        getMeteredPricePeriods: hourlyTestPrices,
        load: () => (recovered
          ? { snapshot: { version: 7, entries: [] }, persistenceSafe: true, meteredDeliveryStates: [savedRun] }
          : { snapshot: { version: 7, entries: [] }, persistenceSafe: false, meteredDeliveryStates: [] }),
        save: (history, states) => { savedHistory = history; savedMetered = states; return true; },
      });
      // The boot read failed, so the run starts afresh under a plan rebuilt
      // after its first hour began and books that hour from it.
      const rebuilt = revision(1, H0 + 15 * MIN_MS, [
        { startsAtMs: H0, endsAtMs: (H0) + HOUR_MS, plannedKWh: 1.2, coversFromMs: H0 + 15 * MIN_MS },
        { startsAtMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, plannedKWh: 3 },
      ]);
      const plans = plansFor(deadlineAtMs, rebuilt, rebuilt);
      tickWith(recorder, H0 + 15 * MIN_MS, deadlineAtMs, plans);

      recovered = true;
      expect(recorder.flushIfDirty()).toBe(true);
      expect(savedMetered).toHaveLength(1);
      expect(savedMetered[0]?.deliveryEvidence.energyIdle).toEqual({ kind: 'uncertain' });
      // The saved booking, captured when the hour began, replaces the live one.
      expect(savedMetered[0]).toMatchObject({ startedAtMs: H0, hourStartBookings: [{ atMs: H0, endsAtMs: (H0) + HOUR_MS, bookedKWh: 3 }] });

      tickWith(recorder, H0 + HOUR_MS + 10_000, deadlineAtMs, plans);
      tickWith(recorder, deadlineAtMs, deadlineAtMs, plans);
      recorder.flushIfDirty();
      expect(savedHistory!.entries[0]!.hourStartBookings).toEqual([
        { atMs: H0, endsAtMs: (H0) + HOUR_MS, bookedKWh: 3 },
        { atMs: H0 + HOUR_MS, endsAtMs: (H0 + HOUR_MS) + HOUR_MS, bookedKWh: 3 },
      ]);
    });

    it('omits the record when the run never had a plan', () => {
      const persisted = buildBookingDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(persisted.deps);
      const deadlineAtMs = H0 + HOUR_MS;
      tickWith(recorder, H0, deadlineAtMs, plansFor(deadlineAtMs, null, null));
      tickWith(recorder, deadlineAtMs, deadlineAtMs, plansFor(deadlineAtMs, null, null));
      recorder.flushIfDirty();
      expect(persisted.saved()!.entries[0]!.hourStartBookings).toBeUndefined();
    });
  });

  describe('stall promotion (`metReason: "stalled"`)', () => {
    // Regression target: production Connected 300 run 7791d6c5 — the tank
    // plateaued at ~61.8 °C against a 65 °C target after ~10 h. The horizon
    // planner kept reporting `on_track` / `cannot_meet` instead of
    // `satisfied`, so the existing path classified the run as `missed`.
    // With the idle-classifier bridge in place, the recorder accepts the
    // device's "as warm as it'll hold" plateau as a success.
    it('records accepted near-target completion while the forecast remains unmet', () => {
      const { deps, saved } = buildPersistDeps();

      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      // Run starts cold; classifier hasn't fired yet.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 60.9 })],
        0,
        createEmptyActivePlans(),
      );
      // 3 hours in: device has plateaued near setpoint; the classifier
      // reports `near_target_idle`. The horizon planner still says
      // `on_track` because (target − current) > 0.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 61.8, completion: acceptedThermalCompletion })],
        3 * HOUR_MS,
        createEmptyActivePlans(),
      );
      // 5 hours in: tank drifts down a bit (post-stall cooling). Without
      // the freeze, `finalProgressC` would track this drift; with the
      // freeze it should stay at 61.8.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 60.4, completion: acceptedThermalCompletion })],
        5 * HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('met');
      expect(entry.metReason).toBe('stalled');
      expect(entry.metAtMs).toBe(3 * HOUR_MS);
      expect(entry.finalProgressValue).toBeCloseTo(61.8, 1);
    });

    // Regression: production Connected 300, 2026-08-24. PELS parks a managed
    // device by writing a LOWER setback setpoint (`target_temperature = 40` at
    // 10:59:54Z); ~30 s later the classifier reported `near_target_idle` — but
    // against that setback, not against the smart-task target (45 °C at the
    // time; this fixture uses the 65 °C default for the same shape). The
    // recorder promoted on the bare verdict, and because stall promotion is
    // terminal by design the run stayed `satisfied` through a later 18 °C
    // collapse and finalized `met` on 6.67 of 10.89 planned kWh.
    //
    // Design of record: `notes/deferred-load-objectives/README.md` § "Observer
    // stall evidence" — the evidence "applies only when that setpoint is at
    // least the smart-task target. A classification against a lowered
    // ordinary-mode setpoint must never satisfy a higher smart-task target."
    it('does not promote when the stall was classified against a setback below the task target', () => {
      const { deps, saved } = buildPersistDeps();

      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      // Tank parked at the 40 °C setback PELS wrote; the task wants 65 °C.

      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 40.9 })],
        0,
        createEmptyActivePlans(),
      );
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 40.6 })],
        3 * HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.metReason).toBeUndefined();
      expect(entry.outcome).toBe('missed');
    });

    // Completion is an input to history even when no price allocation exists.
    it('trusts resolved near-target completion without an allocated plan', () => {
      const { deps, saved } = buildPersistDeps();

      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 60.9, horizonPlan: undefined,
          trajectory: { kind: 'unavailable', reasonCode: 'objective_missing_price_horizon' },
          reasonCode: 'objective_missing_price_horizon' })],
        0,
        createEmptyActivePlans(),
      );
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 61.8, horizonPlan: undefined,
          trajectory: { kind: 'unavailable', reasonCode: 'objective_missing_price_horizon' },
          reasonCode: 'objective_missing_price_horizon', completion: acceptedThermalCompletion })],
        3 * HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('met');
      expect(entry.metReason).toBe('stalled');
    });

    it('keeps recording 15-minute post-stall samples while near-target acceptance holds', () => {
      // The stall freeze pins `satisfied` / `metAtMs` / `finalProgress*` at
      // the plateau reading, but the progress-sample ring is deliberately NOT
      // frozen — the post-stall coast is exactly what the 15-minute grid is
      // meant to make visible on the trajectory chart. This guards the
      // interaction at the new cadence: quarter-hour post-stall readings keep
      // landing as samples without thawing the frozen headline values.
      const { deps, saved } = buildPersistDeps();

      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      const QUARTER_MS = 15 * 60 * 1000;

      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 60.9 })],
        0,
        createEmptyActivePlans(),
      );
      // Plateau reached; classifier promotes the run to met(stalled).
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 61.8, completion: acceptedThermalCompletion })],
        3 * HOUR_MS,
        createEmptyActivePlans(),
      );
      // Post-stall cooling observed every 15 minutes.
      const coast = [61.6, 61.3, 61.1, 60.8];
      coast.forEach((temperature, i) => {
        recorder.observe(
          [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: temperature, completion: acceptedThermalCompletion })],
          3 * HOUR_MS + (i + 1) * QUARTER_MS,
          createEmptyActivePlans(),
        );
      });
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      // Frozen headline: the plateau reading, not the coast.
      expect(entry.outcome).toBe('met');
      expect(entry.metReason).toBe('stalled');
      expect(entry.metAtMs).toBe(3 * HOUR_MS);
      expect(entry.finalProgressValue).toBeCloseTo(61.8, 1);
      // Un-frozen ring: each post-stall quarter-hour reading landed as its
      // own sample (start, plateau, then the four coast readings).
      expect(entry.progressSamples!.map((s) => s.value)).toEqual(
        [60.9, 61.8, ...coast],
      );
      expect(entry.progressSamples!.map((s) => s.atMs)).toEqual([
        0,
        3 * HOUR_MS,
        3 * HOUR_MS + QUARTER_MS,
        3 * HOUR_MS + 2 * QUARTER_MS,
        3 * HOUR_MS + 3 * QUARTER_MS,
        3 * HOUR_MS + 4 * QUARTER_MS,
      ]);
    });

    it('keeps metReason "stalled" when the live status was producer-resolved to satisfied', () => {
      // Completion records the observer's reason independently of the raw
      // trajectory and its satisfied presentation overlay.
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      const resolvedDiag = (currentTemperatureC: number) => makeDiag({
        deviceId: 'dev',
        deadlineAtMs,
        currentValue: currentTemperatureC,
        trajectory: { kind: 'resolved', status: 'satisfied' },
        reasonCode: 'objective_stalled_near_target', completion: acceptedThermalCompletion,
        horizonPlan: makeHorizon({ status: 'cannot_meet', statusDetail: 'target_cannot_be_met' }),
      });

      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 60.9 })], 0, createEmptyActivePlans());
      recorder.observe(
        [resolvedDiag(61.8)],
        3 * HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('met');
      expect(entry.metReason).toBe('stalled');
    });

    it('keeps a run unmet below its requested target at a car limit', () => {
      // Production, 2026-09-26: an 80 % task on a car that stops at 70 %. The
      // requested 80 % stays the target, so the run is not met at 70; the Easee
      // then ended the session and read unplugged, which is a non-plannable tick
      // with no progress.
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 9 * HOUR_MS;
      const ev = {
        deviceId: 'ev',
        deadlineAtMs,
        objectiveKind: 'ev_soc' as const,
        objectiveId: 'ev:ev_soc',
        targetValue: 80,
        reachableTargetValue: 70,
      };
      recorder.observe([makeDiag({ ...ev, currentValue: 53 })], 0, createEmptyActivePlans());
      recorder.observe([makeDiag({
        ...ev,
        currentValue: 70,
        trajectory: { kind: 'resolved', status: 'satisfied' },
        horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
      })], 6 * HOUR_MS, createEmptyActivePlans());
      // A tick that cannot plan but still reads 70 %: at the target it can reach.
      recorder.observe([makeDiag({
        ...ev,
        currentValue: 70,
        trajectory: { kind: 'unavailable', reasonCode: 'objective_missing_price_horizon' },
        reasonCode: 'objective_missing_price_horizon',
        horizonPlan: undefined,
      })], 6 * HOUR_MS + 60_000, createEmptyActivePlans());
      recorder.observe([makeDiag({
        ...ev,
        currentValue: null,
        trajectory: { kind: 'unavailable', reasonCode: 'objective_invalid_session' },
        reasonCode: 'objective_invalid_session',
        horizonPlan: undefined,
      })], 7 * HOUR_MS, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('missed');
      expect(entry.metReason).toBeUndefined();
      expect(entry.finalProgressValue).toBe(70);
    });

    it('re-opens a run met at a car limit once the limit is gone and the charge is short', () => {
      // A car charging past its qualified limit disproves it; the task's full
      // target is back, and a reading below it is not "at target" any more.
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 9 * HOUR_MS;
      const ev = {
        deviceId: 'ev',
        deadlineAtMs,
        objectiveKind: 'ev_soc' as const,
        objectiveId: 'ev:ev_soc',
        targetValue: 80,
      };
      recorder.observe([makeDiag({
        ...ev,
        reachableTargetValue: 70,
        currentValue: 70,
        trajectory: { kind: 'resolved', status: 'satisfied' },
        horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
      })], 0, createEmptyActivePlans());
      recorder.observe([makeDiag({ ...ev, currentValue: 72 })], HOUR_MS, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('missed');
      expect(entry.metReason).toBeUndefined();
    });

    it('meets a car that arrived above its target the ordinary way, cap or not', () => {
      // Fast-charged on a trip to 85 %: the car reached the owner's 80 % target,
      // so the run is not "met at the car's limit".
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 9 * HOUR_MS;
      recorder.observe([makeDiag({
        deviceId: 'ev',
        deadlineAtMs,
        objectiveKind: 'ev_soc',
        objectiveId: 'ev:ev_soc',
        targetValue: 80,
        reachableTargetValue: 70,
        currentValue: 85,
        trajectory: { kind: 'resolved', status: 'satisfied' },
        horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
      })], 0, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('met');
      expect(entry.metReason).toBeUndefined();
    });

    it('does not write metReason on runs that crossed the target normally', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })], 0, createEmptyActivePlans());
      recorder.observe(
        [makeDiag({
          deviceId: 'dev',
          deadlineAtMs,
          currentValue: 66,
          trajectory: { kind: 'resolved', status: 'satisfied' },
          horizonPlan: makeHorizon({ status: 'satisfied', statusDetail: 'energy_already_met' }),
        })],
        3 * HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('met');
      expect(entry.metReason).toBeUndefined();
    });

    it('ignores `unresponsive` — only the stall classifications trigger stall met', () => {
      const { deps, saved } = buildPersistDeps();

      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 20 })],
        0,
        createEmptyActivePlans(),
      );
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 20 })],
        3 * HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('missed');
      expect(entry.metReason).toBeUndefined();
    });

    it('keeps a capped device unmet below the requested target', () => {
      // Connected 300 capped-internally scenario: device parks at 58 °C
      // against a 65 °C target with power cycling around its own
      // thermostat hysteresis. The cycling reset means the existing
      // `near_target_idle` path can never fire (the streak resets every
      // on-cycle), and the gap > 5 °C is outside the near-target band
      // anyway. With `capped_idle` wired in, the run finalises as
      // succeeded — same outcome as `near_target_idle` but a distinct
      // `metReason` so the postmortem can name the device's own setpoint
      // cap rather than the generic stalled copy.
      const { deps, saved } = buildPersistDeps();

      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 58 })],
        0,
        createEmptyActivePlans(),
      );
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 58 })],
        3 * HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('missed');
      expect(entry.metReason).toBeUndefined();
      expect(entry.metAtMs).toBeNull();
      expect(entry.finalProgressValue).toBeCloseTo(58, 1);
    });

    it('keeps a capped device unmet after later below-target readings', () => {
      // Mirrors the `near_target_idle` stickiness — the device having
      // accepted the run against its own cap is terminal even if the
      // A capped-device classification never overrides an unmet evaluation.
      const { deps, saved } = buildPersistDeps();

      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;


      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 58 })],
        HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 58 })],
        2 * HOUR_MS,
        createEmptyActivePlans(),
      );
      // Classifier exits capped_idle (e.g. user lowered PELS target);
      // the already-promoted record must not retract.

      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 55 })],
        4 * HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('missed');
      expect(entry.metReason).toBeUndefined();
      expect(entry.finalProgressValue).toBeCloseTo(55, 1);
    });

    it('reopens near-target completion after the observer exits its accepted band', () => {
      const { deps, saved } = buildPersistDeps();

      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;


      // The first evaluator verdict is unmet.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 61.8 })],
        HOUR_MS,
        createEmptyActivePlans(),
      );
      // Second tick: existing record, classifier still reports
      // near_target_idle → promotion fires here.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 61.8, completion: acceptedThermalCompletion })],
        2 * HOUR_MS,
        createEmptyActivePlans(),
      );
      // Classifier subsequently exits idle (tank cooled below the
      // hysteresis exit threshold) — the live acceptance must reopen.

      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 55 })],
        4 * HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('missed');
      expect(entry.metReason).toBeUndefined();
      expect(entry.finalProgressValue).toBeCloseTo(55, 1);
    });

    it('records completion at the evaluator acceptance tick', () => {
      // The evaluator owns carryover eligibility. History records the tick
      // where its input first accepts completion, independently of allocation.
      const { deps, saved } = buildPersistDeps();

      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      // The evaluator has not accepted completion on this first observation.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })],
        0,
        createEmptyActivePlans(),
      );
      // Subsequent tick: classification is fresh and authoritative.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 51, completion: acceptedThermalCompletion })],
        HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('met');
      expect(entry.metReason).toBe('stalled');
      // Promotion lands on the second tick, not the first.
      expect(entry.metAtMs).toBe(HOUR_MS);
    });

    it('captures the live diagnostic reading into finalProgress at promotion time even on a non-plannable tick', () => {
      // A non-plannable tick with known progress must capture its live
      // plateau rather than freezing the previous plannable reading.
      const { deps, saved } = buildPersistDeps();

      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      const unknown = (): DeferredObjectiveDiagnostic['trajectory'] => (
        { kind: 'unavailable', reasonCode: 'objective_progress_stale' }
      );

      // The first observation has an unmet completion verdict.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })],
        0,
        createEmptyActivePlans(),
      );
      // The evaluator accepts the live plateau despite an unavailable
      // forecast. History must capture its 61.8 C reading.
      recorder.observe(
        [makeDiag({
          deviceId: 'dev',
          deadlineAtMs,
          currentValue: 61.8, completion: acceptedThermalCompletion,
          trajectory: unknown(),
          // `objective_missing_charge_rate` is a non-plannable reason
          // outside the untrustworthy set — the diag carries a real
          // temperature reading, so known operational progress should let
          // promotion capture it.
          reasonCode: 'objective_missing_charge_rate',
          horizonPlan: undefined,
        })],
        HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('met');
      expect(entry.metReason).toBe('stalled');
      // The promotion captured the live plateau reading, not the prior
      // plannable tick's 50 °C value.
      expect(entry.finalProgressValue).toBeCloseTo(61.8, 1);
    });

    it('does not promote when only the first tick fires near_target_idle (no subsequent ticks)', () => {
      // Device-keyed evidence cannot override the evaluator's unmet verdict.
      const { deps, saved } = buildPersistDeps();

      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50 })],
        0,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('missed');
      expect(entry.metReason).toBeUndefined();
    });

    it('a near-target run still satisfied at replacement finalizes as met', () => {
      // Current acceptance counts as success; a trusted exit must reopen it.
      const { deps, saved } = buildPersistDeps();

      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      // The evaluator accepts completion on the second observation.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 61.8 })],
        HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 61.8, completion: acceptedThermalCompletion })],
        2 * HOUR_MS,
        createEmptyActivePlans(),
      );
      recorder.finalizeForUserChange('dev', 3 * HOUR_MS, 'replaced');
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('met');
      expect(entry.metReason).toBe('stalled');
    });

    it('Connected 300 internal cap remains unmet end-to-end', async () => {
      // Full reproducer of the bug: Connected 300 capped internally
      // at ~60 °C with a 65 °C smart-task target. The classifier
      // observes a cycling+stable-temp+gap-too-big pattern over the
      // window and reports `capped_idle`; the recorder's
      const { createIdleClassifier } = await import('../../lib/observer/idleClassifier.js');
      const { CAPPED_IDLE_MIN_WINDOW_MS } = await import('../../lib/observer/idleDetector.js');

      const classifier = createIdleClassifier(testLogger);
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      // Drive the classifier with cycling+stable-temp ticks across the
      // 20-min window so it transitions to `capped_idle`. Tank parked
      // at 58 °C (7 °C gap from the 65 °C target).
      const tickMs = 30_000;
      let cursor = 0;
      let drawing = true;
      while (cursor <= CAPPED_IDLE_MIN_WINDOW_MS) {
        classifier.classifyAll([{
          id: 'dev',
          name: 'Connected 300',
          currentState: 'on',
          currentDrawKw: drawing ? 1.2 : 0,
          temperature: { currentTemperature: 58, currentTarget: 65 },
          plannedState: 'keep',
        }], cursor);
        cursor += tickMs;
        drawing = !drawing;
      }
      expect(classifier.getClassification('dev')).toBe('capped_idle');

      // Recorder observes a few cycles before stall promotion. First
      // observation seeds the in-progress record (without a classifier
      // — the first-tick carryover guard skips stall promotion on
      // the very first cycle). Subsequent observations pass through the
      // classifier and trigger the capped_idle promotion.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 58 })],
        0,
        createEmptyActivePlans(),
      );
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 58 })],
        CAPPED_IDLE_MIN_WINDOW_MS + tickMs,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      // Run finalises as succeeded — not the buggy "missed" verdict this
      // pattern used to produce. The metReason names the device cap so
      // the postmortem can route to the correct recourse copy.
      expect(entry.outcome).toBe('missed');
      expect(entry.metReason).toBeUndefined();
      expect(entry.finalProgressValue).toBeCloseTo(58, 1);
    });
  });

  describe('miss attribution (plan-time provenance + structured log)', () => {
    // Active plan carrying the provenance the attribution rests on: a
    // low-confidence learned rate over few accepted samples, plus the
    // committed full-hour floor power.
    const buildProvenancedPlans = (params: {
      deviceId: string;
      deadlineAtMs: number;
      confidence?: 'low' | 'medium' | 'high' | null;
      acceptedSamples?: number;
      planningSpeedKw?: number;
    }) => ({
      version: 2 as const,
      plansByDeviceId: {
        [params.deviceId]: {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: params.deviceId,
          deviceName: 'Water Heater',
          objectiveKind: 'temperature' as const,
          targetValue: 65,
          deadlineAtMs: params.deadlineAtMs,
          startedAtMs: 0,
          pending: false,
          objectiveSignature: 'sig',
          ...(params.planningSpeedKw !== undefined
            ? { initialPlanningSpeedKw: params.planningSpeedKw }
            : {}),
          kwhPerUnitProvenance: {
            source: 'learned' as const,
            kWhPerUnit: 1.5,
            acceptedSamples: params.acceptedSamples ?? 3,
            confidence: params.confidence ?? 'low',
            lastAcceptedAtMs: 0,
          },
          original: {
            revision: 1,
            revisedAtMs: 0,
            computedFromPricesUpTo: null,
            reason: 'flow_card' as const,
            hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 2.0 }],
            energyNeededKWh: 2.0,
            planStatus: 'cannot_meet' as const,
          },
          latest: {
            revision: 1,
            revisedAtMs: 0,
            computedFromPricesUpTo: null,
            reason: 'flow_card' as const,
            hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 2.0 }],
            energyNeededKWh: 2.0,
            planStatus: 'cannot_meet' as const,
          },
        },
      },
    });

    const driveMissedRun = (deps: PlanHistoryPersistDeps, plans: ReturnType<typeof buildProvenancedPlans>) => {
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      // Observed below target throughout, then swept at the deadline → missed.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs, currentValue: 50, currentDrawKw: null,
          trajectory: { kind: 'resolved', status: 'cannot_meet' } })],
        0,
        plans,
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();
      return recorder;
    };

    it('captures plan-time confidence, accepted samples, and the committed floor onto the snapshot', () => {
      const { deps, saved } = buildPersistDeps();
      driveMissedRun(deps, buildProvenancedPlans({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        confidence: 'low',
        acceptedSamples: 3,
        planningSpeedKw: 3.2,
      }));
      const snapshot = saved()!.entries[0]!.finalPlan!;
      expect(snapshot.rateConfidence).toBe('low');
      expect(snapshot.acceptedSamples).toBe(3);
      expect(snapshot.planningSpeedKw).toBeCloseTo(3.2);
    });

    it('emits a finalized attribution event with the resolved miss cause', () => {
      const objectiveDebug = captureDebugTopic('deferred_objectives');
      const { deps } = buildPersistDeps();
      driveMissedRun(
        deps,
        buildProvenancedPlans({
          deviceId: 'dev',
          deadlineAtMs: 6 * HOUR_MS,
          confidence: 'low',
          acceptedSamples: 3,
        }),
      );
      const finalized = objectiveDebug.findEvents('deferred_objective_history_finalized')[0];
      // Temperature was observed at 50 °C without a measured delivery span.
      // Keep that distinction and record the learning sample count for correlation.
      expect(finalized).toMatchObject({
        outcome: 'missed',
        missCause: 'observation_unavailable',
        rateConfidence: 'low',
        acceptedSamples: 3,
      });
    });

    it('persists the mean energy on the snapshot so the UI render path resolves the same missCause as the runtime log', () => {
      // Regression for the runtime-reality P1 finding on the original miss-
      // attribution PR: the runtime log used a mean-aware comparison (via the
      // optional `energyExpectedKWh` hint threaded from the in-flight record)
      // but the UI render path read the persisted entry through
      // `formatRefinedMissCause` without the hint and fell back to the
      // buffered `plannedKWh` comparison — labelling the same run two
      // different causes. Persisting `energyExpectedKWh` onto the snapshot
      // closes that divergence (per `feedback_layering_resolution_in_producer`
      // and `feedback_ui_text_shared_with_logs`).
      //
      // Scenario: high-confidence plan with a buffered total of 5.0 kWh
      // (mean 3.0 + k·SE 2.0), delivered 3.2 kWh — buffered comparison
      // would call this `capacity_shortfall`; the mean-aware comparison
      // should resolve `energy_underestimate`.
      const objectiveDebug = captureDebugTopic('deferred_objectives');
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder({
        ...deps,
        // Delivery reaches the record the only way production produces it:
        // the observe loop's hour rollover, priced by this resolver.
        getMeteredPricePeriods: hourlyTestPrices,
      });
      const deadlineAtMs = 6 * HOUR_MS;
      const plans = {
        version: 2 as const,
        plansByDeviceId: {
          dev: {
            liveCompletion: { kind: 'unavailable' as const },
            deviceId: 'dev',
            deviceName: 'Water Heater',
            objectiveKind: 'temperature' as const,
            targetValue: 65,
            deadlineAtMs,
            startedAtMs: 0,
            pending: false,
            objectiveSignature: 'sig',
            initialPlanningSpeedKw: 2.5,
            kwhPerUnitProvenance: {
              source: 'learned' as const,
              kWhPerUnit: 1.5,
              acceptedSamples: 12,
              confidence: 'high' as const,
              lastAcceptedAtMs: 0,
            },
            original: {
              revision: 1,
              revisedAtMs: 0,
              computedFromPricesUpTo: null,
              reason: 'flow_card' as const,
              hours: [
                { startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 2.5 },
                { startsAtMs: HOUR_MS, endsAtMs: (HOUR_MS) + HOUR_MS, plannedKWh: 2.5 },
              ],
              energyNeededKWh: 5.0,
              energyExpectedKWh: 3.0,
              planStatus: 'cannot_meet' as const,
            },
            latest: {
              revision: 1,
              revisedAtMs: 0,
              computedFromPricesUpTo: null,
              reason: 'flow_card' as const,
              hours: [
                { startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 2.5 },
                { startsAtMs: HOUR_MS, endsAtMs: (HOUR_MS) + HOUR_MS, plannedKWh: 2.5 },
              ],
              energyNeededKWh: 5.0,
              energyExpectedKWh: 3.0,
              planStatus: 'cannot_meet' as const,
            },
          },
        },
      };
      // Cycle 1: observe so the recorder anchors the run's committed mean
      // requirement and feeds an hourly delivery contribution.
      //
      // The energy figures live on the DIAGNOSTIC, not just the plan revision:
      // `startRecord` captures `initialEnergyExpectedKWh` from the diagnostic
      // once, and that anchored value — not any revision snapshot — is what the
      // delivered-vs-committed comparison reads. A revision's own
      // `energyExpectedKWh` is the energy still outstanding at that moment and
      // shrinks as the run delivers, so it cannot serve as the commitment.
      recorder.observe(
        [makeDiag({ currentDrawKw: 18,
          deviceId: 'dev',
          deadlineAtMs,
          currentValue: 50,
          // Buffered 5.0 (mean 3.0 + k·SE 2.0) — the wide-buffer cold-start
          // shape this regression is about.
          energyNeededKWh: 5.0,
          energyExpectedKWh: 3.0,
          kWhPerUnitBanded: 1.6,
          trajectory: { kind: 'resolved', status: 'cannot_meet' },
        })],
        0,
        plans,
      );
      // The real meter attributes 3.0 kWh before the next diagnostic.
      recorder.observe(
        [makeDiag({ currentDrawKw: 18,
          deviceId: 'dev',
          deadlineAtMs,
          currentValue: 52,
          energyNeededKWh: 5.0,
          energyExpectedKWh: 3.0,
          kWhPerUnitBanded: 1.6,
          trajectory: { kind: 'resolved', status: 'cannot_meet' },
        })],
        HOUR_MS + 5 * 60_000,
        plans,
      );
      // Sweep at the deadline to finalize as `missed`.
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      // 1. The entry carries the anchored commitment, and the snapshot still
      //    carries its own revision's figure.
      const entry = saved()!.entries[0]!;
      expect(entry.outcome).toBe('missed');
      expect(entry.initialEnergyExpectedKWh).toBeCloseTo(3.0);
      expect(entry.finalPlan?.energyExpectedKWh).toBeCloseTo(3.0);

      // 2. UI render path (reads the persisted entry only — no live hint).
      const uiAttribution = resolveDeferredPlanHistoryMissAttribution(toResolvedPlanHistoryEntry(entry, {
        name: 'Water Heater',
        objectiveKind: 'temperature',
      }));
      expect(uiAttribution.cause).toBe('delivery_unfulfilled');

      // 3. Runtime structured log resolves the same cause.
      const finalized = objectiveDebug.findEvents('deferred_objective_history_finalized')[0];
      expect(finalized).toMatchObject({
        outcome: 'missed',
        missCause: 'delivery_unfulfilled',
      });
    });

    it('fills the commitment on the first cycle that resolves it, not only at record start', () => {
      // The record is created on first sight of a future deadline "regardless of
      // status", which routinely lands inside the learning window — the profile
      // has not resolved yet (`objective_missing_capacity`, shown as "Learning
      // energy use"), so there is no requirement to state. Capturing only at
      // `startRecord` would leave the commitment unset for a run that resolved
      // one seconds later. A smart-task device must have measured power to be
      // valid, so it learns a rate and resolves a requirement — the open
      // question is when, not whether.
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;

      // Cycle 1: still learning — no energy figures on the diagnostic at all.
      recorder.observe(
        [makeDiag({
          deviceId: 'dev',
          deadlineAtMs,
          currentValue: 50,
          energyNeededKWh: null,
          energyExpectedKWh: null,
        })],
        0,
        createEmptyActivePlans(),
      );

      // Cycle 2: the profile resolved. This is the run's committed requirement.
      recorder.observe(
        [makeDiag({
          deviceId: 'dev',
          deadlineAtMs,
          currentValue: 50,
          energyNeededKWh: 5.0,
          energyExpectedKWh: 3.0,
        })],
        HOUR_MS,
        createEmptyActivePlans(),
      );

      // Cycle 3: the remainder has shrunk. The commitment must NOT follow it —
      // first answer wins, or the basis becomes a moving target again.
      recorder.observe(
        [makeDiag({
          deviceId: 'dev',
          deadlineAtMs,
          currentValue: 58,
          energyNeededKWh: 1.4,
          energyExpectedKWh: 1.1,
        })],
        2 * HOUR_MS,
        createEmptyActivePlans(),
      );

      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.initialEnergyExpectedKWh).toBeCloseTo(3.0);
    });

    it('backfills the commitment after an exact zero-delivery interval', () => {
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder(deps);
      const deadlineAtMs = 6 * HOUR_MS;
      recorder.observe([makeDiag({ currentDrawKw: 0,
        deviceId: 'dev', deadlineAtMs, energyNeededKWh: null, energyExpectedKWh: null,
      })], 0, createEmptyActivePlans());
      recorder.observe([makeDiag({ currentDrawKw: 0,
        deviceId: 'dev', deadlineAtMs, energyNeededKWh: 5, energyExpectedKWh: 3,
      })], 5 * 60_000, createEmptyActivePlans());
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      expect(saved()!.entries[0]!.deliveredKWh).toBe(0);
      expect(saved()!.entries[0]!.initialEnergyExpectedKWh).toBe(3);
    });

    it('records no commitment when the run was still learning as delivery began', () => {
      // `resolveCommitmentKWh` reads `remainingUnits` as of the cycle it is
      // asked, so once the device has already delivered, the answer is a
      // REMAINDER — while `deliveredKWh` keeps accumulating from the run's
      // start. Freezing that remainder as the commitment would inflate the
      // delivered-vs-committed ratio and mislabel an under-delivering run as
      // `energy_underestimate`: the exact cumulative-vs-remainder confusion this
      // change removes, reintroduced one layer down. So the commitment is only
      // stated from a point where nothing has been delivered.
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectivePlanHistoryRecorder({
        ...deps,
        getMeteredPricePeriods: hourlyTestPrices,
      });
      const deadlineAtMs = 6 * HOUR_MS;

      // Cycle 1: still learning — no requirement to state.
      recorder.observe(
        [makeDiag({ currentDrawKw: 1.5,
          deviceId: 'dev',
          deadlineAtMs,
          currentValue: 50,
          energyNeededKWh: null,
          energyExpectedKWh: null,
        })],
        0,
        createEmptyActivePlans(),
      );
      // The real meter records delivery while the profile is still unresolved,
      // before any commitment could be stated.
      recorder.observe(
        [makeDiag({ currentDrawKw: 1.5,
          deviceId: 'dev',
          deadlineAtMs,
          currentValue: 56,
          energyNeededKWh: null,
          energyExpectedKWh: null,
        })],
        HOUR_MS + 5 * 60_000,
        createEmptyActivePlans(),
      );
      // Cycle 3: the profile resolves, but its figure is now a remainder.
      recorder.observe(
        [makeDiag({
          deviceId: 'dev',
          deadlineAtMs,
          currentValue: 58,
          energyNeededKWh: 2.0,
          energyExpectedKWh: 1.5,
        })],
        2 * HOUR_MS + 5 * 60_000,
        createEmptyActivePlans(),
      );
      recorder.observe([], deadlineAtMs, createEmptyActivePlans());
      recorder.flushIfDirty();

      const entry = saved()!.entries[0]!;
      expect(entry.initialEnergyExpectedKWh).toBeUndefined();
    });
  });

  describe('getBudgetOnlyMisses', () => {
    // Which runs qualify is `isBudgetOnlyMiss`'s rule (test/unit/budgetOnlyMiss.test.ts);
    // this pins that the recorder answers from its own finalized history.
    const finalized = (
      overrides: Pick<DeferredObjectivePlanHistoryRecord, 'id' | 'deviceId' | 'outcome' | 'deliveryExplanation'>
        & Partial<Pick<DeferredObjectivePlanHistoryRecord, 'metAtMs'>>,
    ): DeferredObjectivePlanHistoryRecord => ({
      metAtMs: null,
      targetValue: 65,
      deadlineAtMs: 2 * HOUR_MS,
      startedAtMs: HOUR_MS,
      finalizedAtMs: 2 * HOUR_MS,
      startProgressValue: 50,
      finalProgressValue: 60,
      initialEnergyNeededKWh: 22.5,
      usedDeadlineReserve: false,
      observedIntervals: [{ fromMs: HOUR_MS, toMs: 2 * HOUR_MS }],
      discoveredFrom: 'observation',
      originalPlan: null,
      finalPlan: null,
      ...overrides,
    });

    it('answers with the finalized budget-only misses and nothing else', () => {
      const budgetMiss = finalized({
        id: 'budget-miss',
        deviceId: 'heater',
        outcome: 'missed',
        deliveryExplanation: {
          kind: 'recorded',
          primary: { kind: 'blocked', cause: 'budget_limited' },
          contributors: ['budget_limited'],
          intervals: [{ fromMs: HOUR_MS, toMs: 2 * HOUR_MS, cause: 'budget_limited' }],
        },
      });
      const deviceCutoff = finalized({
        id: 'device-cutoff',
        deviceId: 'car',
        outcome: 'missed',
        deliveryExplanation: {
          kind: 'recorded',
          primary: { kind: 'blocked', cause: 'device_not_accepting' },
          contributors: ['budget_limited'],
          intervals: [],
        },
      });
      const metUnderBudget = finalized({
        id: 'met',
        deviceId: 'boiler',
        outcome: 'met',
        metAtMs: 2 * HOUR_MS - 1,
        deliveryExplanation: {
          kind: 'recorded',
          primary: { kind: 'blocked', cause: 'budget_limited' },
          contributors: ['budget_limited'],
          intervals: [],
        },
      });
      const legacyMiss = finalized({
        id: 'legacy-miss',
        deviceId: 'pool',
        outcome: 'missed',
        deliveryExplanation: { kind: 'legacy_unrecorded' },
      });
      const recorder = new DeferredObjectivePlanHistoryRecorder({
        ...inertPlanHistoryDeps(),
        load: () => ({
          snapshot: { version: 7, entries: [budgetMiss, deviceCutoff, metUnderBudget, legacyMiss] },
          persistenceSafe: true,
          meteredDeliveryStates: [],
        }),
        save: () => true,
      });
      expect(recorder.getBudgetOnlyMisses()).toEqual([budgetMiss]);
    });
  });
});

describe('appendRevisionLogIfNew (revisions[] cap)', () => {
  // Targeted at the MAX_REVISIONS_PER_ENTRY drop-oldest safety cap. The
  // recorder-driven path is already covered by the v4 history-detail suite;
  // this block intentionally drives the helper directly so the cap value and
  // ordering semantics are asserted in isolation, the way
  // `caps progressSamples at 200 by re-bucketing to a coarser grid` covers
  // the sibling `PROGRESS_SAMPLES_PER_ENTRY_CAP`.
  const makeRevision = (n: number): DeferredObjectiveActivePlanRevisionV1 => ({
    revision: n,
    revisedAtMs: n * HOUR_MS,
    computedFromPricesUpTo: null,
    reason: 'rate_refined',
    hours: [{ startsAtMs: n * HOUR_MS, endsAtMs: (n * HOUR_MS) + HOUR_MS, plannedKWh: 1 }],
    energyNeededKWh: 1,
    planStatus: 'on_track',
  });

  const pushN = (count: number): DeferredObjectivePlanHistoryRevisionLogEntry[] => {
    let entries: readonly DeferredObjectivePlanHistoryRevisionLogEntry[] = [];
    let previous: DeferredObjectivePlanHistoryRevisionSnapshot | null = null;
    // Revisions 2..(count+1) — `appendRevisionLogIfNew` skips revision === 1
    // (its metadata lives on `originalPlan`).
    for (let i = 2; i <= count + 1; i += 1) {
      const revision = makeRevision(i);
      entries = appendRevisionLogIfNew(entries, previous, revision);
      previous = {
        hours: revision.hours.map((hour) => ({ ...hour })),
        energyNeededKWh: revision.energyNeededKWh,
        planStatus: revision.planStatus,
        revisedAtMs: revision.revisedAtMs,
      };
    }
    return [...entries];
  };

  it('keeps all entries when count stays under the cap', () => {
    const entries = pushN(50);
    expect(entries).toHaveLength(50);
    // First push corresponds to revision 2 → revisedAtMs = 2 * HOUR_MS.
    expect(entries[0]!.atMs).toBe(2 * HOUR_MS);
    expect(entries[49]!.atMs).toBe(51 * HOUR_MS);
  });

  it('caps revisions at MAX_REVISIONS_PER_ENTRY with drop-oldest semantics', () => {
    expect(MAX_REVISIONS_PER_ENTRY).toBe(64);
    const entries = pushN(100);
    // 100 pushes (revisions 2..101) clamped to the cap.
    expect(entries).toHaveLength(MAX_REVISIONS_PER_ENTRY);
    // Drop-oldest preserves the newest revisions: the surviving window must
    // end at revision 101 (revisedAtMs = 101 * HOUR_MS) and start at the
    // revision exactly `cap - 1` slots before it (101 - 63 = 38).
    expect(entries[entries.length - 1]!.atMs).toBe(101 * HOUR_MS);
    expect(entries[0]!.atMs).toBe(38 * HOUR_MS);
    // Order preservation: strictly ascending revisedAtMs across the kept window.
    for (let i = 1; i < entries.length; i += 1) {
      expect(entries[i]!.atMs).toBeGreaterThan(entries[i - 1]!.atMs);
    }

  });
});

describe('saved runs a later run superseded', () => {
  const plans = createEmptyActivePlans();
  const deadlineAtMs = 40 * HOUR_MS;
  const tick = (
    recorder: DeferredObjectivePlanHistoryRecorder, atMs: number, targetTemperatureC: number, currentDrawKw: number,
  ): void => recorder.observe([makeDiag({
    deviceId: 'dev', deadlineAtMs, targetValue: targetTemperatureC, currentDrawKw,
  })], atMs, plans);
  // A run of the same device that began after the saved run did.
  const laterRun: DeferredObjectivePlanHistoryRecord = {
    deliveryExplanation: { kind: 'legacy_unrecorded' },
    id: 'later-run',
    deviceId: 'dev',
    targetValue: 65,
    deadlineAtMs: 20 * HOUR_MS,
    startedAtMs: 10 * HOUR_MS,
    finalizedAtMs: 20 * HOUR_MS,
    startProgressValue: 50,
    finalProgressValue: 65,
    initialEnergyNeededKWh: 10,
    outcome: 'met',
    metAtMs: 19 * HOUR_MS,
    usedDeadlineReserve: false,
    observedIntervals: [{ fromMs: 10 * HOUR_MS, toMs: 20 * HOUR_MS }],
    discoveredFrom: 'observation',
    originalPlan: null,
    finalPlan: null,
  };
  // A saved run for the current deadline, stamped before the later run began.
  const staleRow = (): PersistedMeteredDeliveryState => {
    const persisted = buildPersistDeps();
    const recorder = new DeferredObjectivePlanHistoryRecorder({
      ...persisted.deps, getMeteredPricePeriods: hourlyTestPrices,
    });
    tick(recorder, HOUR_MS, 65, 2);
    tick(recorder, 3 * HOUR_MS, 65, 2);
    recorder.flushIfDirty();
    const row = persisted.savedMeteredDelivery()[0]!;
    expect(row).toMatchObject({ startedAtMs: HOUR_MS, deliveredKWh: 4 });
    return row;
  };

  it('discards the saved run at load so a same-deadline replacement starts at its own time', () => {
    const persisted = buildPersistDeps({ version: 7, entries: [laterRun] }, [staleRow()]);
    const recorder = new DeferredObjectivePlanHistoryRecorder({
      ...persisted.deps, getMeteredPricePeriods: hourlyTestPrices,
    });
    expect(recorder.flushIfDirty()).toBe(true);
    expect(persisted.savedMeteredDelivery()).toEqual([]);

    tick(recorder, 30 * HOUR_MS, 65, 0);
    recorder.finalizeForUserChange('dev', 30.25 * HOUR_MS, 'replaced');
    tick(recorder, 30.25 * HOUR_MS, 70, 1);
    tick(recorder, 32.25 * HOUR_MS, 70, 0);
    recorder.observe([], deadlineAtMs, plans);
    recorder.flushIfDirty();

    const replacement = persisted.saved()!.entries.find((entry) => entry.targetValue === 70)!;
    expect(replacement).toMatchObject({ startedAtMs: 30.25 * HOUR_MS, deliveredKWh: 2 });
    expect(replacement.hourlyContributions!.every((hour) => hour.atMs >= 30 * HOUR_MS)).toBe(true);
  });

  it('discards the saved run when a failed boot read recovers', () => {
    const stale = staleRow();
    let recovered = false;
    const persisted = buildPersistDeps({ version: 7, entries: [laterRun] }, [stale]);
    const recorder = new DeferredObjectivePlanHistoryRecorder({
      ...persisted.deps,
      getMeteredPricePeriods: hourlyTestPrices,
      load: () => recovered ? persisted.deps.load()
        : { snapshot: { version: 7, entries: [] }, persistenceSafe: false, meteredDeliveryStates: [] },
    });
    tick(recorder, 30 * HOUR_MS, 65, 1);
    recovered = true;
    tick(recorder, 31 * HOUR_MS, 65, 0);
    recorder.flushIfDirty();
    expect(persisted.savedMeteredDelivery()).toEqual([
      expect.objectContaining({ startedAtMs: 30 * HOUR_MS, deliveredKWh: 1 }),
    ]);
  });

  it('keeps merging a saved run no later run superseded', () => {
    const earlierRun = { ...laterRun, id: 'earlier-run', startedAtMs: 0, finalizedAtMs: HOUR_MS / 2 };
    const persisted = buildPersistDeps({ version: 7, entries: [earlierRun] }, [staleRow()]);
    const recorder = new DeferredObjectivePlanHistoryRecorder({
      ...persisted.deps, getMeteredPricePeriods: hourlyTestPrices,
    });
    tick(recorder, 30 * HOUR_MS, 65, 1);
    tick(recorder, 31 * HOUR_MS, 65, 0);
    recorder.flushIfDirty();
    expect(persisted.savedMeteredDelivery()).toEqual([
      expect.objectContaining({ startedAtMs: HOUR_MS, deliveredKWh: 5 }),
    ]);
  });
});
