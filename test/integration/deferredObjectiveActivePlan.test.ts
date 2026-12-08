import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import { resolveTaskCompletion } from '../../lib/objectives/deferredObjectives/taskCompletion';
import { inactiveTaskEvaluation, type TaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { effectivePlanStatusOf } from '../../lib/objectives/deferredObjectives/effectivePlanStatusEvents';
import {
  DeferredObjectiveActivePlanRecorder,
  type ActivePlanFlowCardSeed,
  type ActivePlanPersistDeps,
} from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import type { DeferredObjectivePlanRevisionEvent } from '../../lib/objectives/deferredObjectives/planRevisionBus';
import {
  normalizeDeferredObjectiveActivePlans,
} from '../../lib/objectives/deferredObjectives/activePlanSettings';
import type {
  DeferredObjectiveDiagnostic,
  DeferredObjectiveHorizonPlan,
  DeferredObjectivePlannedBucket,
} from '../../lib/objectives/deferredObjectives';
import type {
  DeferredObjectivePlanInterval,
  DeferredObjectiveActivePlansV2,
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlanV1,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';
import {
  buildPriorityReservations,
  buildTaskAllocationContextSignature,
} from '../../lib/objectives/deferredObjectives/priorityAllocation';
import { buildReservationSegmentsFromHorizonPlan } from '../../lib/objectives/deferredObjectives/activePlanSchedule';
import { buildFrozenHorizonPlan } from '../../lib/objectives/deferredObjectives/frozenHorizonPlan';
import type { DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import { partialDouble } from '../helpers/partialDouble';
import { capacityOnlyPowerLimits, powerLimits } from '../helpers/powerLimitSettings';
import type { PowerLimitSettings } from '../../packages/contracts/src/capacitySettings';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';

// A device's committed plan as the recorder's own readers see it: the snapshot
// the settings UI, the Flow tokens, and persistence are served from.
const planOf = (
  recorder: DeferredObjectiveActivePlanRecorder,
  deviceId: string,
): DeferredObjectiveActivePlanV1 | undefined => recorder.getActivePlansSnapshot().plansByDeviceId[deviceId];

// Legacy persisted revisions predate the `energyNeededKWh`/`planStatus` fields;
// the backfill path tolerates their absence. Cast each legacy fixture revision
// so it stands in for that pre-field persisted JSON without re-adding the fields.
const legacyRevision = (
  revision: Omit<DeferredObjectiveActivePlanRevisionV1, 'energyNeededKWh' | 'planStatus'>,
): DeferredObjectiveActivePlanRevisionV1 => revision as DeferredObjectiveActivePlanRevisionV1;

const HOUR_MS = 60 * 60 * 1000;
// The recorder settles a replan revision only once per clock hour, at/after the
// :58 mark (SCHEDULE_SETTLE_OFFSET_MS). A first revision is immediate, but every
// SUBSEQUENT (replan) observe must land past :58 of a distinct hour to settle —
// so replan observe times below are `N * HOUR_MS + SETTLE_OFFSET_MS`.
const SETTLE_OFFSET_MS = 58 * 60 * 1000;
const TEMPERATURE_OBJECTIVE = partialDouble<DeferredObjectiveSettingsEntry>({
  kind: 'temperature', enforcement: 'soft', deadlineAtMs: 6 * HOUR_MS,
});

const makeBucket = (
  startMs: number,
  plannedUsefulEnergyKWh: number,
  overrides: Partial<DeferredObjectivePlannedBucket> = {},
): DeferredObjectivePlannedBucket => ({
  id: `b-${startMs}`,
  sourceBucketId: `s-${startMs}`,
  startMs,
  endMs: startMs + HOUR_MS,
  durationHours: 1,
  price: null,
  reserve: false,
  current: false,
  usefulEnergyCapacityKWh: 3,
  plannedUsefulEnergyKWh,
  keepCharging: false, booked: plannedUsefulEnergyKWh > 0,
  ...overrides,
});

const makeHorizon = (
  buckets: DeferredObjectivePlannedBucket[],
  overrides: Partial<DeferredObjectiveHorizonPlan> = {},
): DeferredObjectiveHorizonPlan => {
  const planned = buckets.reduce((sum, b) => sum + b.plannedUsefulEnergyKWh, 0);
  return {
    objectiveId: 'dev:temperature',
    kind: 'temperature',
    enforcement: 'soft',
    status: 'on_track',
    statusDetail: 'planned_with_margin',
    horizonStartMs: buckets[0]?.startMs ?? 0,
    horizonEndMs: buckets.at(-1)?.endMs ?? HOUR_MS,
    planningEndMs: buckets.at(-1)?.endMs ?? HOUR_MS,
    deadlineMarginMs: 0,
    energyNeededKWh: planned,
    plannedUsefulEnergyKWh: planned,
    unplannedUsefulEnergyKWh: 0,
    expectedStepId: 'low',
    currentBucket: null,
    plannedBuckets: buckets,
    usesDeadlineReserve: false,
    budgetContributedToShortfall: false,
    // `currentBucket: null` above, but these fixtures drive the RECORDER, which
    // never reads the claim; keep the plan internally valid and let the specs that
    // exercise admission own the claim semantics.
    currentHourClaim: 'released' as const,
    currentHourFacts: { aheadOfHourMilestone: false, cheaperHourAhead: false, coldStartFeasible: false },
    ...overrides,
  };
};

const makeDiag = (overrides: Omit<Partial<DeferredObjectiveDiagnostic>, 'targetTemperatureC' | 'currentTemperatureC'> & {
  deviceId: string;
  deadlineAtMs: number;
  // Widened to allow ev_soc fixtures to explicitly clear the temperature
  // fields with `null` (the discriminated union types these as `number`/`never`).
  targetTemperatureC?: number | null;
  currentTemperatureC?: number | null;
}): DeferredObjectiveDiagnostic => {
  const diag: DeferredObjectiveDiagnostic = {
    deviceName: 'Water Heater',
    objectiveId: `${overrides.deviceId}:temperature`,
    objectiveKind: 'temperature',
    progressDirection: 'increasing',
    enforcement: 'soft',
    trajectory: { kind: 'resolved', status: 'on_track' },
    reasonCode: 'planned_with_margin',
    targetPercent: null,
    currentPercent: null,
    targetTemperatureC: 65,
    currentTemperatureC: 50,
    currentValue: 50,
    targetValue: 65,
    deadlineLocalTime: '06:00',
    energyNeededKWh: 4.5,
    kWhPerUnitBanded: 1.5,
    kwhPerUnitLearnedMean: 1.5,
    rateConfidence: 'high',
    kwhPerUnitSource: 'learned',
    horizonBucketCount: 3,
    expectedStepId: 'low',
    horizonPlan: makeHorizon([
      makeBucket(2 * HOUR_MS, 1.5),
      makeBucket(3 * HOUR_MS, 1.5),
      makeBucket(4 * HOUR_MS, 1.5),
    ]),
    ...overrides,
  } as DeferredObjectiveDiagnostic;
  const reportedValue = diag.objectiveKind === 'temperature' ? diag.currentTemperatureC : diag.currentPercent;
  const currentValue = overrides.currentValue !== undefined ? overrides.currentValue : reportedValue;
  const targetValue = overrides.targetValue
    ?? (diag.objectiveKind === 'temperature' ? diag.targetTemperatureC : diag.targetPercent ?? diag.targetValue);
  const untrusted = ['objective_progress_stale', 'objective_missing_temperature', 'objective_invalid_session',
    'objective_missing_device', 'objective_invalid_deadline'].includes(diag.reasonCode);
  const progress: TaskEvaluation['progress'] = currentValue !== null
    && diag.progressDirection !== 'unknown' && !untrusted
    ? { kind: 'known', value: currentValue, direction: diag.progressDirection }
    : { kind: 'unobserved' };
  const completion = overrides.completion ?? (progress.kind === 'known'
    ? resolveTaskCompletion({ currentValue: progress.value, requestedTarget: targetValue,
      direction: progress.direction, thermalEvidence: { kind: 'none' } })
    : { kind: 'inactive' as const });
  const evaluation: TaskEvaluation = overrides.evaluation ?? {
    ...inactiveTaskEvaluation(diag.deviceId, overrides.deadlineAtMs, targetValue),
    progress, completion,
    planning: diag.horizonPlan !== undefined && diag.trajectory.kind === 'resolved'
      && diag.trajectory.status !== 'invalid'
      ? { kind: 'allocated', plan: diag.horizonPlan }
      : { kind: 'inactive' },
    permissions: {
      budgetExempt: diag.budgetExemptApplied === true,
      limitLowerPriority: diag.limitLowerPriorityApplied === true,
      pauseLowerPriority: diag.pauseLowerPriorityApplied === true,
    },
    targetControl: diag.objectiveKind === 'temperature'
      ? { kind: 'temperature', value: targetValue }
      : { kind: 'none' },
  };
  return { ...diag, currentValue, targetValue,
    reachableTargetValue: overrides.reachableTargetValue ?? targetValue,
    completion: evaluation.completion, evaluation };
};

// Schedule-shape view of persisted hours: drops the derived `plannedUnitMilestone`
// (covered by its own test) so these assertions stay focused on which hours carry
// what energy, not the unit-trajectory formula.
const scheduleShape = (
  hours: readonly DeferredObjectivePlanInterval[] | undefined,
): Array<Omit<DeferredObjectivePlanInterval, 'plannedUnitMilestone'>> => (
  (hours ?? []).map(({ plannedUnitMilestone: _drop, ...rest }) => rest)
);

const buildSeed = (overrides: Partial<ActivePlanFlowCardSeed> = {}): ActivePlanFlowCardSeed => ({
  deviceId: 'dev',
  deviceName: 'Water Heater',
  objectiveKind: 'temperature',
  targetValue: 65,
  deadlineAtMs: 6 * HOUR_MS,
  enforcement: 'soft',
  ...overrides,
});

const buildPersistDeps = (initial?: DeferredObjectiveActivePlansV2): {
  deps: ActivePlanPersistDeps;
  saved: () => DeferredObjectiveActivePlansV2 | null;
  saveCount: () => number;
} => {
  let saved: DeferredObjectiveActivePlansV2 | null = null;
  let saveCount = 0;
  return {
    deps: {
      load: () => initial ?? null,
      save: (next) => { saved = next; saveCount += 1; },
    },
    saved: () => saved,
    saveCount: () => saveCount,
  };
};

describe('DeferredObjectiveActivePlanRecorder', () => {
  it('keeps preparation revisions private and starts a fresh plan for a matching user goal', () => {
    const onRevisionWritten = vi.fn();
    const recorder = new DeferredObjectiveActivePlanRecorder({ ...buildPersistDeps().deps, onRevisionWritten });
    const seed = buildSeed();
    const { deviceId, deadlineAtMs, targetValue } = seed;
    const diagnostic = { deviceId, deadlineAtMs, targetValue };
    const preparation = {
      scheduleId: 'morning',
      occurrenceKey: '1970-01-01|06:00',
      atMs: seed.deadlineAtMs,
      mode: 'Home',
    };
    recorder.markPending({ ...seed, preparation }, HOUR_MS);
    recorder.observe([makeDiag({ ...diagnostic, preparation })], HOUR_MS + 30_000);
    expect(planOf(recorder, seed.deviceId)).toMatchObject({ preparation, pending: false });
    expect(onRevisionWritten).not.toHaveBeenCalled();

    recorder.markPending(seed, HOUR_MS + 60_000);
    expect(planOf(recorder, seed.deviceId)).toMatchObject({ pending: true, latest: null });
    expect(planOf(recorder, seed.deviceId)?.preparation).toBeUndefined();
    expect(onRevisionWritten).not.toHaveBeenCalled();

    recorder.observe([makeDiag(diagnostic)], HOUR_MS + 90_000);
    expect(onRevisionWritten).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      eventType: 'revision_written',
      previousWasPending: true,
    }));
  });

  it.each([false, true])('preserves Waiting across a persisted price pause (edit=%s)', (edit) => {
    const persist = buildPersistDeps();
    const onRevisionWritten = vi.fn();
    const recorder = new DeferredObjectiveActivePlanRecorder({ ...persist.deps, onRevisionWritten });
    const task = { deviceId: 'heater', deadlineAtMs: 6 * HOUR_MS,
      kwhPerUnitAcceptedSamples: 8, kwhPerUnitLastAcceptedAtMs: HOUR_MS };
    recorder.observe([makeDiag(task)], HOUR_MS);
    recorder.observe([makeDiag({
      ...task, horizonPlan: undefined, reasonCode: 'objective_waiting_for_plan',
    })], HOUR_MS + 60_000);
    expect(onRevisionWritten).toHaveBeenLastCalledWith(expect.objectContaining({ eventType: 'pending_written' }));
    onRevisionWritten.mockClear();
    recorder.observe([makeDiag({
      ...task, horizonPlan: undefined, reasonCode: 'objective_price_feature_disabled',
      trajectory: { kind: 'unavailable', reasonCode: 'objective_price_feature_disabled' },
    })], HOUR_MS + 2 * 60_000);
    recorder.flushIfDirty();
    expect(onRevisionWritten).not.toHaveBeenCalled();
    const restored = normalizeDeferredObjectiveActivePlans(JSON.parse(JSON.stringify(persist.saved())));
    expect(restored.plansByDeviceId.heater!.pricePausePreviousStatus).toBeNull();
    const resumed = new DeferredObjectiveActivePlanRecorder({
      ...persist.deps, load: () => restored, onRevisionWritten,
    });
    if (edit) {
      resumed.markPending(buildSeed({ ...task, targetValue: 70 }), HOUR_MS + 3 * 60_000);
      expect(onRevisionWritten).not.toHaveBeenCalled();
    }
    resumed.observe([makeDiag({
      ...task, ...(edit ? { targetValue: 70, targetTemperatureC: 70 } : {
        horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5)], { frozenRead: true }),
      }),
    })], HOUR_MS + 4 * 60_000);
    expect(onRevisionWritten).toHaveBeenCalledOnce();
    expect(onRevisionWritten).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'revision_written', previousPlanStatus: null,
      previousWasPending: true, effectivePlanStatus: 'on_track',
    }));
    expect(resumed.getActivePlan('heater')).not.toHaveProperty('pricePausePreviousStatus');
  });

  it('announces allocation waiting once after a price pause, then its recovered status', () => {
    const { deps } = buildPersistDeps();
    const onRevisionWritten = vi.fn();
    const recorder = new DeferredObjectiveActivePlanRecorder({ ...deps, onRevisionWritten });
    const task = { deviceId: 'heater', deadlineAtMs: 6 * HOUR_MS };
    const frozen = makeHorizon([makeBucket(2 * HOUR_MS, 1.5)], { frozenRead: true });
    recorder.observe([makeDiag(task)], HOUR_MS);
    recorder.observe([makeDiag({
      ...task, reasonCode: 'objective_device_schedule', horizonPlan: frozen,
    })], HOUR_MS + 60_000);
    expect(effectivePlanStatusOf(recorder.getActivePlan('heater')!)).toBe('at_risk');
    onRevisionWritten.mockClear();
    recorder.observe([makeDiag({
      ...task, horizonPlan: undefined, reasonCode: 'objective_price_feature_disabled',
      trajectory: { kind: 'unavailable', reasonCode: 'objective_price_feature_disabled' },
    })], HOUR_MS + 2 * 60_000);
    expect(onRevisionWritten).not.toHaveBeenCalled();
    for (const minutes of [3, 4]) recorder.observe([makeDiag({
      ...task, horizonPlan: undefined, reasonCode: 'objective_waiting_for_plan',
    })], HOUR_MS + minutes * 60_000);
    expect(onRevisionWritten).toHaveBeenCalledOnce();
    expect(onRevisionWritten).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'pending_written', previousPlanStatus: 'at_risk',
    }));
    expect(recorder.getActivePlan('heater')).not.toHaveProperty('pricePausePreviousStatus');
    recorder.observe([makeDiag({ ...task, horizonPlan: frozen })], HOUR_MS + 5 * 60_000);
    expect(onRevisionWritten).toHaveBeenCalledTimes(2);
    expect(onRevisionWritten).toHaveBeenLastCalledWith(expect.objectContaining({
      eventType: 'revision_written', previousPlanStatus: null,
      previousWasPending: true, effectivePlanStatus: 'on_track',
    }));
  });

  it.each([false, true])('keeps the last public risk status across a persisted pause (riskRemains=%s)', (riskRemains) => {
    const persist = buildPersistDeps();
    const onRevisionWritten = vi.fn();
    const recorder = new DeferredObjectiveActivePlanRecorder({ ...persist.deps, onRevisionWritten });
    const task = {
      deviceId: 'heater', deadlineAtMs: 6 * HOUR_MS,
      kwhPerUnitAcceptedSamples: 8, kwhPerUnitLastAcceptedAtMs: HOUR_MS,
    };
    const frozen = makeHorizon([makeBucket(2 * HOUR_MS, 1.5)], { frozenRead: true });
    recorder.observe([makeDiag(task)], HOUR_MS);
    recorder.observe([makeDiag({
      ...task, reasonCode: 'objective_device_schedule', horizonPlan: frozen,
    })], HOUR_MS + 5 * 60_000);
    const original = recorder.getActivePlan('heater')!;
    expect(original.latest!.planStatus).toBe('on_track');
    expect(effectivePlanStatusOf(original)).toBe('at_risk');
    onRevisionWritten.mockClear();

    recorder.observe([makeDiag({
      ...task, horizonPlan: undefined, reasonCode: 'objective_price_feature_disabled',
      trajectory: { kind: 'unavailable', reasonCode: 'objective_price_feature_disabled' },
    })], HOUR_MS + 10 * 60_000);
    recorder.observe([makeDiag({
      ...task, currentValue: null, horizonPlan: undefined, reasonCode: 'objective_missing_device',
      trajectory: { kind: 'unavailable', reasonCode: 'objective_missing_device' },
    })], HOUR_MS + 15 * 60_000);
    recorder.flushIfDirty();
    expect(recorder.getActivePlan('heater')!.pricePausePreviousStatus).toBe('at_risk');
    expect(onRevisionWritten).not.toHaveBeenCalled();
    const restored = normalizeDeferredObjectiveActivePlans(JSON.parse(JSON.stringify(persist.saved())));
    expect(restored.plansByDeviceId.heater!.pricePausePreviousStatus).toBe('at_risk');
    const revision = restored.plansByDeviceId.heater!.latest;
    const resumed = new DeferredObjectiveActivePlanRecorder({
      ...persist.deps, load: () => restored, onRevisionWritten,
    });
    resumed.observe([makeDiag({
      ...task, horizonPlan: frozen,
      reasonCode: riskRemains ? 'objective_device_schedule' : 'planned_with_margin',
    })], HOUR_MS + 20 * 60_000);
    const recovered = resumed.getActivePlan('heater')!;
    expect(recovered.latest).toBe(revision);
    expect(recovered).not.toHaveProperty('pricePausePreviousStatus');
    if (riskRemains) expect(onRevisionWritten).not.toHaveBeenCalled();
    else {
      expect(onRevisionWritten).toHaveBeenCalledOnce();
      expect(onRevisionWritten).toHaveBeenCalledWith(expect.objectContaining({
        previousPlanStatus: 'at_risk', effectivePlanStatus: 'on_track', allocationChanged: false,
      }));
    }

    const malformed = JSON.parse(JSON.stringify(restored));
    malformed.plansByDeviceId.heater.pricePausePreviousStatus = 'unrecognised';
    expect(normalizeDeferredObjectiveActivePlans(malformed).plansByDeviceId).toEqual({});
    const legacy = JSON.parse(JSON.stringify(restored));
    delete legacy.plansByDeviceId.heater.pricePausePreviousStatus;
    expect(normalizeDeferredObjectiveActivePlans(legacy).plansByDeviceId.heater).toBeDefined();
  });

  it('drops price-pause history when an edited objective creates a new pending task', () => {
    const persist = buildPersistDeps();
    const onRevisionWritten = vi.fn();
    const recorder = new DeferredObjectiveActivePlanRecorder({ ...persist.deps, onRevisionWritten });
    const task = { deviceId: 'heater', deadlineAtMs: 6 * HOUR_MS };
    recorder.observe([makeDiag(task)], HOUR_MS);
    recorder.observe([makeDiag({
      ...task, horizonPlan: undefined, reasonCode: 'objective_price_feature_disabled',
      trajectory: { kind: 'unavailable', reasonCode: 'objective_price_feature_disabled' },
    })], HOUR_MS + 5 * 60_000);
    expect(recorder.getActivePlan('heater')!.pricePausePreviousStatus).toBe('on_track');
    onRevisionWritten.mockClear();
    recorder.markPending(buildSeed({ ...task, targetValue: 70 }), HOUR_MS + 10 * 60_000);
    expect(recorder.getActivePlan('heater')).not.toHaveProperty('pricePausePreviousStatus');
    expect(onRevisionWritten).toHaveBeenCalledOnce();
    expect(onRevisionWritten).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'pending_written', previousPlanStatus: 'on_track',
    }));
    recorder.observe([makeDiag({
      ...task, targetValue: 70, targetTemperatureC: 70,
    })], HOUR_MS + 15 * 60_000);
    expect(onRevisionWritten.mock.calls.map(([event]) => event.eventType)).toEqual([
      'pending_written', 'revision_written',
    ]);
    expect(onRevisionWritten.mock.calls[1]![0]).toMatchObject({ previousWasPending: true });
  });

  it.each([false, true])('persists a live price-policy pause and reports changed recovery only (deliveryBlocked=%s)', (deliveryBlocked) => {
    const persist = buildPersistDeps();
    const onRevisionWritten = vi.fn();
    const recorder = new DeferredObjectiveActivePlanRecorder({ ...persist.deps, onRevisionWritten });
    const active = makeDiag({
      deviceId: 'heater', deadlineAtMs: 6 * HOUR_MS,
      kwhPerUnitAcceptedSamples: 8, kwhPerUnitLastAcceptedAtMs: HOUR_MS,
    });
    recorder.observe([active], HOUR_MS);
    recorder.flushIfDirty();
    const original = persist.saved()!.plansByDeviceId.heater!;
    const revision = original.latest;
    expect(effectivePlanStatusOf(original)).toBe('on_track');
    onRevisionWritten.mockClear();

    recorder.observe([makeDiag({
      deviceId: 'heater', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_price_feature_disabled',
      trajectory: { kind: 'unavailable', reasonCode: 'objective_price_feature_disabled' },
    })], HOUR_MS + 10 * 60_000);
    recorder.flushIfDirty();
    const paused = persist.saved()!.plansByDeviceId.heater!;
    expect(paused.pending).toBe(false);
    expect(paused.latest).toBe(revision);
    expect(paused.diagnosticReasonCode).toBe('objective_price_feature_disabled');
    expect(effectivePlanStatusOf(paused)).toBeNull();
    expect(onRevisionWritten).not.toHaveBeenCalled();
    const restored = normalizeDeferredObjectiveActivePlans(JSON.parse(JSON.stringify(persist.saved())));
    expect(restored.plansByDeviceId.heater!.diagnosticReasonCode).toBe('objective_price_feature_disabled');
    expect(effectivePlanStatusOf(restored.plansByDeviceId.heater!)).toBeNull();

    recorder.observe([makeDiag({
      deviceId: 'heater', deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: deliveryBlocked ? 'at_risk' : 'on_track' },
      reasonCode: deliveryBlocked ? 'objective_not_accepting_energy' : 'planned_with_margin',
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5), makeBucket(3 * HOUR_MS, 1.5), makeBucket(4 * HOUR_MS, 1.5),
      ], { frozenRead: true }),
    })], HOUR_MS + 20 * 60_000);
    recorder.flushIfDirty();
    const recovered = persist.saved()!.plansByDeviceId.heater!;
    expect(recovered.latest).toBe(revision);
    expect(recovered.diagnosticReasonCode).toBe(deliveryBlocked ? 'objective_not_accepting_energy' : undefined);
    expect(effectivePlanStatusOf(recovered)).toBe(deliveryBlocked ? 'at_risk' : 'on_track');
    if (deliveryBlocked) {
      expect(onRevisionWritten).toHaveBeenCalledOnce();
      expect(onRevisionWritten).toHaveBeenCalledWith(expect.objectContaining({
        previousPlanStatus: 'on_track', effectivePlanStatus: 'at_risk', allocationChanged: false,
        revision,
      }));
    } else {
      // Resuming the same status adds no fictional public paused event.
      expect(onRevisionWritten).not.toHaveBeenCalled();
    }
  });

  it('preserves the reached car-limit overlay when comparing recovery from a price pause', () => {
    const persist = buildPersistDeps();
    const onRevisionWritten = vi.fn();
    const recorder = new DeferredObjectiveActivePlanRecorder({ ...persist.deps, onRevisionWritten });
    const ev = {
      deviceId: 'ev', deadlineAtMs: 6 * HOUR_MS, objectiveKind: 'ev_soc' as const,
      objectiveId: 'ev:ev_soc', targetTemperatureC: null, currentTemperatureC: null,
      targetPercent: 90, currentPercent: 85, targetValue: 90, reachableTargetValue: 85,
    };
    recorder.observe([makeDiag(ev)], HOUR_MS);
    const original = recorder.getActivePlan('ev')!;
    expect(original.latest!.planStatus).toBe('on_track');
    expect(original.carChargeLimit).toEqual({ limitValue: 85, reached: true });
    expect(effectivePlanStatusOf(original)).toBe('satisfied');
    onRevisionWritten.mockClear();

    recorder.observe([makeDiag({
      ...ev, horizonPlan: undefined, reasonCode: 'objective_price_feature_disabled',
      trajectory: { kind: 'unavailable', reasonCode: 'objective_price_feature_disabled' },
    })], HOUR_MS + 10 * 60_000);
    expect(effectivePlanStatusOf(recorder.getActivePlan('ev')!)).toBeNull();
    recorder.observe([makeDiag({
      ...ev, horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5)], { frozenRead: true }),
    })], HOUR_MS + 20 * 60_000);
    const recovered = recorder.getActivePlan('ev')!;
    expect(recovered.latest).toBe(original.latest);
    expect(recovered.diagnosticReasonCode).toBeUndefined();
    expect(effectivePlanStatusOf(recovered)).toBe('satisfied');
    expect(onRevisionWritten).not.toHaveBeenCalled();
  });

  it('reopens public completion immediately while keeping the settled revision immutable', () => {
    const persist = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(persist.deps);
    recorder.observe([makeDiag({
      deviceId: 'heater', deadlineAtMs: 6 * HOUR_MS, currentTemperatureC: 61,
      trajectory: { kind: 'resolved', status: 'satisfied' }, reasonCode: 'objective_stalled_near_target', completion: { kind: 'accepted_near_target' },
    })], HOUR_MS);
    recorder.flushIfDirty();
    const before = persist.saved()!.plansByDeviceId.heater!;
    expect(effectivePlanStatusOf(before)).toBe('satisfied');
    const immutableRevision = before.latest;
    recorder.observe([makeDiag({
      deviceId: 'heater', deadlineAtMs: 6 * HOUR_MS, currentTemperatureC: 55,
      trajectory: { kind: 'resolved', status: 'on_track' },
      horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5)], { frozenRead: true }),
    })], HOUR_MS + 10 * 60_000);
    recorder.flushIfDirty();
    const reopened = persist.saved()!.plansByDeviceId.heater!;
    expect(reopened.latest).toBe(immutableRevision);
    expect(reopened.latest!.planStatus).toBe('satisfied');
    expect(reopened.liveCompletion).toEqual({ kind: 'unmet', status: 'on_track' });
    expect(effectivePlanStatusOf(reopened)).toBe('on_track');
  });

  it('refreshes car-limit reporting without reallocating the requested-target commitment', () => {
    const persist = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(persist.deps);
    const evDiagnostic = (reachableTargetValue: number) => makeDiag({
      deviceId: 'ev', deadlineAtMs: 6 * HOUR_MS, objectiveKind: 'ev_soc',
      objectiveId: 'ev:ev_soc', targetTemperatureC: null, currentTemperatureC: null,
      targetPercent: 80, currentPercent: 60, targetValue: 80, reachableTargetValue,
      horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5, { plannedAdmissionPowerKw: 3 })]),
    });
    recorder.observe([evDiagnostic(70)], HOUR_MS);
    recorder.flushIfDirty();
    const original = persist.saved()!.plansByDeviceId.ev!;
    expect(original.carChargeLimit).toEqual({ limitValue: 70, reached: false });
    recorder.observe([evDiagnostic(75)], HOUR_MS + 10 * 60_000);
    recorder.flushIfDirty();
    const changedLimit = persist.saved()!.plansByDeviceId.ev!;
    expect(changedLimit.carChargeLimit).toEqual({ limitValue: 75, reached: false });
    expect(changedLimit.latest).toBe(original.latest);
    expect(changedLimit.commitment).toBe(original.commitment);
    recorder.observe([evDiagnostic(80)], HOUR_MS + 20 * 60_000);
    recorder.flushIfDirty();
    const clearedLimit = persist.saved()!.plansByDeviceId.ev!;
    expect(clearedLimit.carChargeLimit).toBeUndefined();
    expect(clearedLimit.latest).toBe(original.latest);
    expect(clearedLimit.commitment).toBe(original.commitment);
    expect(clearedLimit.latest!.revision).toBe(1);
  });

  // A target edit across the car's own limit (85 %) moves the car-limit overlay
  // with the written plan's target. The task plans to the limit, so the status
  // stays the plan's own and no status change is published.
  it.each([
    [80, 90, { limitValue: 85, reached: false }],
    [90, 80, undefined],
  ] as const)('carries the car limit with a target edit from %s %% to %s %%', (
    fromTarget, toTarget, expectedLimit,
  ) => {
    const persist = buildPersistDeps();
    const events: DeferredObjectivePlanRevisionEvent[] = [];
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...persist.deps, onRevisionWritten: (event) => { events.push(event); },
    });
    const evDiagnostic = (targetValue: number) => makeDiag({
      deviceId: 'ev', deadlineAtMs: 6 * HOUR_MS, objectiveKind: 'ev_soc',
      objectiveId: 'ev:ev_soc', targetTemperatureC: null, currentTemperatureC: null,
      targetPercent: targetValue, currentPercent: 60, targetValue,
      reachableTargetValue: Math.min(targetValue, 85),
      horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5, { plannedAdmissionPowerKw: 3 })]),
    });
    recorder.observe([evDiagnostic(fromTarget)], HOUR_MS);
    const before = recorder.getActivePlansSnapshot().plansByDeviceId.ev!;
    expect(effectivePlanStatusOf(before)).toBe('on_track');
    events.length = 0;

    recorder.observe([evDiagnostic(toTarget)], HOUR_MS + 10 * 60_000);
    const after = recorder.getActivePlansSnapshot().plansByDeviceId.ev!;
    expect(after.targetValue).toBe(toTarget);
    expect(after.carChargeLimit).toEqual(expectedLimit);
    expect(effectivePlanStatusOf(after)).toBe('on_track');
    expect(events.filter((event) => event.eventType === 'revision_written'
      && event.effectivePlanStatus !== 'on_track')).toEqual([]);
  });

  // Production routes an unplugged session through a horizon-less diagnostic,
  // so the recorder refreshes the committed plan on its no-revision path. A car
  // unplugged before its own (lower) limit stops reporting that limit and keeps
  // the plan's status; a car that reached its limit keeps it, and stays done.
  // Neither changes status, so the "Smart task status changed" Flow hears nothing.
  it.each([
    [70, 'on_track'],
    [85, 'satisfied'],
  ] as const)('keeps the status when a car at %s %% is unplugged below its 85 %% limit', (
    percentAtUnplug, expected,
  ) => {
    const persist = buildPersistDeps();
    const events: DeferredObjectivePlanRevisionEvent[] = [];
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...persist.deps, onRevisionWritten: (event) => { events.push(event); },
    });
    const ev = {
      deviceId: 'ev', deadlineAtMs: 6 * HOUR_MS, objectiveKind: 'ev_soc' as const,
      objectiveId: 'ev:ev_soc', targetTemperatureC: null, currentTemperatureC: null,
      targetPercent: 90, targetValue: 90, reachableTargetValue: 85,
    };
    recorder.observe([makeDiag({
      ...ev, currentPercent: percentAtUnplug, currentValue: percentAtUnplug,
      horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5, { plannedAdmissionPowerKw: 3 })]),
    })], HOUR_MS);
    expect(effectivePlanStatusOf(recorder.getActivePlansSnapshot().plansByDeviceId.ev!)).toBe(expected);
    events.length = 0;

    // The charger reports no level once unplugged.
    recorder.observe([makeDiag({
      ...ev, currentPercent: null, currentValue: null, horizonPlan: undefined, reasonCode: 'objective_invalid_session',
    })], HOUR_MS + 10 * 60_000);
    const unplugged = recorder.getActivePlansSnapshot().plansByDeviceId.ev!;
    expect(unplugged.diagnosticReasonCode).toBe('objective_invalid_session');
    expect(effectivePlanStatusOf(unplugged)).toBe(expected);
    expect(events.filter((event) => event.eventType === 'revision_written')
      .map((event) => event.effectivePlanStatus)).toEqual([]);
  });

  it('persists a contributing budget verdict and restores it on the frozen horizon', () => {
    const persist = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(persist.deps);
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'cannot_meet' },
      reasonCode: 'target_cannot_be_met',
      kwhPerUnitAcceptedSamples: 8,
      kwhPerUnitLastAcceptedAtMs: HOUR_MS,
      horizonPlan: makeHorizon([makeBucket(HOUR_MS, 0.5, { plannedAdmissionPowerKw: 3 })], {
        status: 'cannot_meet', statusDetail: 'target_cannot_be_met',
        energyNeededKWh: 4, unplannedUsefulEnergyKWh: 3.5,
        budgetContributedToShortfall: true,
      }),
    })], HOUR_MS);
    recorder.flushIfDirty();
    const restored = normalizeDeferredObjectiveActivePlans(JSON.parse(JSON.stringify(persist.saved())));
    expect(restored.plansByDeviceId.dev?.kwhPerUnitProvenance).toMatchObject({
      source: 'learned', acceptedSamples: 8, lastAcceptedAtMs: HOUR_MS,
    });
    const latest = restored.plansByDeviceId.dev!.latest!;
    expect(latest.budgetContributedToShortfall).toBe(true);
    const frozen = buildFrozenHorizonPlan(
      HOUR_MS,
      { deviceId: 'dev', objective: TEMPERATURE_OBJECTIVE, chargingContinuity: { kind: 'off' } },
      {
        hours: latest.hours, planStatus: latest.planStatus,
        floorShortfallCause: latest.floorShortfallCause!,
        budgetContributedToShortfall: latest.budgetContributedToShortfall === true,
        drawWindows: latest.reservationSegments!,
      },
      { energyNeededKWh: latest.energyNeededKWh, energyExpectedKWh: latest.energyNeededKWh },
      false,
      [{ id: 'on', usefulPowerKw: 3, admissionPowerKw: 3 }],
    );
    expect(frozen.budgetContributedToShortfall).toBe(true);
    expect(frozen.status).toBe('cannot_meet');
  });

  it('saves a 0 kWh booking and serves it as a claimed hour after a reload', () => {
    const persist = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(persist.deps);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      displayConfidence: 'high',
      kwhPerUnitAcceptedSamples: 8,
      kwhPerUnitLastAcceptedAtMs: HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(HOUR_MS, 0, { current: true, keepCharging: false, booked: true }),
        makeBucket(2 * HOUR_MS, 1.5),
      ]),
    })], HOUR_MS);
    recorder.flushIfDirty();

    const latest = normalizeDeferredObjectiveActivePlans(persist.saved()).plansByDeviceId.dev!.latest!;
    // The booking survives the round trip with nothing promised, and reserves no
    // physical power for lower-priority tasks.
    expect(latest.hours.map((hour) => [hour.startsAtMs, hour.plannedKWh])).toEqual([[HOUR_MS, 0], [2 * HOUR_MS, 1.5]]);
    expect(latest.reservationSegments?.every((segment) => segment.startMs >= 2 * HOUR_MS)).toBe(true);
    const frozen = buildFrozenHorizonPlan(
      HOUR_MS + 1000,
      { deviceId: 'dev', objective: TEMPERATURE_OBJECTIVE, chargingContinuity: { kind: 'off' } },
      {
        hours: latest.hours, planStatus: latest.planStatus, floorShortfallCause: 'none',
        budgetContributedToShortfall: false, drawWindows: latest.reservationSegments!,
      },
      { energyNeededKWh: 1.5, energyExpectedKWh: 1.5 },
      false,
      [{ id: 'on', usefulPowerKw: 3, admissionPowerKw: 3 }],
    );
    expect(frozen.currentHourClaim).toBe('claimed');
  });

  it('preserves a sub-Wh booking and its physical reservation across persistence and frozen serving', () => {
    const nowMs = 3 * HOUR_MS - 1000;
    const bookedKWh = 1.25 / 3600;
    const persist = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(persist.deps);
    const diagnostic = makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      displayConfidence: 'high',
      kwhPerUnitAcceptedSamples: 8,
      kwhPerUnitLastAcceptedAtMs: nowMs,
      horizonPlan: makeHorizon([
        makeBucket(nowMs, bookedKWh, {
          current: true,
          endMs: 3 * HOUR_MS,
          durationHours: 1 / 3600,
          plannedAdmissionPowerKw: 1.25,
        }),
        makeBucket(3 * HOUR_MS, 0.5, { plannedAdmissionPowerKw: 1.25 }),
      ]),
    });
    recorder.observe([diagnostic], nowMs);
    recorder.flushIfDirty();
    const restored = normalizeDeferredObjectiveActivePlans(persist.saved());
    const latest = restored.plansByDeviceId.dev!.latest!;
    expect(latest.hours[0]?.plannedKWh).toBe(bookedKWh);
    expect(latest.reservationSegments?.[0]).toMatchObject({
      startMs: nowMs, endMs: 3 * HOUR_MS,
      plannedKWh: bookedKWh, plannedAdmissionPowerKw: 1.25,
    });
    const frozen = buildFrozenHorizonPlan(
      nowMs + 500,
      { deviceId: 'dev', objective: TEMPERATURE_OBJECTIVE, chargingContinuity: { kind: 'off' } },
      {
        hours: latest.hours,
        planStatus: latest.planStatus,
        floorShortfallCause: 'none',
        budgetContributedToShortfall: false,
        drawWindows: latest.reservationSegments!,
      },
      { energyNeededKWh: 0.5, energyExpectedKWh: 0.5 },
      false,
      [{ id: 'low', usefulPowerKw: 1.25, admissionPowerKw: 1.25 }],
    );
    expect(frozen.currentHourClaim).toBe('claimed');
    expect(frozen.expectedStepId).toBe('low');

    const noPlans = createEmptyActivePlans();
    for (const activePlans of [noPlans, restored, {
      ...restored,
      plansByDeviceId: { dev: {
        ...restored.plansByDeviceId.dev!,
        latest: { ...latest, reservationSegments: undefined },
      } },
    }]) {
      const reservations = buildPriorityReservations(
        {
          ...diagnostic.evaluation,
          planning: { kind: 'allocated', plan: activePlans === noPlans ? diagnostic.horizonPlan! : frozen },
        },
        {
          enabled: true, kind: 'temperature', enforcement: 'soft',
          targetTemperatureC: 65, deadlineAtMs: 6 * HOUR_MS,
        },
        undefined,
        activePlans,
        capacityOnlyPowerLimits(10),
        0,
      );
      expect(reservations[0]).toMatchObject({ plannedKWh: bookedKWh, admissionPowerKw: 1.25 });
    }
  });

  it('persists allocation context and exact reservation segments', () => {
    const persist = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(persist.deps);
    const diagnostic = makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      displayConfidence: 'high',
      kwhPerUnitAcceptedSamples: 4,
      kwhPerUnitLastAcceptedAtMs: 0,
      allocationContextSignature: 'ctx-1',
      horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5, { plannedAdmissionPowerKw: 1.8 })]),
    });
    recorder.observe([diagnostic], 0);
    recorder.flushIfDirty();

    expect(persist.saved()?.plansByDeviceId.dev?.latest).toMatchObject({
      allocationContextSignature: 'ctx-1',
      hours: [{ startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5, plannedAdmissionPowerKw: 1.8 }],
      reservationSegments: [{
        startMs: 2 * HOUR_MS,
        endMs: 3 * HOUR_MS,
        plannedKWh: 1.5,
        plannedAdmissionPowerKw: 1.8,
      }],
    });
  });

  it('round-trips exact fractional-grid reservations and reuses them after restart', () => {
    const persist = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(persist.deps);
    const firstStartMs = 2 * HOUR_MS + 5 * 60 * 1000;
    const splitMs = 2 * HOUR_MS + 30 * 60 * 1000;
    const secondEndMs = 3 * HOUR_MS + 30 * 60 * 1000;
    const diagnostic = makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      displayConfidence: 'high',
      kwhPerUnitAcceptedSamples: 4,
      kwhPerUnitLastAcceptedAtMs: 0,
      horizonPlan: makeHorizon([
        makeBucket(firstStartMs, 0.4, {
          endMs: splitMs,
          durationHours: 25 / 60,
          plannedAdmissionPowerKw: 1,
          sourceBucketId: 'fractional-source',
        }),
        makeBucket(splitMs, 0.5, {
          endMs: secondEndMs,
          plannedAdmissionPowerKw: 2,
          sourceBucketId: 'fractional-source',
        }),
      ]),
    });
    recorder.observe([diagnostic], 0);
    recorder.flushIfDirty();

    const normalized = normalizeDeferredObjectiveActivePlans(persist.saved());
    const latest = normalized.plansByDeviceId.dev?.latest;
    expect(latest?.hours).toHaveLength(2);
    expect(latest?.reservationSegments).toEqual([
      {
        startMs: firstStartMs,
        endMs: splitMs,
        plannedKWh: 0.4,
        plannedAdmissionPowerKw: 1,
        sourceBucketId: 'fractional-source',
      },
      {
        startMs: splitMs,
        endMs: secondEndMs,
        plannedKWh: 0.5,
        plannedAdmissionPowerKw: 2,
        sourceBucketId: 'fractional-source',
      },
    ]);

    const objective = {
      enabled: true,
      kind: 'temperature' as const,
      enforcement: 'soft' as const,
      targetTemperatureC: 65,
      deadlineAtMs: 6 * HOUR_MS,
    };
    const freshReservations = buildPriorityReservations(
      diagnostic.evaluation,
      objective,
      undefined,
      createEmptyActivePlans(),
      capacityOnlyPowerLimits(10),
      0,
    );
    expect(freshReservations.map((reservation) => reservation.admissionPowerKw)).toEqual([1, 2]);
    const reservations = buildPriorityReservations(
      inactiveTaskEvaluation('dev', 6 * HOUR_MS, 65),
      objective,
      undefined,
      normalized,
      capacityOnlyPowerLimits(10),
      0,
    );
    expect(reservations.flatMap((reservation) => reservation.energySegments)).toEqual([
      { startMs: firstStartMs, endMs: splitMs, plannedKWh: 0.4 },
      { startMs: splitMs, endMs: secondEndMs, plannedKWh: 0.5 },
    ]);
    expect(reservations.map((reservation) => reservation.admissionPowerKw)).toEqual([1, 2]);
  });

  it('uses operational completion and permissions independently of reporting metadata', () => {
    const objective = {
      enabled: true,
      kind: 'temperature' as const,
      enforcement: 'soft' as const,
      targetTemperatureC: 65,
      deadlineAtMs: 6 * HOUR_MS,
    };
    const evaluation = {
      ...inactiveTaskEvaluation('dev', objective.deadlineAtMs, 65),
      completion: { kind: 'unmet' as const },
      planning: { kind: 'allocated' as const, plan: makeHorizon([makeBucket(2 * HOUR_MS, 1)]) },
      permissions: { budgetExempt: true, limitLowerPriority: false, pauseLowerPriority: false },
    };
    const reserveFor = (reservedEvaluation: typeof evaluation | TaskEvaluation) => buildPriorityReservations(
      reservedEvaluation, objective, undefined, createEmptyActivePlans(), capacityOnlyPowerLimits(10), 0,
    );
    expect(reserveFor(evaluation)).toMatchObject([{ plannedKWh: 1, exemptFromBudget: true }]);
    for (const kind of ['target_reached', 'accepted_near_target'] as const) {
      expect(reserveFor({ ...evaluation, completion: { kind } })).toEqual([]);
    }
    expect(reserveFor({ ...evaluation, planning: { kind: 'inactive' } })).toEqual([]);
  });

  it('persists a higher live admission step within the same committed hour', () => {
    const persist = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(persist.deps);
    const hourStartMs = 2 * HOUR_MS;
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      displayConfidence: 'high',
      kwhPerUnitAcceptedSamples: 4,
      kwhPerUnitLastAcceptedAtMs: 0,
      horizonPlan: makeHorizon([
        makeBucket(hourStartMs, 1, { plannedAdmissionPowerKw: 1 }),
      ]),
    })], 0);

    const lateStartMs = hourStartMs + SETTLE_OFFSET_MS;
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      displayConfidence: 'high',
      kwhPerUnitAcceptedSamples: 4,
      kwhPerUnitLastAcceptedAtMs: 0,
      horizonPlan: makeHorizon([
        makeBucket(lateStartMs, 2 / 60, {
          endMs: hourStartMs + HOUR_MS,
          durationHours: 2 / 60,
          plannedAdmissionPowerKw: 2,
          sourceBucketId: `s-${hourStartMs}`,
        }),
      ]),
    })], lateStartMs);
    recorder.flushIfDirty();

    const saved = persist.saved();
    expect(saved?.plansByDeviceId.dev?.latest).toMatchObject({
      revision: 2,
      hours: [{ startsAtMs: hourStartMs, endsAtMs: (hourStartMs) + 3_600_000, plannedKWh: 1, plannedAdmissionPowerKw: 2 }],
      reservationSegments: [{
        startMs: hourStartMs,
        endMs: hourStartMs + HOUR_MS,
        plannedKWh: 1,
        plannedAdmissionPowerKw: 2,
        sourceBucketId: `s-${hourStartMs}`,
      }],
    });

    const objective = {
      enabled: true,
      kind: 'temperature' as const,
      enforcement: 'soft' as const,
      targetTemperatureC: 65,
      deadlineAtMs: 6 * HOUR_MS,
    };
    const normalized = normalizeDeferredObjectiveActivePlans(saved);
    expect(normalized.plansByDeviceId.dev).toBeDefined();
    const restartReservations = buildPriorityReservations(
      inactiveTaskEvaluation('dev', 6 * HOUR_MS, 65),
      objective,
      undefined,
      normalized,
      capacityOnlyPowerLimits(10),
      0,
    );
    expect(restartReservations).toMatchObject([{ admissionPowerKw: 2 }]);
  });

  it('reserves a legacy hour with no rung at the planning ceiling, or at its own rate with no ceiling', () => {
    const persist = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(persist.deps);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      displayConfidence: 'high',
      kwhPerUnitAcceptedSamples: 4,
      kwhPerUnitLastAcceptedAtMs: 0,
      horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5, { plannedAdmissionPowerKw: 1.8 })]),
    })], 0);
    recorder.flushIfDirty();
    const normalized = normalizeDeferredObjectiveActivePlans(persist.saved());
    const plan = normalized.plansByDeviceId.dev!;
    // A revision written before admission power and exact segments were persisted,
    // for a device no longer in the roster: there is no rung to read.
    const legacy = {
      ...normalized,
      plansByDeviceId: { dev: { ...plan, latest: {
        ...plan.latest!,
        reservationSegments: undefined,
        hours: plan.latest!.hours.map(({ plannedAdmissionPowerKw: _power, ...hour }) => hour),
      } } },
    };
    const reserve = (limits: PowerLimitSettings) => buildPriorityReservations(
      inactiveTaskEvaluation('dev', 6 * HOUR_MS, 65),
      {
        enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 65, deadlineAtMs: 6 * HOUR_MS,
      },
      undefined,
      legacy,
      limits,
      0,
    );

    // Any enabled limit (capacity-only included): the whole planning ceiling, as before.
    expect(reserve(capacityOnlyPowerLimits(10, 0.2))).toMatchObject([{ plannedKWh: 1.5, admissionPowerKw: 9.8 }]);
    // No power limit: no ceiling to take, so the booking's own rate, 1.5 kWh over its hour.
    expect(reserve(powerLimits({ enabled: false, limitKw: 10, marginKw: 0.2 }, null)))
      .toMatchObject([{ plannedKWh: 1.5, admissionPowerKw: 1.5 }]);
  });

  it('gives a legacy full-hour floor a full-hour reservation shape on a late settle', () => {
    const hourStartMs = 2 * HOUR_MS;
    const lateStartMs = hourStartMs + SETTLE_OFFSET_MS;
    const diagnostic = makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(lateStartMs, 2 / 60, {
          endMs: hourStartMs + HOUR_MS,
          durationHours: 2 / 60,
          plannedAdmissionPowerKw: 1,
          sourceBucketId: `s-${hourStartMs}`,
        }),
      ]),
    });

    expect(buildReservationSegmentsFromHorizonPlan(
      diagnostic,
      [{
        startsAtMs: hourStartMs, endsAtMs: (hourStartMs) + 3_600_000,
        plannedKWh: 1,
        plannedAdmissionPowerKw: 1,
      }],
    )).toEqual([{
      startMs: hourStartMs,
      endMs: hourStartMs + HOUR_MS,
      plannedKWh: 1,
      plannedAdmissionPowerKw: 1,
    }]);
  });

  it('immediately replaces a lower commitment when its allocation context changes', () => {
    const persist = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(persist.deps);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      allocationContextSignature: 'ctx-before',
      horizonPlan: makeHorizon(
        [makeBucket(2 * HOUR_MS, 1.5, { plannedAdmissionPowerKw: 1.5 })],
        { pricesAvailableUpToMs: 6 * HOUR_MS },
      ),
    })], 0);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      allocationContextSignature: 'ctx-after',
      replaceCommitment: true,
      horizonPlan: makeHorizon(
        [makeBucket(3 * HOUR_MS, 1.5, { plannedAdmissionPowerKw: 1.5 })],
        { pricesAvailableUpToMs: 6 * HOUR_MS },
      ),
    })], 1_000);
    recorder.flushIfDirty();

    expect(persist.saved()?.plansByDeviceId.dev?.latest).toMatchObject({
      revision: 2,
      reason: 'schedule_revised',
      allocationContextSignature: 'ctx-after',
      hours: [{ startsAtMs: 3 * HOUR_MS, endsAtMs: (3 * HOUR_MS) + 3_600_000, plannedKWh: 1.5, plannedAdmissionPowerKw: 1.5 }],
    });
    expect(persist.saved()?.plansByDeviceId.dev?.commitment?.hours).toEqual(
      persist.saved()?.plansByDeviceId.dev?.latest?.hours,
    );
  });

  it('persists energyExpectedKWh only when it differs from the buffered energyNeededKWh', () => {
    // horizonPlan.energyNeededKWh = 4.5 (sum of buckets). A lower expected
    // figure means a buffer is booked → persist it for the UI range.
    const buffered = buildPersistDeps();
    const recorderBuffered = new DeferredObjectiveActivePlanRecorder(buffered.deps);
    recorderBuffered.observe(
      [makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, energyExpectedKWh: 4 })],
      HOUR_MS,
    );
    recorderBuffered.flushIfDirty();
    expect(buffered.saved()!.plansByDeviceId.dev.latest?.energyExpectedKWh).toBeCloseTo(4);

    // Equal expected (no buffer) → omitted so steady plans stay byte-stable.
    const steady = buildPersistDeps();
    const recorderSteady = new DeferredObjectiveActivePlanRecorder(steady.deps);
    recorderSteady.observe(
      [makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, energyExpectedKWh: 4.5 })],
      HOUR_MS,
    );
    recorderSteady.flushIfDirty();
    expect(steady.saved()!.plansByDeviceId.dev.latest?.energyExpectedKWh).toBeUndefined();

    // Absent on the diagnostic (legacy / unresolved) → omitted.
    const legacy = buildPersistDeps();
    const recorderLegacy = new DeferredObjectiveActivePlanRecorder(legacy.deps);
    recorderLegacy.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorderLegacy.flushIfDirty();
    expect(legacy.saved()!.plansByDeviceId.dev.latest?.energyExpectedKWh).toBeUndefined();
  });

  it('writes the first revision on first plannable diagnostic with reason flow_card', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(false);
    expect(plan.original?.revision).toBe(1);
    expect(plan.original?.reason).toBe('flow_card');
    expect(scheduleShape(plan.latest?.hours)).toEqual([
      { startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
      { startsAtMs: 3 * HOUR_MS, endsAtMs: (3 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
      { startsAtMs: 4 * HOUR_MS, endsAtMs: (4 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
    ]);
    expect(plan.commitment).toEqual({
      committedAtMs: HOUR_MS,
      hours: plan.latest?.hours,
    });
  });

  it('persists the per-hour unit milestone (cumulative target by end of hour: anchor + ΣkWh ÷ rate)', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.flushIfDirty();

    // Anchor = measured 50 °C; rate = 1.5 kWh/°C; 1.5 kWh booked per hour ⇒ +1 °C
    // of cumulative target per hour. So the gate can read end-of-hour targets
    // straight off the commitment without dividing committed energy by a live rate.
    expect(saved()!.plansByDeviceId.dev.latest?.hours.map((hour) => hour.plannedUnitMilestone))
      .toEqual([51, 52, 53]);
  });

  it('replaces a legacy heating commitment with descending cooling milestones', () => {
    const heating = buildPersistDeps();
    const heatingRecorder = new DeferredObjectiveActivePlanRecorder(heating.deps);
    heatingRecorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, targetTemperatureC: 45,
    })], HOUR_MS);
    heatingRecorder.flushIfDirty();

    const cooling = buildPersistDeps(heating.saved() ?? undefined);
    const coolingRecorder = new DeferredObjectiveActivePlanRecorder(cooling.deps);
    coolingRecorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      targetTemperatureC: 45,
      progressDirection: 'decreasing',
    })], HOUR_MS + 1);
    coolingRecorder.flushIfDirty();

    const plan = cooling.saved()!.plansByDeviceId.dev;
    expect(plan.latest?.reason).toBe('direction_changed');
    expect(plan.latest?.hours.map((hour) => hour.plannedUnitMilestone)).toEqual([49, 48, 47]);
    expect(JSON.parse(plan.objectiveSignature)[5]).toBe('decreasing');
  });

  it('stamps the milestone at the BUFFERED rate so the cumulative lands on target, not over it', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // Anchor 50 °C, target 51.5 °C ⇒ 1.5 °C remaining. The plan books the buffered
    // total (6 kWh) ⇒ buffered rate = 6 / 1.5 = 4.0 kWh/°C. Each 2 kWh hour adds
    // 2 / 4 = 0.5 °C, so the staircase lands exactly on the 51.5 °C target.
    // Converting at the MEAN rate (kWhPerUnitBanded = 1.5) would add 2 / 1.5 ≈ 1.33 °C
    // per hour → 51.33, 52.67, 54.0, overshooting the target by 2.5 °C and making
    // the ahead-of-milestone gate under-fire.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      currentTemperatureC: 50,
      targetTemperatureC: 51.5,
      energyNeededKWh: 6,
      kWhPerUnitBanded: 1.5,
      kWhPerUnitBuffered: 4,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 2),
        makeBucket(3 * HOUR_MS, 2),
        makeBucket(4 * HOUR_MS, 2),
      ]),
    })], HOUR_MS);
    recorder.flushIfDirty();

    const milestones = saved()!.plansByDeviceId.dev.latest?.hours.map((hour) => hour.plannedUnitMilestone);
    expect(milestones).toEqual([50.5, 51, 51.5]);
    expect(milestones?.at(-1)).toBe(51.5); // final milestone == target, no buffer overshoot
  });

  it('freezes cheaperHourAhead per hour: true when a meaningfully-cheaper booked hour follows', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // Hours 2h/3h at 100, hour 4h at 80 (≤ 100·0.95 ⇒ meaningfully cheaper).
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5, { price: 100 }),
        makeBucket(3 * HOUR_MS, 1.5, { price: 100 }),
        makeBucket(4 * HOUR_MS, 1.5, { price: 80 }),
      ]),
    })], HOUR_MS);
    recorder.flushIfDirty();

    // 2h: later 4h is cheaper ⇒ true. 3h: later 4h cheaper ⇒ true. 4h: nothing
    // later ⇒ false. Read straight off the current hour by the per-cycle release.
    expect(saved()!.plansByDeviceId.dev.latest?.hours.map((hour) => hour.cheaperHourAhead))
      .toEqual([true, true, false]);
  });

  it('does not flag cheaperHourAhead when no later hour clears the relative band', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // 4h at 97 is < 100 but within 5% ⇒ NOT meaningfully cheaper.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5, { price: 100 }),
        makeBucket(3 * HOUR_MS, 1.5, { price: 100 }),
        makeBucket(4 * HOUR_MS, 1.5, { price: 97 }),
      ]),
    })], HOUR_MS);
    recorder.flushIfDirty();

    expect(saved()!.plansByDeviceId.dev.latest?.hours.map((hour) => hour.cheaperHourAhead))
      .toEqual([false, false, false]);
  });

  it('freezes committed hours\' cheaperHourAhead across a real revision; only new hours compute fresh', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // First commit at 1h: 2h/3h dear, 4h cheap ⇒ [true, true, false].
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5, { price: 100 }),
        makeBucket(3 * HOUR_MS, 1.5, { price: 100 }),
        makeBucket(4 * HOUR_MS, 1.5, { price: 80 }),
      ]),
    })], HOUR_MS);
    // Next settle (:58 of hour 2): a genuinely-new 5h hour is added (schedule
    // change ⇒ a REAL revision is written), and prices are now flat. The already-
    // committed hours must keep their frozen flag; only the new hour computes fresh.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS, // unchanged ⇒ same objective signature ⇒ merge path, not a reset
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5, { price: 90 }),
        makeBucket(3 * HOUR_MS, 1.5, { price: 90 }),
        makeBucket(4 * HOUR_MS, 1.5, { price: 90 }),
        makeBucket(5 * HOUR_MS, 1.5, { price: 90 }),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    recorder.flushIfDirty();

    const latest = saved()!.plansByDeviceId.dev.latest;
    // A real revision was written (not a no-op), so the freeze is exercised on the merge path.
    expect(latest?.revision).toBe(2);
    // 2h/3h/4h keep their frozen [true,true,false] (NOT recomputed against the new
    // flat prices); the new 5h hour has no later hour ⇒ false.
    expect(latest?.hours.map((hour) => hour.cheaperHourAhead)).toEqual([true, true, false, false]);
  });

  it('marks pending when the flow card fires before any horizon plan exists', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.markPending(buildSeed(), 0);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(true);
    expect(plan.original).toBeNull();
    expect(plan.latest).toBeNull();
    // The seed has no diagnostic to name a cause from, but it must still state
    // the reason: leaving it absent let each consumer default locally, and both
    // defaulted to the price wait (prod 2026-07-26).
    expect(plan.pendingReason).toBe('not_yet_planned');
  });

  it('keeps a cooling plan when the same directionless flow-card seed is submitted again', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);
    const deadlineAtMs = 6 * HOUR_MS;

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs,
      progressDirection: 'decreasing',
      targetTemperatureC: 22,
      currentTemperatureC: 26,
      currentValue: 26,
      targetValue: 22,
    })], HOUR_MS);
    const coolingPlan = planOf(recorder, 'dev');

    recorder.markPending(buildSeed({ deadlineAtMs, targetValue: 22 }), 2 * HOUR_MS);

    expect(planOf(recorder, 'dev')).toEqual(coolingPlan);
  });

  it('emits a pending status event when replacing a settled active plan', () => {
    const events: Array<{
      eventType: string;
      previousPlanStatus: string | null;
      revision: unknown;
      reason: string;
    }> = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => {
        events.push({
          eventType: event.eventType,
          previousPlanStatus: event.previousPlanStatus,
          revision: event.revision,
          reason: event.reason,
        });
      },
    });

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.markPending(buildSeed({ deadlineAtMs: 7 * HOUR_MS }), 2 * HOUR_MS);

    expect(events).toEqual([{
      eventType: 'pending_written',
      previousPlanStatus: 'on_track',
      revision: null,
      reason: 'pending',
    }]);
    expect(planOf(recorder, 'dev')?.pending).toBe(true);
  });

  it('does not emit another pending status event when replacing a task waiting for a plan', () => {
    const { deps } = buildPersistDeps();
    const onRevisionWritten = vi.fn();
    const recorder = new DeferredObjectiveActivePlanRecorder({ ...deps, onRevisionWritten });
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_waiting_for_plan',
    })], HOUR_MS + 30_000);
    expect(planOf(recorder, 'dev')?.latest?.planStatus).toBe('on_track');
    expect(effectivePlanStatusOf(planOf(recorder, 'dev')!)).toBeNull();
    onRevisionWritten.mockClear();

    recorder.markPending(buildSeed({ deadlineAtMs: 7 * HOUR_MS }), 2 * HOUR_MS);

    expect(onRevisionWritten).not.toHaveBeenCalled();
    expect(planOf(recorder, 'dev')?.pending).toBe(true);
  });

  it('does not emit a pending status event when the replaced plan was past deadline', () => {
    const events: string[] = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => { events.push(event.eventType); },
    });

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.markPending(buildSeed({ deadlineAtMs: 8 * HOUR_MS }), 7 * HOUR_MS);

    expect(events).toEqual([]);
    expect(planOf(recorder, 'dev')?.pending).toBe(true);
  });

  it('captures awaiting_horizon_plan on a pending record auto-created from a diagnostic with no horizon plan', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // Diagnostic without `horizonPlan` (e.g. price horizon doesn't cover the deadline).
    const diag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_missing_price_horizon',
    });

    recorder.observe([diag], HOUR_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(true);
    expect(plan.pendingReason).toBe('awaiting_horizon_plan');
  });

  it('captures the separate-meter reason on a pending record instead of claiming it is waiting for prices', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    const diag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_device_in_sub_home',
    });

    recorder.observe([diag], HOUR_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(true);
    expect(plan.pendingReason).toBe('device_in_sub_home');
    expect(plan.diagnosticReasonCode).toBe('objective_device_in_sub_home');
  });

  it('captures device_data_missing on a pending record for progress/profile-side diagnostic failures', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    const diag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_missing_temperature',
    });

    recorder.observe([diag], HOUR_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(true);
    expect(plan.pendingReason).toBe('device_data_missing');
  });

  it('routes objective_missing_charge_rate to missing_capacity for a thermal objective', () => {
    // Production case (2026-05-17, Termostat kontor): PELS reads the current
    // temperature and has a learned kWh/°C but no calibrated planningPowerKw,
    // so `resolveObjectiveSteps` returns [] and the diagnostic emits
    // `objective_missing_charge_rate`. The pending hero must show the
    // "Learning energy use" copy, not "PELS can't read the current
    // temperature".
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    const diag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_missing_charge_rate',
    });

    recorder.observe([diag], HOUR_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(true);
    expect(plan.pendingReason).toBe('missing_capacity');
  });

  it('routes objective_missing_charge_rate to device_data_missing for an EV objective', () => {
    // EV `objective_missing_charge_rate` is a genuine missing reading from the
    // charger — keep the existing "Waiting for a reading" copy.
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    const diag = makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      objectiveKind: 'ev_soc',
      targetTemperatureC: null,
      targetPercent: 80,
      currentTemperatureC: null,
      currentPercent: 40,
      kWhPerUnitBanded: 0.5,
      horizonPlan: undefined, reasonCode: 'objective_missing_charge_rate',
    });

    recorder.observe([diag], HOUR_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(true);
    expect(plan.pendingReason).toBe('device_data_missing');
  });

  it('captures invalid_session on a pending record when the EV is unplugged', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    const diag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_invalid_session',
    });

    recorder.observe([diag], HOUR_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(true);
    expect(plan.pendingReason).toBe('invalid_session');
  });

  it('refreshes pendingReason when the diagnostic flips from missing-temperature to missing-prices', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // First cycle: device hasn't reported a temperature yet.
    const tempMissing = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_missing_temperature',
    });
    recorder.observe([tempMissing], HOUR_MS);

    // Next cycle: temperature arrived but price horizon does not yet cover the deadline.
    const horizonMissing = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_missing_price_horizon',
    });
    recorder.observe([horizonMissing], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    recorder.flushIfDirty();
    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(true);
    expect(plan.pendingReason).toBe('awaiting_horizon_plan');
  });

  it('captures price_feature_disabled on a pending record when the diagnostic indicates the feature is off', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    const diag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_price_feature_disabled',
    });

    recorder.observe([diag], HOUR_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(true);
    expect(plan.pendingReason).toBe('price_feature_disabled');
  });

  it('refreshes pendingReason on an existing pending record when the cause transitions', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // Seed via flow card — no pendingReason yet (no diagnostic context).
    recorder.markPending(buildSeed(), 0);

    const diag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_price_feature_disabled',
    });

    recorder.observe([diag], HOUR_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(true);
    expect(plan.pendingReason).toBe('price_feature_disabled');
  });

  it('sets diagnosticReasonCode to objective_invalid_session when the EV session is invalid', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    const diag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_invalid_session',
    });

    recorder.observe([diag], HOUR_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(true);
    expect(plan.pendingReason).toBe('invalid_session');
    expect(plan.diagnosticReasonCode).toBe('objective_invalid_session');
  });

  it('clears diagnosticReasonCode when the session becomes valid again', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // First cycle: EV is unplugged → invalid session.
    const invalidDiag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_invalid_session',
    });
    recorder.observe([invalidDiag], HOUR_MS);
    recorder.flushIfDirty();

    expect(saved()!.plansByDeviceId.dev.diagnosticReasonCode).toBe('objective_invalid_session');

    // Second cycle: price horizon not yet available (generic pending, no specific code).
    const horizonMissingDiag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_missing_price_horizon',
    });
    recorder.observe([horizonMissingDiag], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(true);
    expect(plan.diagnosticReasonCode).toBeUndefined();
  });

  it('does not set diagnosticReasonCode for other device-data reason codes', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    const diag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_missing_temperature',
    });

    recorder.observe([diag], HOUR_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(true);
    expect(plan.pendingReason).toBe('device_data_missing');
    expect(plan.diagnosticReasonCode).toBeUndefined();
  });

  it('clears diagnosticReasonCode when a revision is written', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // First cycle: invalid session.
    const invalidDiag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_invalid_session',
    });
    recorder.observe([invalidDiag], HOUR_MS);
    recorder.flushIfDirty();
    expect(saved()!.plansByDeviceId.dev.diagnosticReasonCode).toBe('objective_invalid_session');

    // Next cycle: plan resolves with actual hours.
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(false);
    expect(plan.diagnosticReasonCode).toBeUndefined();
  });

  // Regression: C3 staleness bug. A COMMITTED plan (has `latest`, not pending)
  // that picks up an `objective_invalid_session` code must CLEAR it the moment the
  // charger recovers — even on a cycle where no replan settles (the
  // `isReplanDueThisCycle` gate early-returns most cycles). Before the fix, only
  // the no-`horizonPlan` pending path cleared the code, so a recovered charger
  // kept advertising "Paused — unplugged" until the next :58 replan.
  it('clears a stale objective_invalid_session on a committed plan when the charger recovers (no replan due)', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // t0 (hour 2, before :58): healthy diagnostic → first committed revision.
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], 2 * HOUR_MS);
    recorder.flushIfDirty();
    expect(saved()!.plansByDeviceId.dev.pending).toBe(false);
    expect(saved()!.plansByDeviceId.dev.diagnosticReasonCode).toBeUndefined();

    // t1 (still hour 2, before :58 → no replan due): the car is unplugged.
    // Production routes a blocking `reasonCode` through `withUnavailableTrajectory`
    // (diagnosticsBridge.ts), which OMITS `horizonPlan`, so a real blocked
    // diag is horizon-less and is recorded via `ensurePendingRecord` (the
    // `candidateHours === null` set path) — omit its allocation to match.
    const unplugged = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_invalid_session',
    });
    recorder.observe([unplugged], 2 * HOUR_MS + 10 * 60 * 1000);
    recorder.flushIfDirty();
    const paused = saved()!.plansByDeviceId.dev;
    expect(paused.pending).toBe(false);
    expect(paused.latest).not.toBeNull();
    expect(paused.diagnosticReasonCode).toBe('objective_invalid_session');

    // t2 (still hour 2, before :58 → still no replan due): charger recovers.
    recorder.observe(
      [makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })],
      2 * HOUR_MS + 20 * 60 * 1000,
    );
    recorder.flushIfDirty();
    const recovered = saved()!.plansByDeviceId.dev;
    expect(recovered.pending).toBe(false);
    expect(recovered.latest).not.toBeNull();
    expect(recovered.diagnosticReasonCode).toBeUndefined();
  });

  // Regression: C3, identical staleness for the re-plug path
  // (objective_invalid_session → healthy) on a committed plan with no replan due.
  it('clears a stale objective_invalid_session on a committed plan when the EV is re-plugged (no replan due)', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], 2 * HOUR_MS);
    recorder.flushIfDirty();
    expect(saved()!.plansByDeviceId.dev.diagnosticReasonCode).toBeUndefined();

    // A real invalid-session diag is horizon-less (routed through `withUnavailableTrajectory`
    // in diagnosticsBridge.ts, which omits `horizonPlan`), so it's recorded via
    // `ensurePendingRecord`, not the committed path — omit its allocation to match.
    const unplugged = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_invalid_session',
    });
    recorder.observe([unplugged], 2 * HOUR_MS + 10 * 60 * 1000);
    recorder.flushIfDirty();
    expect(saved()!.plansByDeviceId.dev.diagnosticReasonCode).toBe('objective_invalid_session');

    recorder.observe(
      [makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })],
      2 * HOUR_MS + 20 * 60 * 1000,
    );
    recorder.flushIfDirty();
    const recovered = saved()!.plansByDeviceId.dev;
    expect(recovered.pending).toBe(false);
    expect(recovered.diagnosticReasonCode).toBeUndefined();
  });

  it('overrides a committed cached revision while its device is on a separate meter, then clears on recovery', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], 2 * HOUR_MS);
    recorder.flushIfDirty();
    const committedRevision = saved()!.plansByDeviceId.dev.latest;
    expect(committedRevision).not.toBeNull();

    const relocated = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: undefined, reasonCode: 'objective_device_in_sub_home',
    });
    recorder.observe([relocated], 2 * HOUR_MS + 10 * 60 * 1000);
    recorder.flushIfDirty();

    const unavailable = saved()!.plansByDeviceId.dev;
    expect(unavailable.pending).toBe(false);
    expect(unavailable.latest).toEqual(committedRevision);
    expect(unavailable.pendingReason).toBeUndefined();
    expect(unavailable.diagnosticReasonCode).toBe('objective_device_in_sub_home');

    recorder.observe(
      [makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })],
      2 * HOUR_MS + 20 * 60 * 1000,
    );
    recorder.flushIfDirty();
    expect(saved()!.plansByDeviceId.dev.diagnosticReasonCode).toBeUndefined();
  });

  it('transitions pending -> first revision with prices_arrived when prices show up', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.markPending(buildSeed(), 0);
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.pending).toBe(false);
    expect(plan.original?.reason).toBe('prices_arrived');
    expect(plan.latest?.reason).toBe('prices_arrived');
  });

  it('keeps the original charging continuity cost through a committed revision and restart', () => {
    const persist = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(persist.deps);
    const task = {
      deviceId: 'ev', deadlineAtMs: 6 * HOUR_MS, objectiveKind: 'ev_soc' as const,
      objectiveId: 'ev:ev_soc', targetTemperatureC: null, currentTemperatureC: null,
      targetPercent: 80, currentPercent: 60, targetValue: 80,
      kwhPerUnitAcceptedSamples: 8, kwhPerUnitLastAcceptedAtMs: HOUR_MS,
    };
    const chargingContinuity = { breaksAvoided: 1, extraCost: 0.4, priceUnit: 'kr' };
    const hours = [makeBucket(2 * HOUR_MS, 1.5, { keepCharging: true })];
    recorder.observe([makeDiag({ ...task, horizonPlan: makeHorizon(hours, { chargingContinuity }) })], HOUR_MS);
    expect(planOf(recorder, 'ev')?.latest?.chargingContinuity).toEqual(chargingContinuity);

    recorder.observe([makeDiag({
      ...task, horizonPlan: makeHorizon([...hours, makeBucket(3 * HOUR_MS, 1.5)]),
    })], HOUR_MS + SETTLE_OFFSET_MS);
    recorder.flushIfDirty();

    const restored = normalizeDeferredObjectiveActivePlans(JSON.parse(JSON.stringify(persist.saved())));
    expect(restored.plansByDeviceId.ev?.original?.chargingContinuity).toEqual(chargingContinuity);
    expect(restored.plansByDeviceId.ev?.latest).toMatchObject({ revision: 2, chargingContinuity });

    const restarted = new DeferredObjectiveActivePlanRecorder(buildPersistDeps(restored).deps);
    restarted.observe([makeDiag({ ...task, targetPercent: 85, targetValue: 85 })], 2 * HOUR_MS);
    expect(planOf(restarted, 'ev')?.latest?.reason).toBe('objective_changed');
    expect(planOf(restarted, 'ev')?.latest?.chargingContinuity).toBeUndefined();
  });

  it('logs each replan into a most-recent-first history capped at 20 entries', () => {
    // Persistence contract for batch 4's smart-task revision history panel:
    // every revision write prepends the prior `latest` onto the `history`
    // array (so head === "previous-to-latest"). 20 covers any realistic
    // task lifecycle (single-digit replans typical); we slice past the cap
    // to keep the persisted blob bounded. Legacy persisted plans without
    // a `history` field load as undefined and start populating on next
    // replan — tested separately in `accepts legacy persisted plans
    // without a history field` below.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // First revision — no history yet.
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 30 * HOUR_MS })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.history).toBeUndefined();

    // Drive 25 schedule-growth replans by extending the horizon each cycle.
    // The seeded plan committed 3 buckets on the initial observe above, so
    // the live schedule must exceed 3 to trigger `mergeHoursPreservingCommitment`'s
    // grow branch and emit `schedule_revised`. Start the loop with `cycle + 3`
    // buckets (cycle 1 = 4 buckets, > 3 committed) so every iteration actually
    // grows the schedule and writes a revision. Objective signature stays
    // stable — we want to exercise the history-cap mechanism in isolation,
    // not the `objective_changed` reset path (which clears history by design).
    for (let cycle = 1; cycle <= 25; cycle += 1) {
      const buckets = [];
      for (let i = 0; i <= cycle + 2; i += 1) {
        buckets.push(makeBucket((2 + i) * HOUR_MS, 1.5));
      }
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 30 * HOUR_MS,
        horizonPlan: makeHorizon(buckets),
      })], (1 + cycle) * HOUR_MS + SETTLE_OFFSET_MS);
    }

    const plan = planOf(recorder, 'dev');
    // History is capped at 20 entries, most-recent first.
    expect(plan?.history).toHaveLength(20);
    // Head of history is the revision immediately before `latest`.
    expect(plan?.history?.[0]?.revision).toBe((plan?.latest?.revision ?? 0) - 1);
    // Tail of history is the oldest preserved revision (FIFO prune of older).
    expect(plan?.history?.at(-1)?.revision)
      .toBe((plan?.latest?.revision ?? 0) - 20);
    // Order is strictly descending by revision number.
    const revisions = plan?.history?.map((h) => h.revision) ?? [];
    for (let i = 0; i < revisions.length - 1; i += 1) {
      expect(revisions[i]).toBeGreaterThan(revisions[i + 1]!);
    }
  });

  it('does not grow history when a cycle produces no new revision', () => {
    // The history log advances only when `maybeWriteReplanRevision`
    // actually writes a new revision. Cycles that produce identical
    // diagnostics (or sub-threshold drift) must not push duplicate entries
    // — the per-cycle 30 s cadence would otherwise blow through the cap
    // in under 11 minutes on a stable task.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 30 * HOUR_MS })], HOUR_MS);
    // Drive 10 identical observations — none should produce a revision write.
    for (let cycle = 1; cycle <= 10; cycle += 1) {
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 30 * HOUR_MS })], (1 + cycle) * HOUR_MS + SETTLE_OFFSET_MS);
    }
    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.revision).toBe(1);
    expect(plan?.history).toBeUndefined();
  });

  it('does not write a new revision when subsequent cycles produce identical hours', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    const firstRevision = planOf(recorder, 'dev')?.latest?.revision;
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    const secondRevision = planOf(recorder, 'dev')?.latest?.revision;

    expect(firstRevision).toBe(1);
    expect(secondRevision).toBe(1);
  });

  it('extends the commitment when expansion adds hours to a previously satisfied (empty-commitment) plan', () => {
    // Morning-shower scenario: task created with current temp already above
    // target gets `commitment.hours = []` because there was nothing to plan.
    // Then a hot-water draw crashes the tank → energyNeeded recomputes
    // upward, phase-2 expansion fires, live horizon now contains future
    // buckets. The recorder must persist those buckets into both
    // `revision.hours` and `commitment.hours` so UI / notifications /
    // history consumers see the recovery — not just the runtime executor.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // First cycle: target already met, zero planned hours.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      reasonCode: 'energy_already_met',
      energyNeededKWh: 0,
      horizonPlan: makeHorizon([], { status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], HOUR_MS);
    const initial = planOf(recorder, 'dev');
    expect(initial?.commitment?.hours).toEqual([]);
    expect(initial?.latest?.hours).toEqual([]);

    // Second cycle: drift triggered expansion; live plan now contains two
    // future buckets the planner has decided to claim.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'on_track' },
      reasonCode: 'planned_with_margin',
      energyNeededKWh: 2,
      horizonPlan: makeHorizon([
        makeBucket(4 * HOUR_MS, 1),
        makeBucket(5 * HOUR_MS, 1),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    const expanded = planOf(recorder, 'dev');

    expect(expanded?.latest?.revision).toBe(2);
    expect(expanded?.latest?.reason).toBe('schedule_revised');
    expect(expanded?.latest?.hours.map((h) => h.startsAtMs)).toEqual([4 * HOUR_MS, 5 * HOUR_MS]);
    // Single source of truth: commitment now contains the expansion hours.
    expect(expanded?.commitment?.hours.map((h) => h.startsAtMs)).toEqual([4 * HOUR_MS, 5 * HOUR_MS]);
    expect(expanded?.commitment?.committedAtMs).toBe(2 * HOUR_MS + SETTLE_OFFSET_MS);
  });

  it('grows an existing commitment with expansion-added hours while preserving committed plannedKWh as a floor on overlap', () => {
    // Drift case where the original commitment is non-empty: hour 2 was
    // committed at 1.5 kWh. Later cycle's live plan still includes hour 2
    // (now down to 1.0 kWh because some energy was already delivered) and
    // adds hour 5 via expansion. The commitment grows to include hour 5;
    // hour 2's plannedKWh stays at the committed 1.5 kWh because the
    // committed value is the contract floor — letting a shrinking live
    // value rewrite it downward would shrink the persisted floor and
    // weaken the guarantee for the remaining hours of the plan.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5)]),
    })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.commitment?.hours.map((h) => h.startsAtMs)).toEqual([2 * HOUR_MS]);

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.0),
        makeBucket(5 * HOUR_MS, 0.5),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    const expanded = planOf(recorder, 'dev');

    expect(expanded?.latest?.revision).toBe(2);
    expect(scheduleShape(expanded?.commitment?.hours)).toEqual([
      { startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
      { startsAtMs: 5 * HOUR_MS, endsAtMs: (5 * HOUR_MS) + 3_600_000, plannedKWh: 0.5 },
    ]);
    // Regression: hour 5's milestone reflects the FLOORED hour-2 kWh (1.5), not
    // the shrunk live value (1.0) — milestones are stamped on the MERGED hours.
    // anchor 50, rate 1.5: cumulative through hour 5 = 1.5 (floored) + 0.5 = 2.0
    // ⇒ 50 + 2.0/1.5 = 51.333…  (the pre-merge bug would have given 51.0).
    expect(expanded?.commitment?.hours.find((h) => h.startsAtMs === 5 * HOUR_MS)?.plannedUnitMilestone)
      .toBeCloseTo(51.333, 2);
  });

  it('keeps a committed hour\'s FROZEN milestone when re-stamping at :58 (no within-hour double-count)', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // First commit at measured 50 °C: hour 2 booked 1.5 kWh ⇒ milestone 51 (rate 1.5).
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5)]),
    })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.commitment?.hours
      .find((h) => h.startsAtMs === 2 * HOUR_MS)?.plannedUnitMilestone).toBeCloseTo(51, 5);

    // :58 settle of hour 2; the device has HEATED to 56 °C and expansion adds hour 3.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      currentTemperatureC: 56,
      horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5), makeBucket(3 * HOUR_MS, 1.5)]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    const after = planOf(recorder, 'dev');

    // Hour 2 keeps its FROZEN 51 — NOT re-anchored at the now-measured 56 (which
    // would give 57, double-counting the heating already delivered this hour).
    expect(after?.commitment?.hours.find((h) => h.startsAtMs === 2 * HOUR_MS)?.plannedUnitMilestone)
      .toBeCloseTo(51, 5);
    // Hour 3 (new) builds ON TOP of the frozen 51: 51 + 1.5/1.5 = 52.
    expect(after?.commitment?.hours.find((h) => h.startsAtMs === 3 * HOUR_MS)?.plannedUnitMilestone)
      .toBeCloseTo(52, 5);
  });

  it('preserves committed hours when the live plan drops them mid-task (commitment cannot shrink)', () => {
    // After expansion has committed multiple hours, an intervening cycle
    // where energy need transiently goes to zero must not erase those
    // committed hours. The commitment is the historical contract for
    // those hours; energy may already have been delivered against them.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
      ]),
    })], HOUR_MS);
    const initial = planOf(recorder, 'dev');
    const initialHours = initial?.commitment?.hours.map((h) => h.startsAtMs);
    const initialRevision = initial?.latest?.revision;

    // Second cycle: tank reached target, planner has nothing to add.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      reasonCode: 'energy_already_met',
      energyNeededKWh: 0,
      horizonPlan: makeHorizon([], { status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    const preserved = planOf(recorder, 'dev');

    // Commitment hours unchanged. A revision may be written for the
    // planStatus drift (satisfied), but `commitment.hours` must hold.
    expect(preserved?.commitment?.hours.map((h) => h.startsAtMs)).toEqual(initialHours);
    expect(preserved?.commitment?.committedAtMs).toBe(initial?.commitment?.committedAtMs);
    // Schedule itself did not shrink — `latest.hours` mirrors the preserved commitment.
    expect(preserved?.latest?.hours.map((h) => h.startsAtMs)).toEqual(initialHours);
    expect(initialRevision).toBe(1);
  });

  it('does not write a new revision when within-hour drift grows primary kWh inside step capacity', () => {
    // Production scenario (Connected 300, 2026-05-27 20:00-21:00 local):
    // primary bucket committed at 0.71 kWh on rev 1, then 9 subsequent
    // plan cycles drove energyNeededKWh up by 0.03 kWh each as natural
    // cooling accumulated. Pre-floor-not-ceiling-fix the committed cap
    // bound phase-1 at 0.71 and each cycle spilled the residual into a
    // new uncommitted hour via phase-2, writing 9 `schedule_revised`
    // revisions in one clock hour. Post-fix, primary absorbs the drift
    // up to step capacity, the hour set never changes, and
    // `sameHourSchedule` suppresses the revision writes entirely. Pin
    // this at the recorder layer so the user-visible "noise stays gone"
    // contract is guarded against either phase-1 regressions OR a recorder
    // diff-gate that becomes kWh-sensitive.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // Rev 1: single planned hour at 0.71 kWh.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      energyNeededKWh: 0.71,
      horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 0.71)]),
    })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.latest?.revision).toBe(1);
    expect(scheduleShape(planOf(recorder, 'dev')?.latest?.hours)).toEqual([
      { startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 0.71 },
    ]);

    // Subsequent cycles: drift grows primary's plannedKWh inside the same
    // committed hour, well inside step capacity (1.5 kWh per hour for the
    // default 1.5 kW useful step in this test fixture). Hour set never
    // changes; the recorder must keep rev=1.
    for (const kWh of [0.82, 0.95, 1.08, 1.20, 1.30, 1.40]) {
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        energyNeededKWh: kWh,
        horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, kWh)]),
      })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    }

    const stable = planOf(recorder, 'dev');
    expect(stable?.latest?.revision).toBe(1);
    expect(stable?.history ?? []).toEqual([]);
    // Commitment kWh floor is preserved at the original 0.71 even though
    // the live cycles ran with up to 1.40 kWh — that's intentional. The
    // commitment is the minimum guarantee; the executor's step-climb
    // (and within-hour delivery) absorbs the extra demand against the
    // remaining bucket capacity without rewriting the commitment.
    expect(scheduleShape(stable?.commitment?.hours)).toEqual([
      { startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 0.71 },
    ]);
  });

  it('emits an objective_changed revision when the target temperature changes mid-flight', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      targetTemperatureC: 70,
      // Different bucket plan reflects the larger delta:
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 2.0),
        makeBucket(3 * HOUR_MS, 2.0),
        makeBucket(4 * HOUR_MS, 2.0),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('objective_changed');
    expect(plan?.latest?.revision).toBe(2);
    expect(plan?.original?.revision).toBe(1);
    expect(plan?.original?.hours[0]?.plannedKWh).toBe(1.5);
    expect(scheduleShape(plan?.latest?.hours)).toEqual([
      { startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 2 },
      { startsAtMs: 3 * HOUR_MS, endsAtMs: (3 * HOUR_MS) + 3_600_000, plannedKWh: 2 },
      { startsAtMs: 4 * HOUR_MS, endsAtMs: (4 * HOUR_MS) + 3_600_000, plannedKWh: 2 },
    ]);
    expect(plan?.commitment?.hours).toEqual(plan?.latest?.hours);
  });

  it('clears the revision history when the smart-task settings change (objective_changed)', () => {
    // Regression: the smart-task detail page revision panel reads
    // `latest` + `history`. Pre-change history belongs to a *different*
    // objective (target, deadline, or device), so carrying it forward
    // interleaves two objectives' revisions in the user-visible panel until
    // 20 fresh entries roll over. When the resolved reason is
    // `objective_changed` ("Smart task settings changed") the history must
    // start empty; the new `latest` with that reason is itself the natural
    // separator the user sees. Rescue-permission-only toggles route to
    // `flow_permission_changed` and intentionally preserve prior history
    // (covered by the negative test under `rescue-permission-only replan
    // routing`).
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // Build up three prior revisions (revisions 1, 2, 3) under the original
    // objective (target 65). Each cycle extends the schedule by one new
    // hour so `live ⊇ committed` — that drives `schedule_revised` writes
    // and prepends each prior `latest` onto `history`.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 8 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
      ]),
    })], HOUR_MS);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 8 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
        makeBucket(5 * HOUR_MS, 1.5),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 8 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
        makeBucket(5 * HOUR_MS, 1.5),
        makeBucket(6 * HOUR_MS, 1.5),
      ]),
    })], 3 * HOUR_MS + SETTLE_OFFSET_MS);

    const beforeChange = planOf(recorder, 'dev');
    expect(beforeChange?.latest?.revision).toBe(3);
    expect(beforeChange?.history?.length).toBe(2);

    // Objective signature now changes: target shifts 65 → 70.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 8 * HOUR_MS,
      targetTemperatureC: 70,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 2.0),
        makeBucket(3 * HOUR_MS, 2.0),
        makeBucket(4 * HOUR_MS, 2.0),
      ]),
    })], 4 * HOUR_MS + SETTLE_OFFSET_MS);

    const afterChange = planOf(recorder, 'dev');
    expect(afterChange?.latest?.reason).toBe('objective_changed');
    expect(afterChange?.latest?.revision).toBe(4);
    // The prior 2 history entries (revisions 1 and 2) are gone — the new
    // pending plan starts with an empty revision log.
    expect(afterChange?.history).toEqual([]);

    // Subsequent revisions append from empty: the next `schedule_revised`
    // pushes the just-written `objective_changed` revision onto history,
    // so the panel shows exactly one prior entry (the objective change)
    // plus the new latest — no pre-change rows leak through. Drive a
    // schedule grow under the new objective to force `schedule_revised`.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 8 * HOUR_MS,
      targetTemperatureC: 70,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 2.0),
        makeBucket(3 * HOUR_MS, 2.0),
        makeBucket(4 * HOUR_MS, 2.0),
        makeBucket(5 * HOUR_MS, 2.0),
      ]),
    })], 5 * HOUR_MS + SETTLE_OFFSET_MS);

    const afterNext = planOf(recorder, 'dev');
    expect(afterNext?.latest?.revision).toBe(5);
    expect(afterNext?.history?.length).toBe(1);
    expect(afterNext?.history?.[0]?.revision).toBe(4);
    expect(afterNext?.history?.[0]?.reason).toBe('objective_changed');
  });

  // Regression for the rescue-only branch of the replan-reason cascade. Toggling
  // a Flow rescue permission changes the active-plan objective signature, which
  // would otherwise route the replan through generic `objective_changed` — the
  // history detail then says the smart-task settings / target changed instead of
  // naming the Flow permission change the user actually made. The recorder must
  // detect "signature differs only in the rescue segment" and route to the
  // reserved `flow_permission_changed` reason ahead of the generic fallback.
  describe('rescue-permission-only replan routing', () => {
    it('emits flow_permission_changed when only the rescue segment differs', () => {
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);

      // Pre-state: no rescue permission granted.
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);

      // Post-state: same target, same deadline, same enforcement — only the
      // rescue permission changes (user enabled the at-risk exempt-from-budget
      // Flow card). The horizon allocation may legitimately re-balance, so use
      // a different bucket pattern that still totals 4.5 kWh.
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        rescue: { exemptFromBudget: 'at_risk' },
        horizonPlan: makeHorizon([
          makeBucket(2 * HOUR_MS, 1.5),
          makeBucket(3 * HOUR_MS, 1.5),
          makeBucket(5 * HOUR_MS, 1.5),
        ]),
      })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

      const plan = planOf(recorder, 'dev');
      expect(plan?.latest?.reason).toBe('flow_permission_changed');
      expect(plan?.latest?.revision).toBe(2);
      // The new schedule is committed under the new permission set; the next
      // cycle should treat the re-balanced hours as the committed envelope.
      expect(plan?.commitment?.hours).toEqual(plan?.latest?.hours);
    });

    it('preserves prior revision history across a rescue-permission-only toggle', () => {
      // Negative case for the objective_changed history reset: the signature
      // changed (sigDiff.changed === true) but the resolved reason is
      // `flow_permission_changed`, NOT `objective_changed`. The target /
      // deadline / device are unchanged, so the prior schedule's revision
      // log must continue across the permission toggle — only the
      // smart-task settings edit clears the panel.
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);

      // Build two revisions under the original (no-rescue) objective by
      // growing the schedule one hour. The second observe writes revision 2
      // with reason `schedule_revised` and prepends revision 1 onto history.
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 8 * HOUR_MS,
        horizonPlan: makeHorizon([
          makeBucket(2 * HOUR_MS, 1.5),
          makeBucket(3 * HOUR_MS, 1.5),
          makeBucket(4 * HOUR_MS, 1.5),
        ]),
      })], HOUR_MS);
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 8 * HOUR_MS,
        horizonPlan: makeHorizon([
          makeBucket(2 * HOUR_MS, 1.5),
          makeBucket(3 * HOUR_MS, 1.5),
          makeBucket(4 * HOUR_MS, 1.5),
          makeBucket(5 * HOUR_MS, 1.5),
        ]),
      })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

      const beforeToggle = planOf(recorder, 'dev');
      expect(beforeToggle?.latest?.revision).toBe(2);
      expect(beforeToggle?.history?.length).toBe(1);

      // Toggle rescue permission on — signature changes via the rescue tail
      // only. Reason resolves to `flow_permission_changed`.
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 8 * HOUR_MS,
        rescue: { exemptFromBudget: 'at_risk' },
        horizonPlan: makeHorizon([
          makeBucket(2 * HOUR_MS, 1.5),
          makeBucket(3 * HOUR_MS, 1.5),
          makeBucket(4 * HOUR_MS, 1.5),
          makeBucket(5 * HOUR_MS, 1.5),
        ]),
      })], 3 * HOUR_MS + SETTLE_OFFSET_MS);

      const afterToggle = planOf(recorder, 'dev');
      expect(afterToggle?.latest?.reason).toBe('flow_permission_changed');
      expect(afterToggle?.latest?.revision).toBe(3);
      // The prior 1-entry history is preserved with the just-written
      // schedule_revised revision prepended — not cleared.
      expect(afterToggle?.history?.length).toBe(2);
      expect(afterToggle?.history?.[0]?.revision).toBe(2);
      expect(afterToggle?.history?.[1]?.revision).toBe(1);
    });

    it('emits flow_permission_changed when a granted rescue permission is revoked', () => {
      // Symmetric case: starting with a rescue permission and clearing it
      // should also surface as a Flow permission change, not a settings edit.
      // Seed via observe() so the persisted signature carries the rescue tail
      // from the start.
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        rescue: { exemptFromBudget: 'always', limitLowerPriorityDevices: 'always' },
      })], HOUR_MS);

      // Clear both permissions (rescue tail disappears entirely).
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        horizonPlan: makeHorizon([
          makeBucket(2 * HOUR_MS, 1.5),
          makeBucket(3 * HOUR_MS, 1.5),
          makeBucket(5 * HOUR_MS, 1.5),
        ]),
      })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

      const plan = planOf(recorder, 'dev');
      expect(plan?.latest?.reason).toBe('flow_permission_changed');
      expect(plan?.latest?.revision).toBe(2);
    });

    it('still emits objective_changed when the target changes (rescue unchanged)', () => {
      // Negative case: target shift must keep routing through
      // `objective_changed`. Asserts the rescue-only short-circuit doesn't
      // swallow target/deadline edits.
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        targetTemperatureC: 70,
        horizonPlan: makeHorizon([
          makeBucket(2 * HOUR_MS, 2.0),
          makeBucket(3 * HOUR_MS, 2.0),
          makeBucket(4 * HOUR_MS, 2.0),
        ]),
      })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

      const plan = planOf(recorder, 'dev');
      expect(plan?.latest?.reason).toBe('objective_changed');
    });

    it('emits objective_changed when both target and rescue change (target wins)', () => {
      // Mixed-change priority guard. Without the "base segment must be equal"
      // gate in `compareObjectiveSignatures`, a future refactor that flipped
      // the priority (rescue tail wins) would silently mislabel an objective
      // edit as a Flow permission change. This test fails if the cascade
      // inverts the order.
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        targetTemperatureC: 70,
        rescue: { exemptFromBudget: 'at_risk' },
        horizonPlan: makeHorizon([
          makeBucket(2 * HOUR_MS, 2.0),
          makeBucket(3 * HOUR_MS, 2.0),
          makeBucket(4 * HOUR_MS, 2.0),
        ]),
      })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

      const plan = planOf(recorder, 'dev');
      expect(plan?.latest?.reason).toBe('objective_changed');
    });

    it('still emits schedule_revised when neither base nor rescue change but planStatus drifts', () => {
      // Sanity: the rescue-only branch must not steal revisions caused by
      // metadata drift (planStatus transition with the same schedule). Forces
      // a replan via a status flip on an identical bucket layout — recorder
      // emits `schedule_revised` because both the base and rescue segments are
      // byte-identical.
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        // Top-level status mirrors horizonPlan.status in production
        // (`diagnosticsBridge` sets `status: horizonPlan.status`); the recorder's
        // published-status drift check reads the (resolvable) top-level status.
        trajectory: { kind: 'resolved', status: 'at_risk' },
        horizonPlan: makeHorizon([
          makeBucket(2 * HOUR_MS, 1.5),
          makeBucket(3 * HOUR_MS, 1.5),
          makeBucket(4 * HOUR_MS, 1.5),
        ], { status: 'at_risk', statusDetail: 'planned_using_deadline_reserve' }),
      })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

      const plan = planOf(recorder, 'dev');
      expect(plan?.latest?.reason).toBe('schedule_revised');
    });

    it('emits flow_permission_changed on a single-permission toggle when the other rescue permission stays granted', () => {
      // Cascade-stability pin (PR #998 follow-up): mirrors the shape
      // `withRescuePermission(entry, 'exemptFromBudget', 'always')` would
      // produce when the existing entry already carries
      // `limitLowerPriorityDevices: 'always'`. The `key === ...` ternary in
      // `withRescuePermission` keeps the non-targeted permission intact, so the
      // recorder sees the rescue tail flip from `['rescue', null, 'always']` to
      // `['rescue', 'always', 'always']` — `baseChanged = false`,
      // `rescueChanged = true` → `rescueOnly = true` → routes to
      // `flow_permission_changed`. A refactor that broke the ternary (e.g. by
      // discarding the prior permission) would still set the rescue tail but
      // also move things around enough that this assertion would catch the
      // regression at the recorder boundary.
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);

      // Pre-state: only `limitLowerPriorityDevices` is granted; `exemptFromBudget`
      // is absent (the user has never set it, or set it to 'never' which the
      // flow card stores as absent).
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        rescue: { limitLowerPriorityDevices: 'always' },
      })], HOUR_MS);

      // Post-state: user toggles `exempt_from_budget` to `always`. The flow
      // card's `withRescuePermission` carries the prior
      // `limitLowerPriorityDevices: 'always'` forward unchanged. Schedule is
      // unchanged so the only signature delta is the rescue tail.
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        rescue: { exemptFromBudget: 'always', limitLowerPriorityDevices: 'always' },
      })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

      const plan = planOf(recorder, 'dev');
      expect(plan?.latest?.reason).toBe('flow_permission_changed');
      expect(plan?.latest?.revision).toBe(2);
    });

    it('emits flow_permission_changed when a rescue toggle and a planStatus drift land in the same cycle', () => {
      // Cascade-priority pin (PR #998 follow-up): a rescue permission flip
      // simultaneous with a `planStatus` drift on identical hours must still
      // route to `flow_permission_changed`. On its own the status drift would
      // route to `schedule_revised` (see the negative test directly above);
      // here the rescue change forces `objectiveChanged = true` AND
      // `rescueOnly = true`, so `resolveReplanReason` picks the dedicated
      // `flow_permission_changed` reason before falling through to
      // `schedule_revised`. A refactor that reordered the cascade (e.g. by
      // checking `metadataDriftedWithinSchedule` first) would silently swap
      // the reasons and the history detail would name the wrong cause.
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);

      // Pre-state: no rescue, status 'on_track' (the default in `makeHorizon`).
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);

      // Post-state: enable `exempt_from_budget` AND drift the status to
      // 'at_risk' on the same bucket layout. The cascade must pick the rescue
      // reason; the status drift is irrelevant once the signature differs.
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        rescue: { exemptFromBudget: 'at_risk' },
        horizonPlan: makeHorizon([
          makeBucket(2 * HOUR_MS, 1.5),
          makeBucket(3 * HOUR_MS, 1.5),
          makeBucket(4 * HOUR_MS, 1.5),
        ], { status: 'at_risk', statusDetail: 'planned_using_deadline_reserve' }),
      })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

      const plan = planOf(recorder, 'dev');
      expect(plan?.latest?.reason).toBe('flow_permission_changed');
      expect(plan?.latest?.revision).toBe(2);
    });
  });

  it('freezes initialPlanningSpeedKw and initialEstimatedDurationText at first-revision time', () => {
    // Regression: the recorder formats `estimatedDurationText`
    // from `energyNeededKWh / planningSpeedKw` on every revision and
    // `energyNeededKWh` shrinks every cycle as the device consumes energy
    // (`diagnosticsBridge.ts` recomputes it from `progress.remainingUnits`).
    // The plan-level total duration must stay frozen at first-revision time
    // so the hero meta line shows the user's original commitment, not the
    // shrinking remaining estimate.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // First revision: 4.5 kWh @ 1.5 kW → 3h.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      planningSpeedKw: 1.5,
    })], HOUR_MS);

    const firstPlan = planOf(recorder, 'dev');
    expect(firstPlan?.initialPlanningSpeedKw).toBe(1.5);
    expect(firstPlan?.initialEstimatedDurationText).toBe('3h');
    expect(firstPlan?.latest?.estimatedDurationText).toBe('3h');

    // Fresh optimizer output after the device has consumed half the energy
    // does not mutate a committed plan. The plan-level snapshot and latest
    // revision both stay on the original 3h commitment.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      energyNeededKWh: 2.25,
      planningSpeedKw: 1.5,
      horizonPlan: makeHorizon([
        // Different schedule that used to trigger a replan revision.
        makeBucket(3 * HOUR_MS, 1.125),
        makeBucket(4 * HOUR_MS, 1.125),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const replannedPlan = planOf(recorder, 'dev');
    expect(replannedPlan?.latest?.revision).toBe(1);
    expect(replannedPlan?.latest?.estimatedDurationText).toBe('3h');
    expect(replannedPlan?.initialPlanningSpeedKw).toBe(1.5);
    expect(replannedPlan?.initialEstimatedDurationText).toBe('3h');
  });

  it('resets the plan-level duration snapshot when the objective changes', () => {
    // Regression: `objective_changed` represents a fresh plan
    // from the user's perspective (target/deadline shift). The plan-level
    // snapshot must follow the new revision so the hero meta line reflects
    // the new commitment, not the stale prior plan.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      planningSpeedKw: 1.5,
    })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.initialEstimatedDurationText).toBe('3h');

    // Target shift: 65 → 80°C grows the plan to 9 kWh @ 1.5 kW → 6h.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      targetTemperatureC: 80,
      energyNeededKWh: 9,
      planningSpeedKw: 1.5,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 3),
        makeBucket(3 * HOUR_MS, 3),
        makeBucket(4 * HOUR_MS, 3),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('objective_changed');
    expect(plan?.initialPlanningSpeedKw).toBe(1.5);
    expect(plan?.initialEstimatedDurationText).toBe('6h');
  });

  it('omits snapshot keys (not explicit undefined) when an objective_changed reset has no planning speed', () => {
    // The recorder used to set explicit `undefined` on the snapshot fields so
    // an `objective_changed` reset could drop them through `JSON.stringify`.
    // The in-memory shape exposed explicit `undefined` keys that violate
    // `exactOptionalPropertyTypes`-style contracts. The conditional-spread fix
    // must leave the keys off the in-memory object entirely while still
    // dropping the prior snapshot values from `...current` on the reset path.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      planningSpeedKw: 1.5,
    })], HOUR_MS);
    const seeded = planOf(recorder, 'dev');
    expect(seeded?.initialPlanningSpeedKw).toBe(1.5);
    expect(seeded?.initialEstimatedDurationText).toBe('3h');

    // Target shift drives `objective_changed`; omit `planningSpeedKw` so the
    // new revision has no usable speed and the reset path falls through to
    // dropping the snapshot.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      targetTemperatureC: 80,
      energyNeededKWh: 9,
      planningSpeedKw: undefined,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 3),
        makeBucket(3 * HOUR_MS, 3),
        makeBucket(4 * HOUR_MS, 3),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('objective_changed');
    expect(plan?.initialPlanningSpeedKw).toBeUndefined();
    expect(plan?.initialEstimatedDurationText).toBeUndefined();
    // The real assertion: the keys are absent from the in-memory object, not
    // present-with-undefined. Round-tripping through `JSON.stringify` produces
    // identical output either way; this guards against contract drift.
    expect('initialPlanningSpeedKw' in (plan as object)).toBe(false);
    expect('initialEstimatedDurationText' in (plan as object)).toBe(false);
  });

  it('backfills the plan-level snapshot when a legacy persisted plan hits its first replan', () => {
    // Legacy persisted plans (recorded before this snapshot shipped) carry no
    // `initialPlanningSpeedKw` / `initialEstimatedDurationText`. The next
    // replan revision must backfill from the new revision so the hero meta
    // line stops falling back to the shrinking per-revision value. Drive the
    // replan via a `planStatus` transition so the commitment-backfilled
    // schedule envelope stays stable while metadata drifts.
    const legacyPlan: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        dev: {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'dev',
          deviceName: 'Water Heater',
          objectiveKind: 'temperature',
          targetValue: 65,
          deadlineAtMs: 6 * HOUR_MS,
          startedAtMs: HOUR_MS,
          pending: false,
          objectiveSignature: '["temperature",65,null,21600000,"soft"]',
          original: {
            revision: 1,
            revisedAtMs: HOUR_MS,
            computedFromPricesUpTo: 5 * HOUR_MS,
            reason: 'flow_card',
            hours: [{ startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 }],
            energyNeededKWh: 1.5,
            planStatus: 'on_track',
          },
          latest: {
            revision: 1,
            revisedAtMs: HOUR_MS,
            computedFromPricesUpTo: 5 * HOUR_MS,
            reason: 'flow_card',
            hours: [{ startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 }],
            energyNeededKWh: 1.5,
            planStatus: 'on_track',
          },
        },
      },
    };
    const { deps } = buildPersistDeps(legacyPlan);
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);
    expect(planOf(recorder, 'dev')?.initialEstimatedDurationText).toBeUndefined();

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      planningSpeedKw: 2,
      energyNeededKWh: 4.5,
      // Top-level status mirrors horizonPlan.status in production (see note above).
      trajectory: { kind: 'resolved', status: 'at_risk' },
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
      ], {
        status: 'at_risk',
        statusDetail: 'planned_using_deadline_reserve',
        energyNeededKWh: 4.5,
      }),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.revision).toBe(2);
    expect(plan?.initialPlanningSpeedKw).toBe(2);
    // 4.5 kWh / 2 kW = 2h 15m
    expect(plan?.initialEstimatedDurationText).toBe('2h 15m');
  });

  it('does not call onRevisionWritten when fresh optimization changes the committed hour count', () => {
    const events: Array<{
      deviceId: string;
      reason: string;
      allocationChanged: boolean;
      hours: number;
      energyNeededKWh: number;
      projectedFinishAtMs: number | null;
    }> = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => {
        events.push({
          deviceId: event.deviceId,
          reason: event.reason,
          allocationChanged: event.allocationChanged,
          hours: event.revision!.hours.length,
          energyNeededKWh: event.revision!.energyNeededKWh,
          projectedFinishAtMs: event.projectedFinishAtMs,
        });
      },
    });

    // First observe seeds the plan — no revision-written notification (only replans fire).
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    expect(events).toEqual([]);

    // Second observe would shrink the hour count from 3 to 2 under the old
    // mutable implementation. A committed plan ignores that optimizer churn.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(HOUR_MS, 1.5),
        makeBucket(5 * HOUR_MS, 1.0),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    expect(events).toHaveLength(0);
    expect(planOf(recorder, 'dev')?.latest?.revision).toBe(1);

    // Third observe with identical hours — no further notification.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(HOUR_MS, 1.5),
        makeBucket(5 * HOUR_MS, 1.0),
      ]),
    })], 3 * HOUR_MS + SETTLE_OFFSET_MS);
    expect(events).toHaveLength(0);
  });

  it('does not emit onRevisionWritten or write a new revision when only plannedKWh / energyNeededKWh shifts within the same hours', () => {
    // Regression for the active-plan recorder settings churn bug: an actively
    // charging EV reports a monotonically decreasing `energyNeededKWh` every
    // ~30s plan cycle. Persisting that drift across an unchanged schedule
    // saved the active plans every cycle, which is wasted I/O and a realtime
    // push per cycle — the user-visible plan (set of charging hours) hasn't
    // changed.
    const events: Array<{ deviceId: string; reason: string }> = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => {
        events.push({ deviceId: event.deviceId, reason: event.reason });
      },
    });

    // Seed at nowMs=1h with [2h, 3h, 4h] at 1.5 kWh each (energyNeededKWh=4.5).
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    expect(events).toEqual([]);
    expect(planOf(recorder, 'dev')?.latest?.energyNeededKWh).toBe(4.5);
    expect(planOf(recorder, 'dev')?.latest?.revision).toBe(1);

    // Same startsAtMs, same planStatus, lower plannedKWh / energyNeededKWh —
    // a pure consumption decrement that does not change the user-visible
    // schedule. Must not emit `onRevisionWritten` and must not bump the
    // revision counter. The previous revision metadata is retained.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      energyNeededKWh: 3.6,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.2),
        makeBucket(3 * HOUR_MS, 1.2),
        makeBucket(4 * HOUR_MS, 1.2),
      ]),
    })], HOUR_MS);

    expect(events).toEqual([]);
    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.revision).toBe(1);
    expect(plan?.latest?.reason).toBe('flow_card');
    expect(plan?.latest?.energyNeededKWh).toBe(4.5);
    expect(scheduleShape(plan?.latest?.hours)).toEqual([
      { startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
      { startsAtMs: 3 * HOUR_MS, endsAtMs: (3 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
      { startsAtMs: 4 * HOUR_MS, endsAtMs: (4 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
    ]);
  });

  it('persists exactly once across many EV charge cycles when schedule and status are stable', () => {
    // Regression for the active-plan recorder settings churn bug: simulates a
    // multi-cycle EV charge where the schedule and status stay constant but
    // `energyNeededKWh` decreases monotonically every cycle. Only the seed
    // cycle should call `save`; subsequent cycles must be no-ops.
    const { deps, saveCount } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    const HOURS = [2 * HOUR_MS, 3 * HOUR_MS, 4 * HOUR_MS] as const;
    const seedDiag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS });
    recorder.observe([seedDiag], HOUR_MS);
    recorder.flushIfDirty();
    expect(saveCount()).toBe(1);

    // 30 cycles with the same schedule and status, decreasing energyNeededKWh.
    for (let i = 1; i <= 30; i += 1) {
      const remainingKWh = 4.5 - i * 0.05;
      const perHour = remainingKWh / HOURS.length;
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        energyNeededKWh: remainingKWh,
        horizonPlan: makeHorizon(HOURS.map((startMs) => makeBucket(startMs, perHour))),
      })], HOUR_MS + i * 30 * 1000);
      recorder.flushIfDirty();
    }

    expect(saveCount()).toBe(1);
  });

  it('writes a new revision when planStatus transitions across the same set of hours', () => {
    // planStatus transitions (on_track <-> at_risk <-> cannot_meet) drive a
    // user-visible status chip in Settings UI and Flow, so they must persist
    // and notify even when the hour set is unchanged.
    const events: Array<{
      previousPlanStatus: string | null;
      previousWasPending: boolean;
      allocationChanged: boolean;
      planStatus: string;
    }> = [];
    const { deps, saveCount } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => {
        events.push({
          previousPlanStatus: event.previousPlanStatus,
          previousWasPending: event.previousWasPending,
          allocationChanged: event.allocationChanged,
          planStatus: event.revision!.planStatus,
        });
      },
    });

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.flushIfDirty();
    expect(saveCount()).toBe(1);
    expect(events).toEqual([]);

    // Same schedule, status flips on_track -> at_risk.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'at_risk' },
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
      ], { status: 'at_risk' }),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    recorder.flushIfDirty();

    expect(saveCount()).toBe(2);
    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.planStatus).toBe('at_risk');
    expect(plan?.latest?.revision).toBe(2);
    expect(events).toEqual([{
      previousPlanStatus: 'on_track',
      previousWasPending: false,
      allocationChanged: false,
      planStatus: 'at_risk',
    }]);
  });

  it('publishes mid-hour live status drift without rewriting the settled revision', () => {
    const events: Array<{ effectivePlanStatus: string | undefined; allocationChanged: boolean }> = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => {
        events.push({
          effectivePlanStatus: event.effectivePlanStatus,
          allocationChanged: event.allocationChanged,
        });
      },
    });

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    const committed = planOf(recorder, 'dev')?.latest;
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'at_risk' },
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
      ], { status: 'at_risk' }),
    })], 2 * HOUR_MS + 30 * 60 * 1000);

    expect(events).toEqual([{ effectivePlanStatus: 'at_risk', allocationChanged: false }]);
    const plan = planOf(recorder, 'dev');
    expect(plan?.liveCompletion).toEqual({ kind: 'unmet', status: 'at_risk' });
    expect(plan?.latest).toBe(committed);
    expect(plan?.latest?.planStatus).toBe('on_track');
    expect(plan?.latest?.revision).toBe(1);
  });

  it('drops expired diagnostics without emitting a public status revision', () => {
    const events: Array<{ planStatus: string }> = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => {
        events.push({ planStatus: event.revision!.planStatus });
      },
    });

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'at_risk' },
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
      ], { status: 'at_risk' }),
    })], 6 * HOUR_MS + SETTLE_OFFSET_MS);

    expect(events).toEqual([]);
    expect(planOf(recorder, 'dev')).toBeUndefined();
  });

  it('emits a waiting-to-settled revision event when a pending task gets its first plan', () => {
    const events: Array<{
      previousPlanStatus: string | null;
      previousWasPending: boolean;
      allocationChanged: boolean;
      planStatus: string;
    }> = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => {
        events.push({
          previousPlanStatus: event.previousPlanStatus,
          previousWasPending: event.previousWasPending,
          allocationChanged: event.allocationChanged,
          planStatus: event.revision!.planStatus,
        });
      },
    });

    recorder.markPending(buildSeed(), 0);
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);

    expect(events).toEqual([{
      previousPlanStatus: null,
      previousWasPending: true,
      allocationChanged: false,
      planStatus: 'on_track',
    }]);
  });

  it('skips both the revision and the bus when nothing observable changed', () => {
    const events: Array<{ reason: string }> = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => { events.push({ reason: event.reason }); },
    });

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    const firstRevision = planOf(recorder, 'dev')?.latest?.revision;
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    expect(events).toEqual([]);
    expect(planOf(recorder, 'dev')?.latest?.revision).toBe(firstRevision);
  });

  it('keeps the committed hour count through optimizer hour-count churn', () => {
    // Seed at nowMs=1h committing [2h, 3h, 4h]. At nowMs=2h the optimizer
    // reprices and emits live [4h, 5h] — but 2h is the CURRENT hour and 3h is
    // still FUTURE (neither has elapsed). The allocator dropped 3h (repriced to
    // 0 kWh / `avoid`) and tacked on a cheaper 5h. That is genuine optimizer
    // thrash, not an elapse: dropping committed 3h would shrink the contract
    // and adopting 5h would grow it on thrash. The merge must FREEZE to the
    // full commitment [2h, 3h, 4h] — no growth revision, 5h not adopted.
    const events: Array<{ reason: string; hours: number }> = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => {
        events.push({
          reason: event.reason,
          hours: event.revision!.hours.length,
        });
      },
    });

    // Seed at nowMs=1h with three planned hours [2h, 3h, 4h]. No event.
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);

    // Replan at nowMs=2h: live = [4h, 5h]. 3h (future) dropped, 5h (future)
    // added — pure optimizer churn while 2h is current.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(4 * HOUR_MS, 1.5),
        makeBucket(5 * HOUR_MS, 1.5),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    // No growth revision: the commitment froze.
    expect(events).toEqual([]);
    // Schedule unchanged; 5h not adopted, 3h retained.
    expect(scheduleShape(planOf(recorder, 'dev')?.latest?.hours)).toEqual([
      { startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
      { startsAtMs: 3 * HOUR_MS, endsAtMs: (3 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
      { startsAtMs: 4 * HOUR_MS, endsAtMs: (4 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
    ]);
  });

  it('adopts a newly-planned future hour once early committed hours genuinely elapse', () => {
    // Seed at nowMs=1h committing [2h, 3h, 4h]. At nowMs=4h the clock has
    // advanced: 2h and 3h are strictly before the current hour (4h), so they
    // have TRULY elapsed (settled history, not optimizer churn). The live plan
    // is [4h, 5h] — 4h is the current committed hour and 5h is a freshly-planned
    // future hour. With the elapsed hours excluded from the coverage check, the
    // live plan covers the still-pending committed hour ([4h]), so the 5h
    // expansion is adopted. Elapsed hours are preserved as floors. Adopting an
    // extra hour (count 3 → 4) is a schedule growth and fires exactly one
    // revision.
    const events: Array<{ reason: string; hours: number }> = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => {
        events.push({
          reason: event.reason,
          hours: event.revision!.hours.length,
        });
      },
    });

    // Seed at nowMs=1h with three planned hours [2h, 3h, 4h]. No event.
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);

    // Replan at nowMs=4h: 2h/3h truly elapsed; live = [4h, 5h] (5h is new).
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(4 * HOUR_MS, 1.5),
        makeBucket(5 * HOUR_MS, 1.5),
      ]),
    })], 4 * HOUR_MS + SETTLE_OFFSET_MS);

    // Replan again at nowMs=5h: live = [5h] only. 4h has elapsed and 5h is
    // already committed, so nothing grows — no further event.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([
        makeBucket(5 * HOUR_MS, 1.5),
      ]),
    })], 5 * HOUR_MS + SETTLE_OFFSET_MS);

    // Exactly one growth event from the 5h adoption at nowMs=4h.
    expect(events).toEqual([{ reason: 'prices_revised', hours: 4 }]);
    // Elapsed hours preserved as floors; the new future hour adopted.
    expect(scheduleShape(planOf(recorder, 'dev')?.latest?.hours)).toEqual([
      { startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
      { startsAtMs: 3 * HOUR_MS, endsAtMs: (3 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
      { startsAtMs: 4 * HOUR_MS, endsAtMs: (4 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
      { startsAtMs: 5 * HOUR_MS, endsAtMs: (5 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
    ]);
  });

  it('does not emit onRevisionWritten when the set of charging hours swaps within the same count', () => {
    // The replanner can pick a different set of cheap hours of the same width
    // (e.g. price ranking shuffles equally-cheap slots). Once a plan is
    // committed, the active record ignores the reshuffle entirely.
    const events: Array<{ reason: string }> = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => { events.push({ reason: event.reason }); },
    });

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      // Same count (3), entirely different startsAtMs.
      horizonPlan: makeHorizon([
        makeBucket(HOUR_MS, 1.5),
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(5 * HOUR_MS, 1.5),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    expect(events).toEqual([]);
    expect(planOf(recorder, 'dev')?.latest?.revision).toBe(1);
  });

  it('emits a status-only revision event when the objective becomes satisfied', () => {
    // Once the device reaches its target the horizon plan reports zero
    // remaining energy and the planned buckets all carry 0 useful kWh,
    // collapsing the live schedule to []. The plan-changed Flow card still
    // must not fire (`allocationChanged=false`), but the status-change Flow
    // card now sees the settled `satisfied` status.
    const events: Array<{ reason: string; allocationChanged: boolean; planStatus: string }> = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => {
        events.push({
          reason: event.reason,
          allocationChanged: event.allocationChanged,
          planStatus: event.revision!.planStatus,
        });
      },
    });

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      currentTemperatureC: 65,
      currentValue: 65,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      reasonCode: 'energy_already_met',
      energyNeededKWh: 0,
      horizonPlan: makeHorizon([], {
        status: 'satisfied',
        statusDetail: 'energy_already_met',
        energyNeededKWh: 0,
        plannedUsefulEnergyKWh: 0,
      }),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    expect(events).toEqual([{
      reason: 'schedule_revised',
      allocationChanged: false,
      planStatus: 'satisfied',
    }]);
    // Revision is still persisted so the Settings UI reflects the satisfied
    // state. Only the allocation-change side of the revision bus is quiet.
    expect(planOf(recorder, 'dev')?.latest?.revision).toBe(2);
    expect(planOf(recorder, 'dev')?.latest?.energyNeededKWh).toBe(0);
  });

  it('emits onRevisionWritten exactly once when phase-2 expansion grows the schedule from empty', () => {
    // Pins the flow-trigger contract for the satisfied-then-drifted recovery
    // path (e.g. tonight's 2026-05-27 morning-shower scenario from
    // production). Sequence:
    //   1. Task created with target already met → revision 1 has empty hours
    //      and no notification fires (seed revision is silent).
    //   2. Drift triggers expansion → revision 2 grows the schedule by N
    //      hours → `shouldFireNotification(0, N, 'on_track')` fires the
    //      `deadline_plan_changed` flow trigger once.
    //   3. Subsequent stable cycle with unchanged schedule → no additional
    //      notification (no token storm per cycle).
    // The trigger tokens (`planned_hours`, `remaining_kwh`) come straight
    // off the revision, so the recorder writing the expansion into
    // `revision.hours` is what makes the user-visible notification correct.
    const events: Array<{
      reason: string; hours: number; planStatus: string; energyNeededKWh: number;
    }> = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => {
        events.push({
          reason: event.reason,
          hours: event.revision!.hours.length,
          planStatus: event.revision!.planStatus,
          energyNeededKWh: event.revision!.energyNeededKWh,
        });
      },
    });

    // Seed: task created with target already met (no hours, no notification).
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      reasonCode: 'energy_already_met',
      energyNeededKWh: 0,
      horizonPlan: makeHorizon([], { status: 'satisfied', statusDetail: 'energy_already_met' }),
    })], HOUR_MS);
    expect(events).toEqual([]);

    // Drift causes phase-2 expansion: 2 future buckets added, hour count
    // grows from 0 → 2. Trigger fires once.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'on_track' },
      energyNeededKWh: 2,
      horizonPlan: makeHorizon([
        makeBucket(4 * HOUR_MS, 1),
        makeBucket(5 * HOUR_MS, 1),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      reason: 'schedule_revised',
      hours: 2,
      planStatus: 'on_track',
      energyNeededKWh: 2,
    });

    // Subsequent stable cycle with identical schedule → no further trigger.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'on_track' },
      energyNeededKWh: 2,
      horizonPlan: makeHorizon([
        makeBucket(4 * HOUR_MS, 1),
        makeBucket(5 * HOUR_MS, 1),
      ]),
    })], 3 * HOUR_MS + SETTLE_OFFSET_MS);
    expect(events).toHaveLength(1);
  });

  it('emits a status-only revision event when the plan can no longer meet the deadline', () => {
    // Regression for the gap Codex flagged on PR #730: a planner transition
    // like `cannot_meet/target_cannot_be_met` (with partial buckets) →
    // `cannot_meet/no_bucket_capacity` (no buckets) stays within the same
    // `cannot_meet` status on the live bus. Public Flow status now follows the
    // settled active-plan revision, so the status-only revision event carries
    // the degradation while `deadline_plan_changed` still ignores it.
    const events: Array<{
      reason: string;
      hours: number;
      previousPlanStatus: string | null;
      allocationChanged: boolean;
      planStatus: string;
    }> = [];
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder({
      ...deps,
      onRevisionWritten: (event) => {
        events.push({
          reason: event.reason,
          hours: event.revision!.hours.length,
          previousPlanStatus: event.previousPlanStatus,
          allocationChanged: event.allocationChanged,
          planStatus: event.revision!.planStatus,
        });
      },
    });

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'cannot_meet' },
      reasonCode: 'no_bucket_capacity',
      energyNeededKWh: 4.5,
      horizonPlan: makeHorizon([], {
        status: 'cannot_meet',
        statusDetail: 'no_bucket_capacity',
        energyNeededKWh: 4.5,
        plannedUsefulEnergyKWh: 0,
      }),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    // The committed schedule does not collapse, so plan-changed Flow stays
    // quiet. The shared revision bus still emits for settled status change.
    expect(events).toEqual([{
      reason: 'schedule_revised',
      hours: 3,
      previousPlanStatus: 'on_track',
      allocationChanged: false,
      planStatus: 'cannot_meet',
    }]);
    expect(planOf(recorder, 'dev')?.latest?.revision).toBe(2);
    expect(planOf(recorder, 'dev')?.latest?.energyNeededKWh).toBe(4.5);
    expect(planOf(recorder, 'dev')?.latest?.planStatus).toBe('cannot_meet');
    expect(planOf(recorder, 'dev')?.latest?.hours).toHaveLength(3);
  });

  it('does not emit a prices_revised revision when a committed plan sees a later price horizon', () => {
    // The fresh schedule's last bucket extends further into the future after
    // the second observe. That used to rewrite the active plan; committed
    // schedules keep the original hours instead.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      // Same target and deadline, different cheap-hour selection — and the
      // horizon's last bucket sits later than before (5h vs 4h start), so
      // `computedFromPricesUpTo` advances.
      horizonPlan: makeHorizon([
        makeBucket(HOUR_MS, 1.5),
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(5 * HOUR_MS, 1.5),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('flow_card');
    expect(plan?.latest?.revision).toBe(1);
    expect(plan?.original?.revision).toBe(1);
  });

  it('emits a schedule_revised revision when metadata drifts within an unchanged price horizon', () => {
    // Same horizon end across revisions and same set of charging hours — only
    // the floor-shortfall cause flipped (the planner observed budget pressure
    // mid-day). `prices_revised` would mis-label this as
    // "Tomorrow's prices published"; the recorder now emits
    // `schedule_revised` instead. This is the per-cycle replan pattern
    // reported 2026-05-18 as firing "several times per hour".
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      reasonCode: 'planned_with_margin',
    })], HOUR_MS);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      // Same horizon, same charging hours — only the daily-budget attribution
      // shifted. Triggers a metadata-only revision write.
      reasonCode: 'limited_by_daily_budget',
      horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5), makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5)], { statusDetail: 'limited_by_daily_budget' }),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('schedule_revised');
    expect(plan?.latest?.revision).toBe(2);
  });

  it('emits a rate_refined revision when the kwhPerUnit source flips bootstrap → learned', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // First observe: planner used the bootstrap fallback (no learned profile yet).
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      kwhPerUnitSource: 'bootstrap',
    })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.latest?.kwhPerUnitSource).toBe('bootstrap');

    // Second observe: profile lands. Allocation shifts (different kWh/unit), and
    // the user-meaningful reason is the rate refinement — not prices.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      kwhPerUnitSource: 'learned',
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 0.5),
        makeBucket(3 * HOUR_MS, 0.5),
        makeBucket(4 * HOUR_MS, 0.5),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('rate_refined');
    expect(plan?.latest?.kwhPerUnitSource).toBe('learned');
    expect(plan?.latest?.revision).toBe(2);
  });

  it('does not revise when source is unchanged across a committed-plan price shift', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      kwhPerUnitSource: 'learned',
    })], HOUR_MS);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      kwhPerUnitSource: 'learned',
      horizonPlan: makeHorizon([
        makeBucket(HOUR_MS, 1.5),
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(5 * HOUR_MS, 1.5),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    expect(planOf(recorder, 'dev')?.latest?.reason).toBe('flow_card');
    expect(planOf(recorder, 'dev')?.latest?.revision).toBe(1);
  });

  it('does not emit rate_refined for the learned → bootstrap regression (rare profile loss)', () => {
    // Profile loss is unusual but possible (retention prune, kind change). Treat
    // it as a plain prices_revised: there's no "refinement" to report.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      kwhPerUnitSource: 'learned',
    })], HOUR_MS);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      kwhPerUnitSource: 'bootstrap',
      horizonPlan: makeHorizon([
        makeBucket(HOUR_MS, 1.5),
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(5 * HOUR_MS, 1.5),
      ]),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    expect(planOf(recorder, 'dev')?.latest?.reason).toBe('prices_revised');
  });

  it('does not fire rate_refined when a bootstrap plan becomes satisfied (null source)', () => {
    // Regression for PR #708 review: when the EV crosses the target SoC
    // during a bootstrap-planned cycle, the diagnostic's
    // `kwhPerUnitSource` is null (resolver short-circuits energy resolution
    // because the target is already met). Coalescing that null into 'learned'
    // and treating it as `bootstrap → learned` would persist a misleading
    // `rate_refined` revision even though nothing was learned. The recorder
    // must instead treat null as "no source consulted" and label the
    // allocation-change revision `schedule_revised` (no fresher prices
    // arrived — the horizon collapsed to empty as the objective was met).
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      kwhPerUnitSource: 'bootstrap',
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
      ]),
    })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.latest?.kwhPerUnitSource).toBe('bootstrap');

    // Satisfied diagnostic: horizon plan has no buckets, source is null.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      kwhPerUnitSource: null,
      currentTemperatureC: 65,
      currentValue: 65,
      trajectory: { kind: 'resolved', status: 'satisfied' },
      reasonCode: 'energy_already_met',
      energyNeededKWh: 0,
      horizonPlan: makeHorizon([], { status: 'satisfied', statusDetail: 'energy_already_met', energyNeededKWh: 0, plannedUsefulEnergyKWh: 0 }),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('schedule_revised');
    expect(plan?.latest?.kwhPerUnitSource).toBeUndefined();
    expect(plan?.latest?.revision).toBe(2);
  });

  it('labels a price-availability advance prices_revised even when the clamped bucket end is unchanged', () => {
    // Regression for the schedule_revised mislabel: once a plan is committed for a
    // fixed deadline, the allocator's `plannedBuckets.endMs` are clamped to the
    // deadline and so saturate there — they can never advance even when Nordpool
    // publishes a fresher day. The recorder must use the bridge-stamped
    // `pricesAvailableUpToMs` (the far edge of AVAILABLE price data, NOT the
    // clamped buckets) as the watermark. Here both revisions carry the SAME
    // committed schedule + clamped bucket span; only the price-availability edge
    // advances, and a metadata drift forces the write — so the genuine cause is a
    // fresh price publication, not an internal reshuffle.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // Revision 1: prices available only through 4h (the deadline-clamped bucket
    // end); the far 48h deadline means tomorrow's prices are not yet published.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 48 * HOUR_MS,
      reasonCode: 'planned_with_margin',
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
      ], { pricesAvailableUpToMs: 5 * HOUR_MS }),
    })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.latest?.computedFromPricesUpTo).toBe(5 * HOUR_MS);

    // Revision 2: tomorrow's prices published — the availability edge advances to
    // 48h while the committed charging hours (and their clamped bucket ends) are
    // unchanged. A metadata drift forces the revision write; the cause must be the
    // price publication.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 48 * HOUR_MS,
      reasonCode: 'limited_by_daily_budget',
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
      ], { statusDetail: 'limited_by_daily_budget', pricesAvailableUpToMs: 48 * HOUR_MS }),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('prices_revised');
    expect(plan?.latest?.computedFromPricesUpTo).toBe(48 * HOUR_MS);
    expect(plan?.latest?.revision).toBe(2);
  });

  it('labels a metadata drift schedule_revised when the price-availability horizon is unchanged', () => {
    // The price-data far edge is identical across revisions (no fresh Nordpool
    // publish); only the floor-shortfall cause drifted. This is an
    // internal reshuffle, not a price publication, so it must stay
    // `schedule_revised`.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 48 * HOUR_MS,
      reasonCode: 'planned_with_margin',
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
      ], { pricesAvailableUpToMs: 48 * HOUR_MS }),
    })], HOUR_MS);

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 48 * HOUR_MS,
      // Same committed schedule + SAME price-availability watermark; only the
      // daily-budget signal shifted.
      reasonCode: 'limited_by_daily_budget',
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
      ], { statusDetail: 'limited_by_daily_budget', pricesAvailableUpToMs: 48 * HOUR_MS }),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('schedule_revised');
    expect(plan?.latest?.revision).toBe(2);
  });

  it('carries the price-availability watermark forward across a revision that stamps none', () => {
    // A frozen mid-hour read (or a transient prices-missing cycle) can still write
    // a revision but carries no `pricesAvailableUpToMs` — only deadline-clamped
    // bucket ends. If the recorder dropped the watermark to that lower bucket end
    // (or to null), the NEXT fresh revision's advance check would mis-fire and
    // re-mislabel a real publish as `schedule_revised`. The watermark must carry
    // forward monotonically.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // Revision 1: prices through 24h (well past the clamped 4h bucket end).
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 48 * HOUR_MS,
      reasonCode: 'planned_with_margin',
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
      ], { pricesAvailableUpToMs: 24 * HOUR_MS }),
    })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.latest?.computedFromPricesUpTo).toBe(24 * HOUR_MS);

    // Revision 2: a metadata drift with NO stamped watermark (frozen/legacy
    // shape). The clamped bucket end is only 4h, but the carried-forward 24h
    // watermark must be preserved (max), not regressed to 4h.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 48 * HOUR_MS,
      reasonCode: 'limited_by_daily_budget',
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
      ], { statusDetail: 'limited_by_daily_budget' }),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    expect(planOf(recorder, 'dev')?.latest?.computedFromPricesUpTo).toBe(24 * HOUR_MS);

    // Revision 3: tomorrow's prices published — data extends to 48h. Because the
    // carried-forward watermark was 24h (not 4h / null), this is detected as a
    // genuine advance and labelled `prices_revised`.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 48 * HOUR_MS,
      reasonCode: 'planned_with_margin',
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
      ], { pricesAvailableUpToMs: 48 * HOUR_MS }),
    })], 3 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('prices_revised');
    expect(plan?.latest?.computedFromPricesUpTo).toBe(48 * HOUR_MS);
    expect(plan?.latest?.revision).toBe(3);
  });

  it('persists floorShortfallCause from the diagnostic reasonCode (squeeze case)', () => {
    // Prod squeeze repro: the hour's own share is what binds, and the planner
    // resolves
    // `limited_by_daily_budget` as the statusDetail because the floor only
    // fits with the per-bucket cap lifted. The recorder must persist
    // `floorShortfallCause: 'budget'` so the hero copy routes the recourse
    // to `Open Budget`, not `Adjust device`.
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'at_risk' },
      reasonCode: 'limited_by_daily_budget',
      horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1)], {
        status: 'at_risk',
        statusDetail: 'limited_by_daily_budget',
        plannedUsefulEnergyKWh: 1,
        unplannedUsefulEnergyKWh: 0.5,
      }),
    })], HOUR_MS);
    recorder.flushIfDirty();

    const plan = saved()!.plansByDeviceId.dev;
    expect(plan.latest?.floorShortfallCause).toBe('budget');
    expect(plan.latest?.planStatus).toBe('at_risk');
  });

  // Producer-resolved flat display fields (`rateMean` / `speedMode`) replace the
  // settings-UI `resolveKwhPerUnitDisplayRate` / `resolveSpeedModeLabel` helpers
  // (`feedback_layering_resolution_in_producer`). This table asserts the persisted
  // enum/rate matches what those helpers produced for every source case. Only the
  // enum is persisted — the "Auto" / "Learning…" copy stays in the UI per
  // `feedback_ui_text_shared_with_logs`.
  describe('persists flat rateMean + speedMode resolved from the diagnostic source', () => {
    const cases: ReadonlyArray<{
      name: string;
      objectiveKind: 'temperature' | 'ev_soc';
      source: 'learned' | 'bootstrap' | null;
      kWhPerUnitBanded: number | null;
      expectedRateMean: number | undefined;
      expectedSpeedMode: 'auto' | 'learning' | undefined;
    }> = [
      {
        name: 'learned thermal → auto + learned mean',
        objectiveKind: 'temperature',
        source: 'learned',
        kWhPerUnitBanded: 1.5,
        expectedRateMean: 1.5,
        expectedSpeedMode: 'auto',
      },
      {
        name: 'learned EV → auto + learned per-percent mean',
        objectiveKind: 'ev_soc',
        source: 'learned',
        kWhPerUnitBanded: 0.18,
        expectedRateMean: 0.18,
        expectedSpeedMode: 'auto',
      },
      {
        name: 'bootstrap EV → learning + bootstrap constant',
        objectiveKind: 'ev_soc',
        source: 'bootstrap',
        // The diagnostic carries the bootstrap constant on kWhPerUnitBanded.
        kWhPerUnitBanded: 0.15,
        expectedRateMean: 0.15,
        expectedSpeedMode: 'learning',
      },
    ];

    for (const tc of cases) {
      it(tc.name, () => {
        const { deps, saved } = buildPersistDeps();
        const recorder = new DeferredObjectiveActivePlanRecorder(deps);

        recorder.observe([makeDiag({
          deviceId: 'dev',
          deadlineAtMs: 6 * HOUR_MS,
          objectiveKind: tc.objectiveKind,
          ...(tc.objectiveKind === 'ev_soc'
            ? { targetTemperatureC: null, currentTemperatureC: null, targetPercent: 80, currentPercent: 40 }
            : {}),
          kwhPerUnitSource: tc.source,
          kWhPerUnitBanded: tc.kWhPerUnitBanded,
        })], HOUR_MS);
        recorder.flushIfDirty();

        const latest = saved()!.plansByDeviceId.dev.latest;
        expect(latest?.rateMean).toBe(tc.expectedRateMean);
        expect(latest?.speedMode).toBe(tc.expectedSpeedMode);
      });
    }

    it('omits both fields when the source short-circuited (target already met)', () => {
      // Satisfied diagnostic: no source consulted → both fields suppressed so
      // legacy/byte-stable revisions and the UI fall back to the learned-profile
      // mean (rateMean) and `auto` (speedMode).
      const { deps, saved } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);

      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        kwhPerUnitSource: null,
        trajectory: { kind: 'resolved', status: 'satisfied' },
        reasonCode: 'energy_already_met',
        energyNeededKWh: 0,
        horizonPlan: makeHorizon([], {
          status: 'satisfied',
          statusDetail: 'energy_already_met',
          energyNeededKWh: 0,
          plannedUsefulEnergyKWh: 0,
        }),
      })], HOUR_MS);
      recorder.flushIfDirty();

      const latest = saved()!.plansByDeviceId.dev.latest;
      expect(latest?.rateMean).toBeUndefined();
      expect(latest?.speedMode).toBeUndefined();
    });
  });

  it('omits floorShortfallCause when no shortfall is in play (byte-stable on healthy plans)', () => {
    // Steady on-track plan with `planned_with_margin` resolves to
    // `floorShortfallCause: 'none'` in the helper, which the recorder
    // suppresses so legacy plans without the field stay byte-stable across
    // revisions.
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.flushIfDirty();

    expect(saved()!.plansByDeviceId.dev.latest?.floorShortfallCause).toBeUndefined();
  });

  it('emits a schedule_revised revision when floorShortfallCause flips within the same charging hours', () => {
    // Same set of charging hours but the floor cause shifted from
    // `feasible_above_floor` (step-power undercount) to
    // `limited_by_daily_budget` (per-bucket squeeze). The hero recourse
    // routing depends on the cause — without re-persisting, the UI would
    // keep pointing at the device-side `Adjust device` button while the
    // honest verdict is `Open Budget`.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    const sharedPlan = makeHorizon([
      makeBucket(2 * HOUR_MS, 1.5),
      makeBucket(3 * HOUR_MS, 1.5),
      makeBucket(4 * HOUR_MS, 1.5),
    ]);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'at_risk' },
      reasonCode: 'feasible_above_floor',
      horizonPlan: { ...sharedPlan, status: 'at_risk', statusDetail: 'feasible_above_floor' },
    })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.latest?.floorShortfallCause).toBe('step_power');

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      trajectory: { kind: 'resolved', status: 'at_risk' },
      reasonCode: 'limited_by_daily_budget',
      horizonPlan: { ...sharedPlan, status: 'at_risk', statusDetail: 'limited_by_daily_budget' },
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('schedule_revised');
    expect(plan?.latest?.revision).toBe(2);
    expect(plan?.latest?.floorShortfallCause).toBe('budget');
  });

  it('writes a schedule_revised revision when source flips learned→bootstrap even with identical hours', () => {
    // Regression for PR #708 review: if the profile is pruned (or the device
    // is removed/re-added) and the bucket allocation happens to be
    // byte-identical across the source flip, the recorder must still write a
    // revision so persisted `kwhPerUnitSource` does not stay stale at
    // 'learned' while the planner is using bootstrap. Since the price
    // horizon is unchanged (identical buckets), the reason is
    // `schedule_revised` — not `prices_revised`, which would imply a
    // publication event.
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    const sharedPlan = makeHorizon([
      makeBucket(2 * HOUR_MS, 1.5),
      makeBucket(3 * HOUR_MS, 1.5),
      makeBucket(4 * HOUR_MS, 1.5),
    ]);
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      kwhPerUnitSource: 'learned',
      horizonPlan: sharedPlan,
    })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.latest?.kwhPerUnitSource).toBe('learned');

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      kwhPerUnitSource: 'bootstrap',
      horizonPlan: sharedPlan,
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('schedule_revised');
    expect(plan?.latest?.kwhPerUnitSource).toBe('bootstrap');
    expect(plan?.latest?.revision).toBe(2);
  });

  it('drops the record once the deadline passes', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    recorder.observe([], 7 * HOUR_MS);
    recorder.flushIfDirty();

    expect(saved()!.plansByDeviceId.dev).toBeUndefined();
  });

  it('keeps the record across a single empty diagnostic cycle (transient SDK miss)', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    // One empty cycle simulates a transient Homey settings read returning empty.
    recorder.observe([], HOUR_MS + 60 * 1000);

    expect(planOf(recorder, 'dev')).toBeDefined();
  });

  it('drops the record once the abandon-grace window elapses without the diagnostic', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 10 * HOUR_MS })], HOUR_MS);
    // 1h ABANDON_GRACE_MS — at exactly 1h after last seen, drop fires.
    recorder.observe([], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    recorder.flushIfDirty();

    expect(saved()!.plansByDeviceId.dev).toBeUndefined();
  });

  it('clearForDevice removes the record (clear_deadline flow card)', () => {
    const { deps, saved } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.markPending(buildSeed(), 0);
    recorder.clearForDevice('dev');
    recorder.flushIfDirty();

    expect(saved()!.plansByDeviceId.dev).toBeUndefined();
  });

  it('starts a new pending plan when markPending receives a different target for an already committed plan', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // 1. Establish an active plan for target 65 °C.
    recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.latest?.reason).toBe('flow_card');

    // 2. User edits the target via the flow card. A committed plan is not
    // revised in place; the old active record is abandoned and replaced by a
    // fresh pending entry for the new objective.
    recorder.markPending(buildSeed({ targetValue: 70 }), 2 * HOUR_MS);

    const pending = planOf(recorder, 'dev');
    expect(pending?.pending).toBe(true);
    expect(pending?.original).toBeNull();
    expect(pending?.latest).toBeNull();
    expect(pending?.targetValue).toBe(70);
    expect(pending?.startedAtMs).toBe(2 * HOUR_MS);

    // 3. The next plan cycle observes a diagnostic with the new target and
    // writes a new first revision, not `objective_changed` revision 2.
    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      targetTemperatureC: 70,
      horizonPlan: makeHorizon([
        makeBucket(2 * HOUR_MS, 2.0),
        makeBucket(3 * HOUR_MS, 2.0),
        makeBucket(4 * HOUR_MS, 2.0),
      ]),
    })], 3 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('prices_arrived');
    expect(plan?.latest?.revision).toBe(1);
    expect(plan?.objectiveSignature).toContain('70');
  });

  it('preserves exact trimmed segment coverage instead of flooring it into an hour', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);
    const hourStart = 2 * HOUR_MS;
    const midHour = hourStart + 23 * 60 * 1000;
    const splitMid = hourStart + 40 * 60 * 1000;

    recorder.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon([
        // Segment 1: trimmed start (mid-hour) up to the planningEndMs split.
        makeBucket(midHour, 0.4, { endMs: splitMid }),
        // Segment 2: post-split, still inside the same hour.
        makeBucket(splitMid, 0.6, { endMs: hourStart + HOUR_MS }),
        // Next full hour, normal start.
        makeBucket(3 * HOUR_MS, 1.5),
      ]),
    })], midHour);

    const plan = planOf(recorder, 'dev');
    expect(scheduleShape(plan?.latest?.hours)).toEqual([
      { startsAtMs: midHour, endsAtMs: splitMid, plannedKWh: 0.4 },
      { startsAtMs: splitMid, endsAtMs: hourStart + HOUR_MS, plannedKWh: 0.6 },
      { startsAtMs: 3 * HOUR_MS, endsAtMs: (3 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
    ]);
  });

  it('survives reload by restoring plans from persisted state', () => {
    const persisted: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        dev: {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'dev',
          deviceName: 'Water Heater',
          objectiveKind: 'temperature',
          targetValue: 65,
          deadlineAtMs: 6 * HOUR_MS,
          startedAtMs: 0,
          pending: false,
          objectiveSignature: '["temperature",65,null,21600000,"soft"]',
          original: legacyRevision({
            revision: 1,
            revisedAtMs: HOUR_MS,
            computedFromPricesUpTo: 5 * HOUR_MS,
            reason: 'flow_card',
            hours: [{ startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 }],
          }),
          latest: legacyRevision({
            revision: 1,
            revisedAtMs: HOUR_MS,
            computedFromPricesUpTo: 5 * HOUR_MS,
            reason: 'flow_card',
            hours: [{ startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 }],
          }),
        },
      },
    };
    const { deps } = buildPersistDeps(persisted);
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);
    expect(recorder.getActivePlansSnapshot().plansByDeviceId.dev?.latest?.revision).toBe(1);
  });

  describe('commitment backfill on legacy persisted plans', () => {
    const legacyHours = [
      { startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
      { startsAtMs: 3 * HOUR_MS, endsAtMs: (3 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
      { startsAtMs: 4 * HOUR_MS, endsAtMs: (4 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
    ];

    const buildLegacyPersisted = (
      overrides: Partial<DeferredObjectiveActivePlansV2['plansByDeviceId'][string]> = {},
    ): DeferredObjectiveActivePlansV2 => ({
      version: 2,
      plansByDeviceId: {
        dev: {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'dev',
          deviceName: 'Water Heater',
          objectiveKind: 'temperature',
          targetValue: 65,
          deadlineAtMs: 6 * HOUR_MS,
          startedAtMs: 0,
          pending: false,
          objectiveSignature: '["temperature",65,null,21600000,"soft"]',
          original: legacyRevision({
            revision: 1,
            revisedAtMs: HOUR_MS,
            computedFromPricesUpTo: 5 * HOUR_MS,
            reason: 'flow_card',
            hours: legacyHours,
          }),
          latest: legacyRevision({
            revision: 1,
            revisedAtMs: HOUR_MS,
            computedFromPricesUpTo: 5 * HOUR_MS,
            reason: 'flow_card',
            hours: legacyHours,
          }),
          ...overrides,
        },
      },
    });

    it('adopts the latest schedule as the committed envelope on a legacy plan', () => {
      // v2.7.3 persisted plans never set `commitment`, so the executor falls
      // back to fresh optimisation every cycle. The recorder must quietly
      // backfill the existing schedule as the committed envelope on the first
      // observe cycle after upgrade.
      const persisted = buildLegacyPersisted();
      const { deps } = buildPersistDeps(persisted);
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);

      const observeAtMs = 2 * HOUR_MS;
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], observeAtMs);

      const plan = planOf(recorder, 'dev');
      expect(plan?.commitment).toEqual({
        committedAtMs: observeAtMs,
        hours: legacyHours,
      });
    });

    it('skips backfill when the legacy plan is pending', () => {
      // Pending plans have no committed allocation yet; the next observe
      // cycle should write the first revision via `writeFirstRevision`,
      // which already sets `commitment`. Backfill must not run.
      const persisted = buildLegacyPersisted({
        pending: true,
        original: null,
        latest: null,
      });
      const { deps } = buildPersistDeps(persisted);
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);

      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

      const plan = planOf(recorder, 'dev');
      // The pending plan should transition into a fresh first revision
      // (which sets commitment via writeFirstRevision), not via the
      // legacy-backfill path. The committedAtMs therefore matches the
      // observe timestamp regardless; the test below pins the contract.
      expect(plan?.pending).toBe(false);
      expect(plan?.commitment?.committedAtMs).toBe(2 * HOUR_MS + SETTLE_OFFSET_MS);
      expect(plan?.original?.revision).toBe(1);
    });

    it('does not backfill commitment from an empty latest, but writes one when the next revision picks up live hours', () => {
      // The backfill path explicitly skips empty `latest.hours` — a legacy
      // plan with no allocation can't seed a meaningful committed envelope.
      // After the expansion-extends-commitment change, the next revision
      // write path is what lays down the commitment whenever the live
      // diagnostic carries hours the previous revision did not — same
      // mechanism that handles the satisfied-then-drift case on fresh
      // plans. So a legacy plan whose latest was empty gets a fresh
      // commitment from the first observe cycle that actually allocates.
      const persisted = buildLegacyPersisted({
        original: legacyRevision({
          revision: 1,
          revisedAtMs: HOUR_MS,
          computedFromPricesUpTo: 5 * HOUR_MS,
          reason: 'flow_card',
          hours: [],
        }),
        latest: legacyRevision({
          revision: 1,
          revisedAtMs: HOUR_MS,
          computedFromPricesUpTo: 5 * HOUR_MS,
          reason: 'flow_card',
          hours: [],
        }),
      });
      const { deps } = buildPersistDeps(persisted);
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);

      const diag = makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS });
      recorder.observe([diag], 2 * HOUR_MS + SETTLE_OFFSET_MS);

      const plan = planOf(recorder, 'dev');
      // Commitment hours come from the live diagnostic (the default 3-bucket
      // horizon), committedAtMs is the observe timestamp.
      expect(plan?.commitment?.hours.map((h) => h.startsAtMs)).toEqual([
        2 * HOUR_MS, 3 * HOUR_MS, 4 * HOUR_MS,
      ]);
      expect(plan?.commitment?.committedAtMs).toBe(2 * HOUR_MS + SETTLE_OFFSET_MS);
    });

    it('writes a fresh commitment when the persisted signature mismatches the current diagnostic', () => {
      // Legacy plan was persisted for target 65C, but the user changed the
      // objective to 70C before the upgrade was observed. The persisted
      // `latest.hours` reflect the OLD target — backfilling would commit the
      // executor to hours for an objective the user no longer wants. The recorder
      // must instead write a fresh revision and commit that newly solved schedule.
      const persisted = buildLegacyPersisted();
      const { deps } = buildPersistDeps(persisted);
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);

      // Diagnostic resolves a different signature (70C vs persisted 65C).
      const diag = makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 6 * HOUR_MS,
        targetTemperatureC: 70,
      });
      recorder.observe([diag], 2 * HOUR_MS + SETTLE_OFFSET_MS);

      const plan = planOf(recorder, 'dev');
      expect(plan?.latest?.reason).toBe('objective_changed');
      expect(plan?.commitment).toEqual({
        committedAtMs: 2 * HOUR_MS + SETTLE_OFFSET_MS,
        hours: plan?.latest?.hours,
      });
    });

    it('does not rewrite commitment once one is present', () => {
      // Once `commitment` is set (either by `writeFirstRevision` on new
      // plans or by an earlier backfill), subsequent cycles must leave it
      // alone — the committed envelope is the stable schedule, not a
      // recomputed snapshot.
      const existingCommitment = {
        committedAtMs: HOUR_MS,
        hours: legacyHours,
      };
      const persisted = buildLegacyPersisted({ commitment: existingCommitment });
      const { deps } = buildPersistDeps(persisted);
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);

      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS })], 5 * HOUR_MS + SETTLE_OFFSET_MS);

      const plan = planOf(recorder, 'dev');
      expect(plan?.commitment).toEqual(existingCommitment);
    });
  });

  describe('normalizeDeferredObjectiveActivePlans (persisted-plan round trip)', () => {
    const baseRevision = {
      revision: 1,
      revisedAtMs: HOUR_MS,
      computedFromPricesUpTo: 6 * HOUR_MS,
      hours: [{ startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 }],
      energyNeededKWh: 1.5,
      planStatus: 'on_track' as const,
    };
    const basePlan = (
      revisionOverrides: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'dev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 60,
      deadlineAtMs: 6 * HOUR_MS,
      startedAtMs: HOUR_MS,
      pending: false,
      objectiveSignature: 'sig',
      original: { ...baseRevision, reason: 'flow_card', ...revisionOverrides },
      latest: { ...baseRevision, reason: 'flow_card', ...revisionOverrides },
    });

    it.each([
      [{ breaksAvoided: 2, extraCost: -0.4, priceUnit: 'kr' }, true],
      [{ breaksAvoided: 0, extraCost: 0, priceUnit: 'kr' }, false],
      [{ breaksAvoided: 1, extraCost: Number.NaN, priceUnit: 'kr' }, false],
      [{ breaksAvoided: 1, extraCost: 0, priceUnit: 42 }, false],
    ])('normalizes continuity cost independently of the commitment (%j)', (chargingContinuity, valid) => {
      const restored = normalizeDeferredObjectiveActivePlans({
        version: 1, plansByDeviceId: { dev: basePlan({ chargingContinuity }) },
      }).plansByDeviceId.dev;
      expect(restored?.original?.hours).toEqual(baseRevision.hours);
      expect(restored?.original?.chargingContinuity).toEqual(valid ? chargingContinuity : undefined);
      expect(restored?.latest?.chargingContinuity).toEqual(valid ? chargingContinuity : undefined);
    });

    it('requires new evidence before publishing provisional idle after restart', () => {
      const plan = {
        ...basePlan(),
        objectiveKind: 'energy',
        liveCompletion: { kind: 'device_idle' },
      };
      const restored = normalizeDeferredObjectiveActivePlans({ version: 1, plansByDeviceId: { dev: plan } });
      expect(restored.plansByDeviceId.dev?.liveCompletion).toEqual({ kind: 'unmet', status: 'at_risk' });
      expect(restored.plansByDeviceId.dev?.latest?.hours).toEqual(baseRevision.hours);
    });

    it.each([true, false, 'true', 1, null])('resolves continuity intent independently of the booking (%s)', (marker) => {
      const hours = [{ ...baseRevision.hours[0], keepCharging: marker }];
      const normalized = normalizeDeferredObjectiveActivePlans({
        version: 1,
        plansByDeviceId: { dev: {
          ...basePlan({ hours }),
          commitment: { committedAtMs: HOUR_MS, hours },
        } },
      });
      const plan = normalized.plansByDeviceId.dev;
      expect(plan).toBeDefined();
      expect(plan?.latest?.hours[0]?.plannedKWh).toBe(1.5);
      expect(plan?.original?.hours[0]?.keepCharging).toBe(marker === true ? true : undefined);
      expect(plan?.latest?.hours[0]?.keepCharging).toBe(marker === true ? true : undefined);
      expect(plan?.commitment?.hours[0]?.keepCharging).toBe(marker === true ? true : undefined);
    });

    it.each([true, false, undefined])('accepts the persisted budget contribution flag %s', (flag) => {
      const normalized = normalizeDeferredObjectiveActivePlans({
        version: 1,
        plansByDeviceId: { dev: basePlan({ budgetContributedToShortfall: flag }) },
      });
      expect(normalized.plansByDeviceId.dev?.latest?.budgetContributedToShortfall).toBe(flag);
      expect(normalized.plansByDeviceId.dev).toBeDefined();
    });

    it('rejects a malformed budget contribution flag', () => {
      const normalized = normalizeDeferredObjectiveActivePlans({
        version: 1,
        plansByDeviceId: { dev: basePlan({ budgetContributedToShortfall: 'true' }) },
      });
      expect(normalized.plansByDeviceId.dev).toBeUndefined();
    });

    it('preserves a rate_refined revision through the validator', () => {
      // Regression: previously the VALID_REASONS allowlist omitted 'rate_refined',
      // so any persisted plan whose latest revision had been bootstrap→learned
      // refined was silently discarded on app restart.
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ reason: 'rate_refined', kwhPerUnitSource: 'learned' }),
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev?.latest?.reason).toBe('rate_refined');
      expect(normalized.plansByDeviceId.dev?.latest?.kwhPerUnitSource).toBe('learned');
    });

    it('reads a plan stored before `targetValue` from its kind\'s own target column, once', () => {
      const { targetValue: _targetValue, ...legacyEv } = basePlan();
      const legacyHeater = {
        ...legacyEv,
        deviceId: 'heater',
        objectiveKind: 'temperature',
        targetTemperatureC: 65,
        targetPercent: null,
      };
      const normalized = normalizeDeferredObjectiveActivePlans({
        version: 1,
        plansByDeviceId: {
          dev: { ...legacyEv, targetTemperatureC: null, targetPercent: 60 },
          heater: legacyHeater,
          // No readable target: nothing to plan toward, dropped.
          broken: { ...legacyEv, deviceId: 'broken', targetTemperatureC: null, targetPercent: null },
        },
      });
      expect(normalized.plansByDeviceId.dev?.targetValue).toBe(60);
      expect(normalized.plansByDeviceId.heater?.targetValue).toBe(65);
      expect(normalized.plansByDeviceId.heater).not.toHaveProperty('targetTemperatureC');
      expect(normalized.plansByDeviceId.heater).not.toHaveProperty('targetPercent');
      expect(normalized.plansByDeviceId.broken).toBeUndefined();
    });

    it('accepts a persisted plan with a non-empty revision history', () => {
      const historyEntry = {
        ...baseRevision,
        revision: 2,
        revisedAtMs: 2 * HOUR_MS,
        reason: 'schedule_revised',
      };
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: { ...basePlan({ revision: 3, reason: 'schedule_revised' }), history: [historyEntry] },
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev?.history).toHaveLength(1);
      expect(normalized.plansByDeviceId.dev?.history?.[0]?.revision).toBe(2);
    });

    it('accepts legacy persisted plans without a history field (treated as absent)', () => {
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ reason: 'flow_card' }), // no `history` key
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev).toBeDefined();
      expect(normalized.plansByDeviceId.dev?.history).toBeUndefined();
    });

    it('rejects a persisted plan whose history contains a malformed revision', () => {
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: {
            ...basePlan({ reason: 'flow_card' }),
            history: [
              { ...baseRevision, reason: 'schedule_revised' }, // valid
              { foo: 'bar' }, // garbage — must drop the whole plan
            ],
          },
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev).toBeUndefined();
    });

    it('preserves a schedule_revised revision through the validator', () => {
      // Regression: the v2.7.3 fix introduced `schedule_revised` as the
      // catch-all reason for internal replans. The persisted-plan validator
      // must accept it; otherwise restarts silently drop revisions that the
      // recorder is now emitting in the most common code path.
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ reason: 'schedule_revised' }),
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev?.latest?.reason).toBe('schedule_revised');
    });

    it('preserves a bootstrap-source revision', () => {
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ reason: 'flow_card', kwhPerUnitSource: 'bootstrap' }),
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev?.latest?.kwhPerUnitSource).toBe('bootstrap');
    });

    it('accepts legacy revisions without a kwhPerUnitSource field', () => {
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ reason: 'prices_revised' }),
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev?.latest?.reason).toBe('prices_revised');
      expect(normalized.plansByDeviceId.dev?.latest?.kwhPerUnitSource).toBeUndefined();
    });

    it('drops plans whose kwhPerUnitSource is present but malformed', () => {
      // Defensive: a corrupt persisted value should not bleed an unknown source
      // value into downstream typed code.
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ reason: 'flow_card', kwhPerUnitSource: 'totally_invalid' }),
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev).toBeUndefined();
    });

    it('round-trips flat rateMean + speedMode on the latest revision', () => {
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ reason: 'rate_refined', kwhPerUnitSource: 'learned', rateMean: 0.22, speedMode: 'auto' }),
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev?.latest?.rateMean).toBe(0.22);
      expect(normalized.plansByDeviceId.dev?.latest?.speedMode).toBe('auto');
    });

    it('accepts legacy revisions without rateMean / speedMode fields', () => {
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ reason: 'flow_card', kwhPerUnitSource: 'learned' }),
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev?.latest?.rateMean).toBeUndefined();
      expect(normalized.plansByDeviceId.dev?.latest?.speedMode).toBeUndefined();
    });

    it('drops plans whose speedMode is present but malformed', () => {
      // A tampered enum must not reach the hero meta line's label map (where an
      // unknown key would render `undefined`).
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ reason: 'flow_card', kwhPerUnitSource: 'learned', speedMode: 'turbo' }),
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev).toBeUndefined();
    });

    it('drops plans whose rateMean is non-numeric garbage', () => {
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ reason: 'flow_card', kwhPerUnitSource: 'learned', rateMean: 'fast' }),
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev).toBeUndefined();
    });

    it.each([0, -0.1])('drops plans whose rateMean is non-positive (%p)', (rateMean) => {
      // The recorder only ever persists a finite POSITIVE rate (`resolveRateMean`
      // returns null and the field is omitted otherwise). A 0 / negative rate is
      // meaningless and would render garbage in the plan-inputs row, so the
      // validator must reject the whole plan rather than keep it.
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ reason: 'flow_card', kwhPerUnitSource: 'learned', rateMean }),
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev).toBeUndefined();
    });

    it('drops plans carrying speedMode without kwhPerUnitSource', () => {
      // The recorder only writes `speedMode` alongside `kwhPerUnitSource` (both
      // gated on `source !== null`). A payload with `speedMode` but no source
      // was never produced by this app — treat it as tampered.
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ reason: 'flow_card', speedMode: 'auto' }),
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev).toBeUndefined();
    });

    it('drops plans carrying rateMean without kwhPerUnitSource', () => {
      // `resolveRateMean` returns null (field omitted) whenever the source
      // short-circuited, so a persisted `rateMean` always travels with its
      // resolving source. Reject the inconsistent shape.
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ reason: 'flow_card', rateMean: 0.22 }),
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev).toBeUndefined();
    });

    it('round-trips initialPlanningSpeedKw + initialEstimatedDurationText on the plan', () => {
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: {
            ...basePlan({ reason: 'flow_card' }),
            initialPlanningSpeedKw: 1.5,
            initialEstimatedDurationText: '3h',
          },
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev?.initialPlanningSpeedKw).toBe(1.5);
      expect(normalized.plansByDeviceId.dev?.initialEstimatedDurationText).toBe('3h');
    });

    it('round-trips a committed schedule on the plan', () => {
      const commitment = {
        committedAtMs: HOUR_MS,
        hours: [
          { startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
          { startsAtMs: 3 * HOUR_MS, endsAtMs: (3 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 },
        ],
      };
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: {
            ...basePlan({ reason: 'flow_card' }),
            commitment,
          },
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev?.commitment).toEqual(commitment);
    });

    it('round-trips priority-allocation power and context signatures', () => {
      const hours = [{ startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5, plannedAdmissionPowerKw: 2 }];
      const reservationSegments = [{
        startMs: 2 * HOUR_MS + 30 * 60 * 1000,
        endMs: 3 * HOUR_MS + 30 * 60 * 1000,
        plannedKWh: 1.5,
        plannedAdmissionPowerKw: 2,
      }];
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: {
            ...basePlan({
              hours,
              reservationSegments,
              allocationContextSignature: 'priority-context',
            }),
            commitment: { committedAtMs: HOUR_MS, hours },
          },
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev?.latest).toMatchObject({
        allocationContextSignature: 'priority-context',
        hours,
        reservationSegments,
      });
      expect(normalized.plansByDeviceId.dev?.commitment?.hours).toEqual(hours);
    });

    it.each([
      ['non-positive admission power', { hours: [{ startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5, plannedAdmissionPowerKw: 0 }] }],
      ['an empty allocation context', { allocationContextSignature: '' }],
      ['an inverted reservation segment', {
        reservationSegments: [{
          startMs: 3 * HOUR_MS,
          endMs: 2 * HOUR_MS,
          plannedKWh: 1,
          plannedAdmissionPowerKw: 1,
        }],
      }],
      ['an empty reservation source bucket id', {
        reservationSegments: [{
          startMs: 2 * HOUR_MS,
          endMs: 3 * HOUR_MS,
          plannedKWh: 1,
          plannedAdmissionPowerKw: 1,
          sourceBucketId: '',
        }],
      }],
    ])('drops a persisted plan with %s', (_label, revisionOverrides) => {
      const persisted = {
        version: 1,
        plansByDeviceId: { dev: basePlan(revisionOverrides) },
      };
      expect(normalizeDeferredObjectiveActivePlans(persisted).plansByDeviceId.dev).toBeUndefined();
    });

    it.each([0, -1, 1.5, Number.POSITIVE_INFINITY, '2', null])(
      'rejects a revision with invalid allocation rank %s', (allocationRank) => {
        const normalized = normalizeDeferredObjectiveActivePlans({
          version: 2, plansByDeviceId: { dev: basePlan({ allocationRank }) },
        });
        expect(normalized.plansByDeviceId.dev).toBeUndefined();
      },
    );

    it.each([1, 47, undefined])('restores the recorded allocation rank %s', (allocationRank) => {
      const normalized = normalizeDeferredObjectiveActivePlans({
        version: 2, plansByDeviceId: { dev: basePlan(allocationRank === undefined ? {} : { allocationRank }) },
      });
      const latest = normalized.plansByDeviceId.dev?.latest;
      expect(latest).toMatchObject({ revision: 1 });
      expect(latest?.allocationRank).toBe(allocationRank);
    });

    it('keeps a persisted plan carrying a stray legacy `devicePriority`', () => {
      // `devicePriority` was dropped from the revision contract once ordering
      // moved to the live mode catalog; nothing writes or reads it. A plan
      // persisted by an older build still carries it, and the junk value can no
      // longer reach a comparison — so the seam must ACCEPT the plan rather
      // than drop it, which would lose a live commitment over a field nothing
      // consults. It is stripped on the way in rather than left to ride along:
      // the recorder resubmits what it loaded, so an unvalidated legacy value
      // would otherwise be written back out on every dirty flush.
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: basePlan({ devicePriority: Number.POSITIVE_INFINITY } as never),
        },
      };
      const plan = normalizeDeferredObjectiveActivePlans(persisted).plansByDeviceId.dev;
      expect(plan).toBeDefined();
      expect(plan?.latest).not.toHaveProperty('devicePriority');
      // Every contract field still resolves; the stray key changed nothing.
      expect(plan?.latest?.revision).toBe(1);
      expect(plan?.latest?.planStatus).toBe('on_track');
      expect(plan?.latest?.energyNeededKWh).toBeCloseTo(1.5);
    });

    // v3.9.3 wrote `objective_delivery_restricted` whenever PELS's own limiting
    // held a task's device back, and earlier builds wrote `objective_device_left_off`
    // while "Leave off until turned on again" held it. Both codes are retired: the
    // plan must load with its commitment, report its committed verdict, and never
    // write the code back.
    it.each([
      'objective_delivery_restricted', 'objective_device_left_off',
    ])('loads a plan carrying the retired `%s` without it', (retiredCode) => {
      const persisted = {
        version: 1,
        plansByDeviceId: { dev: { ...basePlan(), diagnosticReasonCode: retiredCode } },
      };
      const plan = normalizeDeferredObjectiveActivePlans(persisted).plansByDeviceId.dev;
      expect(plan).toBeDefined();
      expect(plan).not.toHaveProperty('diagnosticReasonCode');
      expect(plan?.latest?.planStatus).toBe('on_track');
      expect(plan && effectivePlanStatusOf(plan)).toBe('on_track');

      // The next diagnostic writes the live cause, if any, and never the retired one.
      const recorder = new DeferredObjectiveActivePlanRecorder({
        load: () => normalizeDeferredObjectiveActivePlans(persisted),
        save: () => undefined,
      });
      recorder.observe([makeDiag({
        deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS,
        horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5)]),
      })], 1.5 * HOUR_MS);
      expect(recorder.getActivePlansSnapshot()?.plansByDeviceId.dev?.diagnosticReasonCode).toBeUndefined();
    });

    it('drops a committed plan without a latest revision', () => {
      // Runtime consumers read committed active plans through a coherent accessor:
      // `commitment` is the execution envelope, while `latest` carries the
      // status/fresh hour metadata. A persisted shape with only the commitment
      // would force every consumer to invent its own fallback, so reject it at
      // the persistence boundary instead.
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: {
            ...basePlan({ reason: 'flow_card' }),
            commitment: {
              committedAtMs: HOUR_MS,
              hours: [{ startsAtMs: 2 * HOUR_MS, endsAtMs: (2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5 }],
            },
            latest: null,
          },
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev).toBeUndefined();
    });

    it('drops a plan whose initialPlanningSpeedKw is non-positive', () => {
      const persisted = {
        version: 1,
        plansByDeviceId: {
          dev: {
            ...basePlan({ reason: 'flow_card' }),
            initialPlanningSpeedKw: 0,
          },
        },
      };
      const normalized = normalizeDeferredObjectiveActivePlans(persisted);
      expect(normalized.plansByDeviceId.dev).toBeUndefined();
    });

    // v2.9.0 closeout hardening — the persistence boundary previously
    // accepted unknown `planStatus` strings, NaN energy figures, negative
    // bucket counts, and unknown `displayConfidence` bands. Each scenario
    // below is a payload a tampered settings dump (hand-edit, downgrade,
    // version-drift across an aborted upgrade) could produce; the validator
    // must drop the offending plan rather than smuggle garbage to the hero/
    // chip.
    describe('v2.9 field hardening', () => {
      it('drops a plan whose revision planStatus is an unknown string', () => {
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: basePlan({ reason: 'flow_card', planStatus: 'bogus_status' }),
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev).toBeUndefined();
      });

      it('drops a plan whose revision is missing planStatus entirely', () => {
        const { planStatus: _omitStatus, ...revisionWithoutStatus } = {
          ...baseRevision,
          reason: 'flow_card' as const,
        };
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: {
              ...basePlan(),
              latest: revisionWithoutStatus,
              original: revisionWithoutStatus,
            },
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev).toBeUndefined();
      });

      it('drops a plan whose revision energyNeededKWh is NaN', () => {
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: basePlan({ reason: 'flow_card', energyNeededKWh: Number.NaN }),
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev).toBeUndefined();
      });

      it('drops a plan whose revision is missing energyNeededKWh entirely', () => {
        const { energyNeededKWh: _omitEnergy, ...revisionWithoutEnergy } = {
          ...baseRevision,
          reason: 'flow_card' as const,
        };
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: {
              ...basePlan(),
              latest: revisionWithoutEnergy,
              original: revisionWithoutEnergy,
            },
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev).toBeUndefined();
      });

      it('drops a plan whose revision energyExpectedKWh is negative', () => {
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: basePlan({ reason: 'flow_card', energyExpectedKWh: -0.1 }),
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev).toBeUndefined();
      });

      it('drops a plan whose revision energyExpectedKWh is NaN', () => {
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: basePlan({ reason: 'flow_card', energyExpectedKWh: Number.NaN }),
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev).toBeUndefined();
      });

      it('accepts a revision with a valid energyExpectedKWh < energyNeededKWh (range chip)', () => {
        // The recorder writes `energyExpectedKWh` when the mean estimate is
        // smaller than the buffered figure (variance buffer scenarios). Must
        // round-trip cleanly so the UI can render the `expected…planned` range.
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: basePlan({
              reason: 'flow_card',
              energyNeededKWh: 4.5,
              energyExpectedKWh: 3.8,
            }),
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev?.latest?.energyExpectedKWh).toBeCloseTo(3.8);
      });

      it('keeps a legacy payload still carrying the retired dailyBudgetExhaustedBucketCount', () => {
        // The field left the active-plan contract once its producer was
        // removed in v2.23.0. A revision persisted by an older build can still
        // carry it, and nothing reads it — so the seam must load the plan
        // rather than drop a live commitment over an unread key.
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: basePlan({
              reason: 'schedule_revised',
              dailyBudgetExhaustedBucketCount: 3,
            } as never),
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev).toBeDefined();
        expect(normalized.plansByDeviceId.dev?.latest?.planStatus).toBe('on_track');
      });

      it('drops a plan whose provenance displayConfidence is an unknown band', () => {
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: {
              ...basePlan({ reason: 'flow_card' }),
              kwhPerUnitProvenance: {
                source: 'learned',
                kWhPerUnit: 1.5,
                acceptedSamples: 5,
                confidence: 'medium',
                displayConfidence: 'bogus',
                lastAcceptedAtMs: HOUR_MS,
              },
            },
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev).toBeUndefined();
      });

      it('accepts provenance whose displayConfidence is a known band', () => {
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: {
              ...basePlan({ reason: 'flow_card' }),
              kwhPerUnitProvenance: {
                source: 'learned',
                kWhPerUnit: 1.5,
                acceptedSamples: 5,
                confidence: 'medium',
                displayConfidence: 'high',
                lastAcceptedAtMs: HOUR_MS,
              },
            },
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(
          normalized.plansByDeviceId.dev?.kwhPerUnitProvenance?.displayConfidence,
        ).toBe('high');
      });

      it('accepts provenance whose displayConfidence is null (bootstrap path)', () => {
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: {
              ...basePlan({ reason: 'flow_card' }),
              kwhPerUnitProvenance: {
                source: 'bootstrap',
                kWhPerUnit: null,
                acceptedSamples: 0,
                confidence: null,
                displayConfidence: null,
                lastAcceptedAtMs: null,
              },
            },
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(
          normalized.plansByDeviceId.dev?.kwhPerUnitProvenance?.displayConfidence,
        ).toBeNull();
      });

      it('accepts provenance without displayConfidence (legacy v2.9-pre payload)', () => {
        // Migration safety: provenance snapshots written before
        // `displayConfidence` shipped must continue to load — the optional
        // field is absent on the persisted shape, which is the byte-stable
        // pre-v2.9 production write.
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: {
              ...basePlan({ reason: 'flow_card' }),
              kwhPerUnitProvenance: {
                source: 'learned',
                kWhPerUnit: 1.5,
                acceptedSamples: 5,
                confidence: 'medium',
                lastAcceptedAtMs: HOUR_MS,
              },
            },
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev?.kwhPerUnitProvenance).toMatchObject({
          source: 'learned',
          confidence: 'medium',
        });
        expect(
          normalized.plansByDeviceId.dev?.kwhPerUnitProvenance?.displayConfidence,
        ).toBeUndefined();
      });

      it('accepts a revision with a valid floorShortfallCause enum value', () => {
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: basePlan({
              reason: 'schedule_revised',
              planStatus: 'at_risk',
              floorShortfallCause: 'budget',
            }),
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev?.latest?.floorShortfallCause).toBe('budget');
      });

      it('accepts a revision with a forward-compat floorShortfallCause string the consumer does not recognise', () => {
        // Forward-compat: a future PELS version may emit a new cause variant
        // (e.g. `physics_violation`) that the running v2.9.x consumer doesn't
        // recognise. The validator must accept any string so we don't drop
        // the WHOLE persisted plan — which would also drop the revision
        // history (`original`). The consumer in `deadlinePlan.ts` falls back
        // gracefully on unknown values (only branches on the `'budget'`
        // literal; treats everything else as device-side recourse), so a
        // string-typed unknown lands safely.
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: basePlan({
              reason: 'flow_card',
              floorShortfallCause: 'physics_violation',
            }),
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev?.latest?.floorShortfallCause).toBe('physics_violation');
      });

      it('drops a plan whose revision floorShortfallCause is non-string garbage', () => {
        // A genuinely tampered payload that smuggled e.g. `cause: 42` or
        // `cause: null` or `cause: {}` must not survive rehydration —
        // downstream code branches on string equality and would either
        // silently miscompare or throw on a non-string value. Sibling
        // pattern to the `kwhPerUnitSource: 'totally_invalid'` case above
        // for the non-string branch only.
        const buildPersisted = (cause: unknown) => ({
          version: 1,
          plansByDeviceId: {
            dev: basePlan({
              reason: 'flow_card',
              floorShortfallCause: cause,
            }),
          },
        });
        expect(
          normalizeDeferredObjectiveActivePlans(buildPersisted(42)).plansByDeviceId.dev,
        ).toBeUndefined();
        expect(
          normalizeDeferredObjectiveActivePlans(buildPersisted(null)).plansByDeviceId.dev,
        ).toBeUndefined();
        expect(
          normalizeDeferredObjectiveActivePlans(buildPersisted({})).plansByDeviceId.dev,
        ).toBeUndefined();
      });

      it('accepts a revision without floorShortfallCause (legacy v2.9-pre payload)', () => {
        // Migration safety: revisions persisted before this field shipped do
        // not carry it. The consumer falls back to the count-based heuristic
        // when absent — silent acceptance is the byte-stable pre-field shape.
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: basePlan({ reason: 'flow_card' }),
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev?.latest?.floorShortfallCause).toBeUndefined();
      });

      it('accepts a pristine v2.9 production-shape plan (legacy-payload migration anchor)', () => {
        // This pins the exact byte shape the recorder writes today so a future
        // refactor that tightens any field accidentally would surface here.
        // Mirrors `buildRevision` + `resolveProvenance` output for a typical
        // schedule_revised cycle (energyExpectedKWh < energyNeededKWh,
        // displayConfidence set).
        const persisted = {
          version: 1,
          plansByDeviceId: {
            dev: {
              ...basePlan({
                reason: 'schedule_revised',
                energyNeededKWh: 4.5,
                energyExpectedKWh: 3.8,
                kwhPerUnitSource: 'learned',
                planningSpeedKw: 1.5,
                estimatedDurationText: '3h',
              }),
              kwhPerUnitProvenance: {
                source: 'learned',
                kWhPerUnit: 1.5,
                acceptedSamples: 12,
                confidence: 'medium',
                displayConfidence: 'high',
                lastAcceptedAtMs: HOUR_MS - 1000,
              },
              initialPlanningSpeedKw: 1.5,
              initialEstimatedDurationText: '3h',
            },
          },
        };
        const normalized = normalizeDeferredObjectiveActivePlans(persisted);
        expect(normalized.plansByDeviceId.dev).toBeDefined();
        expect(normalized.plansByDeviceId.dev?.latest?.energyNeededKWh).toBe(4.5);
        expect(normalized.plansByDeviceId.dev?.latest?.energyExpectedKWh).toBe(3.8);
        expect(normalized.plansByDeviceId.dev?.latest?.planStatus).toBe('on_track');
        expect(
          normalized.plansByDeviceId.dev?.kwhPerUnitProvenance?.displayConfidence,
        ).toBe('high');
      });

    });
  });

  describe('debug-event lifecycle fields', () => {
    // Plain "task started / replanned" telemetry: a single emitted event must
    // answer "when did this task start, what deadline did the user set, what
    // target" without having to correlate to a downstream
    // `deferred_objective_horizon_planned`. The recorder already holds these
    // values on the persisted plan — this just threads them onto the debug
    // event so log analysis is self-contained.
    let capture: LoggerCapture;
    beforeEach(() => { capture = captureLogger('info', ['deferred_objectives']); });
    afterEach(() => { capture.restore(); });
    const captureEvents = () => {
      const inner = buildPersistDeps();
      return { deps: inner.deps, events: capture.events, saved: inner.saved };
    };

    it('writes startedAtMs, deadlineAtMs, objectiveKind, and target on active_plan_revision_written (first revision)', () => {
      const deadlineAtMs = 6 * HOUR_MS;
      const { deps, events } = captureEvents();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs })], HOUR_MS);

      const written = events.find((e) => e.event === 'active_plan_revision_written');
      expect(written).toBeDefined();
      expect(written).toMatchObject({
        deviceId: 'dev',
        revision: 1,
        startedAtMs: HOUR_MS,
        deadlineAtMs,
        objectiveKind: 'temperature',
        targetTemperatureC: 65,
        targetPercent: null,
      });
    });

    it('writes the same lifecycle fields on a pending event when no horizon plan is available yet', () => {
      const deadlineAtMs = 6 * HOUR_MS;
      const { deps, events } = captureEvents();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);
      const diag = makeDiag({
        deviceId: 'dev', deadlineAtMs,
        horizonPlan: undefined, reasonCode: 'objective_missing_price_horizon',
      });
      recorder.observe([diag], HOUR_MS);

      const pending = events.find((e) => e.event === 'active_plan_revision_pending');
      expect(pending).toMatchObject({
        deviceId: 'dev',
        reason: 'awaiting_horizon_plan',
        startedAtMs: HOUR_MS,
        deadlineAtMs,
        objectiveKind: 'temperature',
        targetTemperatureC: 65,
        targetPercent: null,
      });
    });

    it('preserves startedAtMs across replans (revision > 1)', () => {
      const deadlineAtMs = 6 * HOUR_MS;
      const { deps, events } = captureEvents();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);
      // First cycle at HOUR_MS anchors `startedAtMs` for the run.
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs,
        reasonCode: 'planned_with_margin',
      })], HOUR_MS);
      // Metadata-only drift (matches the recorder's documented
      // `schedule_revised` path): same hours, same horizon end, only the
      // daily-budget signal flips. `startedAtMs` must stay at the original
      // first-observation time, not move to the replan tick.
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs,
        reasonCode: 'limited_by_daily_budget',
        horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 1.5), makeBucket(3 * HOUR_MS, 1.5),
          makeBucket(4 * HOUR_MS, 1.5)], { statusDetail: 'limited_by_daily_budget' }),
      })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

      const writes = events.filter((e) => e.event === 'active_plan_revision_written');
      expect(writes.length).toBeGreaterThanOrEqual(2);
      const replan = writes[writes.length - 1]!;
      expect(replan).toMatchObject({
        startedAtMs: HOUR_MS, // anchored at the first observation, not the replan tick
        deadlineAtMs,
      });
      expect(replan.revision as number).toBeGreaterThan(1);
    });
  });

  describe('end-of-hour (:58) settle gate', () => {
    const MID_HOUR_MS = 30 * 60 * 1000; // :30 — within the hour, before the :58 mark

    it('freezes mid-hour schedule growth, then settles it at :58', () => {
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);

      // Rev 1 (the first revision is immediate, not gated).
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 8 * HOUR_MS })], HOUR_MS);
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(1);

      // A grown schedule observed MID-hour (2:30) must NOT write a revision — we
      // can't know until the hour ends whether the plan needs to change (the
      // device may still climb to deliver). This is the churn we are killing.
      const grown = makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
        makeBucket(5 * HOUR_MS, 1.5),
      ]);
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs: 8 * HOUR_MS, horizonPlan: grown })],
        2 * HOUR_MS + MID_HOUR_MS,
      );
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(1);

      // The SAME grown schedule at :58 settles → revision 2.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs: 8 * HOUR_MS, horizonPlan: grown })],
        2 * HOUR_MS + SETTLE_OFFSET_MS,
      );
      // Settled at :58 → revision advances. (Reason classification —
      // schedule_revised vs prices_revised — is covered by the reason tests.)
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(2);
    });

    it('settles at most once per clock hour (a later :58+ cycle in the same hour is frozen)', () => {
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 8 * HOUR_MS })], HOUR_MS);

      const grow = (n: number): DeferredObjectiveHorizonPlan => makeHorizon(
        Array.from({ length: n }, (_, i) => makeBucket((2 + i) * HOUR_MS, 1.5)),
      );
      // First settle of hour 2 (at :58) → revision 2.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs: 8 * HOUR_MS, horizonPlan: grow(4) })],
        2 * HOUR_MS + SETTLE_OFFSET_MS,
      );
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(2);
      // A further-grown schedule LATER in the same hour (2:59) is frozen.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs: 8 * HOUR_MS, horizonPlan: grow(5) })],
        2 * HOUR_MS + SETTLE_OFFSET_MS + 60_000,
      );
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(2);
      // The next hour's :58 settles again → revision 3.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs: 8 * HOUR_MS, horizonPlan: grow(5) })],
        3 * HOUR_MS + SETTLE_OFFSET_MS,
      );
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(3);
    });

    it('does not bypass the settle gate as a source bucket trims forward', () => {
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);
      const signatureAt = (startMs: number): string => buildTaskAllocationContextSignature({
        rosterSignature: 'stable-priority-prefix',
        higherPriorityReservations: [{
          deviceId: 'higher',
          topologyKey: 'source-hour-2',
          startsAtMs: 2 * HOUR_MS,
          admissionPowerKw: 2,
          plannedKWh: 1,
          exemptFromBudget: false,
          energySegments: [{ startMs, endMs: 3 * HOUR_MS, plannedKWh: 1 }],
        }],
      });
      const firstSignature = signatureAt(2 * HOUR_MS + SETTLE_OFFSET_MS);
      const trimmedSignature = signatureAt(2 * HOUR_MS + SETTLE_OFFSET_MS + 60_000);
      expect(trimmedSignature).toBe(firstSignature);
      const coordinated = (hours: number, allocationContextSignature: string): DeferredObjectiveDiagnostic => makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 8 * HOUR_MS,
        allocationContextSignature,
        replaceCommitment: true,
        horizonPlan: makeHorizon(
          Array.from({ length: hours }, (_, index) => makeBucket((2 + index) * HOUR_MS, 1.5)),
        ),
      });

      recorder.observe([coordinated(3, firstSignature)], HOUR_MS);
      recorder.observe([coordinated(4, firstSignature)], 2 * HOUR_MS + SETTLE_OFFSET_MS);
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(2);

      // Higher-task delivery can move the live residual again at :59, but the
      // structural priority prefix is unchanged and the :58 write already
      // consumed this hour's settle slot.
      recorder.observe(
        [coordinated(5, trimmedSignature)],
        2 * HOUR_MS + SETTLE_OFFSET_MS + 60_000,
      );
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(2);
    });

    it('revises a user objective edit immediately, even mid-hour (bypasses the gate)', () => {
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 8 * HOUR_MS })], HOUR_MS);

      // A target edit (65 → 70) observed mid-hour (2:30) must revise NOW — an
      // external user change is not churn and should not wait for :58.
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 8 * HOUR_MS,
        targetTemperatureC: 70,
        horizonPlan: makeHorizon([makeBucket(2 * HOUR_MS, 2), makeBucket(3 * HOUR_MS, 2)]),
      })], 2 * HOUR_MS + MID_HOUR_MS);

      const plan = planOf(recorder, 'dev');
      expect(plan?.latest?.revision).toBe(2);
      expect(plan?.latest?.reason).toBe('objective_changed');
    });

    it('never settles from a frozen-served diagnostic — the same plan settles once served fresh', () => {
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 8 * HOUR_MS })], HOUR_MS);
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(1);

      // A grown schedule at :58 — exactly the shape that settles — but served
      // FROZEN (allocator skipped: transient price-horizon gap, or a live
      // step-ladder gap). Its representative statusDetail and stamp-less
      // rebuilt hours must never overwrite the authoritative revision, so the
      // recorder must not settle from it regardless of what drifted.
      const grown = makeHorizon([
        makeBucket(2 * HOUR_MS, 1.5),
        makeBucket(3 * HOUR_MS, 1.5),
        makeBucket(4 * HOUR_MS, 1.5),
        makeBucket(5 * HOUR_MS, 1.5),
      ]);
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 8 * HOUR_MS,
        horizonPlan: { ...grown, frozenRead: true },
      })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(1);

      // The identical plan served FRESH later in the same :58 window settles —
      // proving the gate discriminates on `frozenRead`, and that the frozen
      // no-op did not consume the hour's settle slot.
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 8 * HOUR_MS,
        horizonPlan: grown,
      })], 2 * HOUR_MS + SETTLE_OFFSET_MS + 30_000);
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(2);
    });

    it('a no-op :58 cycle does not consume the hour slot — a real change later in the window still lands', () => {
      const { deps } = buildPersistDeps();
      const recorder = new DeferredObjectiveActivePlanRecorder(deps);
      recorder.observe([makeDiag({ deviceId: 'dev', deadlineAtMs: 8 * HOUR_MS })], HOUR_MS);
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(1);

      // First :58 cycle of hour 2: identical hours → nothing written → the hour's
      // settle slot must NOT be consumed.
      recorder.observe(
        [makeDiag({ deviceId: 'dev', deadlineAtMs: 8 * HOUR_MS })],
        2 * HOUR_MS + SETTLE_OFFSET_MS,
      );
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(1);

      // Later in the SAME :58 window, a real schedule growth still settles
      // (it wasn't starved by the earlier no-op).
      recorder.observe([makeDiag({
        deviceId: 'dev',
        deadlineAtMs: 8 * HOUR_MS,
        horizonPlan: makeHorizon([
          makeBucket(2 * HOUR_MS, 1.5),
          makeBucket(3 * HOUR_MS, 1.5),
          makeBucket(4 * HOUR_MS, 1.5),
          makeBucket(5 * HOUR_MS, 1.5),
        ]),
      })], 2 * HOUR_MS + SETTLE_OFFSET_MS + 30_000);
      expect(planOf(recorder, 'dev')?.latest?.revision).toBe(2);
    });
  });
});

describe('measured_deviation (learned energy-rate drift)', () => {
  // Same schedule both cycles so only the learned rate changes — isolates the
  // measured_deviation trigger from schedule/source/metadata reasons.
  const steadySchedule = () => makeHorizon([
    makeBucket(2 * HOUR_MS, 1.5),
    makeBucket(3 * HOUR_MS, 1.5),
    makeBucket(4 * HOUR_MS, 1.5),
  ]);

  it('freezes the committed learned rate and emits measured_deviation when it drifts past 15%', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, kwhPerUnitSource: 'learned', kwhPerUnitLearnedMean: 1.5,
    })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.initialKwhPerUnit).toBe(1.5);

    // 1.5 → 1.0 kWh/°C is a 33% drift on an unchanged schedule.
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, kwhPerUnitSource: 'learned', kwhPerUnitLearnedMean: 1.0,
      horizonPlan: steadySchedule(),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    const plan = planOf(recorder, 'dev');
    expect(plan?.latest?.reason).toBe('measured_deviation');
    expect(plan?.latest?.revision).toBe(2);
    // Re-baselined to the live rate so a sustained drift reports once.
    expect(plan?.initialKwhPerUnit).toBe(1.0);
  });

  it('debounces a sustained drift — no second measured_deviation at the same rate', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, kwhPerUnitSource: 'learned', kwhPerUnitLearnedMean: 1.5,
    })], HOUR_MS);
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, kwhPerUnitSource: 'learned', kwhPerUnitLearnedMean: 1.0,
      horizonPlan: steadySchedule(),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    expect(planOf(recorder, 'dev')?.latest?.revision).toBe(2);

    // Same 1.0 rate again — within threshold of the re-baselined 1.0, no new revision.
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, kwhPerUnitSource: 'learned', kwhPerUnitLearnedMean: 1.0,
      horizonPlan: steadySchedule(),
    })], 3 * HOUR_MS + SETTLE_OFFSET_MS);
    expect(planOf(recorder, 'dev')?.latest?.revision).toBe(2);
  });

  it('does not emit measured_deviation for a bootstrap rate (no learned reading)', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, kwhPerUnitSource: 'learned', kwhPerUnitLearnedMean: 1.5,
    })], HOUR_MS);
    // Source regresses to bootstrap with a wildly different rate — a source
    // change owns the revision; the deviation detector must stay out of it.
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, kwhPerUnitSource: 'bootstrap', kwhPerUnitLearnedMean: null,
      horizonPlan: steadySchedule(),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);

    expect(planOf(recorder, 'dev')?.latest?.reason).not.toBe('measured_deviation');
  });

  it('stays silent with no baseline (committed on bootstrap), then arms after the rate is learned', () => {
    const { deps } = buildPersistDeps();
    const recorder = new DeferredObjectiveActivePlanRecorder(deps);

    // Committed while still bootstrapping — no learned baseline frozen.
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, kwhPerUnitSource: 'bootstrap', kwhPerUnitLearnedMean: null,
    })], HOUR_MS);
    expect(planOf(recorder, 'dev')?.initialKwhPerUnit).toBeUndefined();

    // Profile becomes learned — backfills the baseline (reason rate_refined),
    // does NOT fire measured_deviation (nothing to compare against yet).
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, kwhPerUnitSource: 'learned', kwhPerUnitLearnedMean: 1.5,
      horizonPlan: steadySchedule(),
    })], 2 * HOUR_MS + SETTLE_OFFSET_MS);
    const armed = planOf(recorder, 'dev');
    expect(armed?.latest?.reason).toBe('rate_refined');
    expect(armed?.initialKwhPerUnit).toBe(1.5);

    // Now a real learned drift fires.
    recorder.observe([makeDiag({
      deviceId: 'dev', deadlineAtMs: 6 * HOUR_MS, kwhPerUnitSource: 'learned', kwhPerUnitLearnedMean: 1.0,
      horizonPlan: steadySchedule(),
    })], 3 * HOUR_MS + SETTLE_OFFSET_MS);
    expect(planOf(recorder, 'dev')?.latest?.reason).toBe('measured_deviation');
  });

  it('records the committed plan identically regardless of the current-hour release facts (recorder insulation)', () => {
    // The price-deferral release is an admission-path control override; the recorder
    // must NEVER read `currentHourFacts` (or the device's idling would churn
    // revisions). Pin it: the same committed plan with the facts flipped produces an
    // identical recorded revision + commitment. A future edit that wired the facts
    // into the recorder (e.g. buildHoursFromHorizonPlan) would break this.
    const buckets = (): DeferredObjectivePlannedBucket[] => [
      makeBucket(2 * HOUR_MS, 1.5),
      makeBucket(3 * HOUR_MS, 1.5),
    ];
    const deferred = buildPersistDeps();
    const rDeferred = new DeferredObjectiveActivePlanRecorder(deferred.deps);
    rDeferred.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon(buckets(), { currentHourFacts: { aheadOfHourMilestone: true, cheaperHourAhead: true, coldStartFeasible: false } }),
    })], HOUR_MS);

    const plain = buildPersistDeps();
    const rPlain = new DeferredObjectiveActivePlanRecorder(plain.deps);
    rPlain.observe([makeDiag({
      deviceId: 'dev',
      deadlineAtMs: 6 * HOUR_MS,
      horizonPlan: makeHorizon(buckets(), { currentHourFacts: { aheadOfHourMilestone: false, cheaperHourAhead: false, coldStartFeasible: false } }),
    })], HOUR_MS);

    expect(planOf(rDeferred, 'dev')?.latest).toEqual(planOf(rPlain, 'dev')?.latest);
    expect(planOf(rDeferred, 'dev')?.commitment).toEqual(planOf(rPlain, 'dev')?.commitment);
  });
});
