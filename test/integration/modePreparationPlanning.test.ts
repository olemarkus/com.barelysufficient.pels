import { allocationContextFixture } from '../helpers/activePlanFixtures';
import { collectBudgetOverlays } from '../../lib/objectives/deferredObjectives/taskBudgetOverlay';
import { taskReaderDefaults, taskSourceDefaults } from '../helpers/taskEvaluationDefaults';
import { CurrentPeriodNeedChecks } from '../../lib/objectives/deferredObjectives/currentPeriodNeed';
import { DeferredObjectiveActivePlanRecorder } from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import { TaskPlanningTurns } from '../../lib/objectives/deferredObjectives/taskPlanningTurns';
import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import { buildObjectiveSignatureForEntry } from '../../lib/objectives/deferredObjectives/activePlanSignature';
import { resolveModePreparationTarget } from '../../lib/objectives/deferredObjectives/modePreparationPlanning';
import {
  ModePreparationDevicePlanner, type ModePreparationPlanningInput,
} from '../../lib/objectives/deferredObjectives/modePreparationDevices';
import { bindModePreparationPlanning } from '../../lib/objectives/deferredObjectives/modePreparationRuntimePolicy';
import {
  buildDeferredObjectivePolicyHorizon,
  type DeferredObjectivePriorityReservation,
} from '../../lib/objectives/deferredObjectives/policyHorizon';
import {
  buildPreparationOrdinaryLoad, withReservationTopology, narrowPriorityReservations,
} from '../../lib/objectives/deferredObjectives/priorityAllocation';
import { TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import { inactiveTaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import {
  buildDeferredObjectiveTaskResults, resolveCandidatePrefix, type TaskEvaluationReaders,
  type TaskEvaluationSnapshot, type TaskEvaluationSource,
} from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import { buildPolicyHorizonInputs } from '../../lib/objectives/deferredObjectives/taskPricePlanning';
import type {
  DeferredObjectiveHorizonPlan, DeferredObjectivePlannedBucket,
} from '../../lib/objectives/deferredObjectives/types';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';
import { OBJECTIVE_PROFILE_SAMPLE_HORIZON_MS } from '../../lib/objectives/bands';
import type { ModePreparationChainLink, ModePreparationLeg } from '../../lib/ports/modePreparation';
import { buildPriceHorizonFromPeriods, nativeTaskPriceRevision } from '../../lib/price/priceHorizon';
import type { CombinedPricePeriod } from '../../lib/price/priceTypes';
import type { DailyBudgetDayPayload, DailyBudgetUiPayload } from '../../packages/contracts/src/dailyBudgetTypes';
import type { DeferredObjectiveActivePlanRevisionV1 } from '../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectiveTemperatureSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import {
  noDeliveredEnergy, noDeviceExclusion, noReservationSuppression, noStallEvidence,
} from '../helpers/deferredObjectiveWiringFixtures';
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import { partialDouble } from '../helpers/partialDouble';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';

const DAY = Date.UTC(2026, 11, 7);
const HOUR_MS = 3_600_000;
const atHour = (hour: number): number => DAY + hour * HOUR_MS;
const nowMs = atHour(2);
const capability = { id: 'target_temperature', unit: 'C', min: 5, max: 35, step: 0.01 };
const first: DeferredObjectiveTemperatureSettingsEntry = {
  kind: 'temperature', enforcement: 'soft', enabled: true, targetTemperatureC: 21, deadlineAtMs: atHour(6),
  preparation: {
    scheduleId: 'morning', occurrenceKey: '2026-12-07|06:00', atMs: atHour(6), mode: 'Home',
  },
};
const later = [{ deadlineAtMs: atHour(7.5), targetTemperatureC: 23 }];
const links: readonly ModePreparationChainLink[] = [
  { scheduleId: 'morning', occurrenceKey: '2026-12-07|06:00', at: '06:00', atMs: atHour(6), mode: 'Home', prepare: true },
  { scheduleId: 'work', occurrenceKey: '2026-12-07|07:30', at: '07:30', atMs: atHour(7.5), mode: 'Office', prepare: true },
];
const modes = {
  Night: { preparation: 19 }, Home: { preparation: 21 }, Office: { preparation: 23 },
};
const higherTask: DeferredObjectiveTemperatureSettingsEntry = {
  kind: 'temperature', enforcement: 'soft', enabled: true, targetTemperatureC: 25, deadlineAtMs: atHour(8.5),
};

const heater = (id: string): ObjectiveDeviceInput => ({
  id, name: id, isEvCharger: false, deviceType: 'temperature', energyIdleCapable: false,
  objectiveSessionInactive: false, waitingForCarAssociation: false, thermalDirection: 'heating',
  expectedPowerKw: 4, currentDrawKw: 0, currentTemperature: 19,
  control: { managed: true, commandAuthority: true },
});

const learned = {
  updatedAtMs: nowMs,
  lastSample: { observedAtMs: nowMs, value: 19 },
  acceptedSamples: 8,
  rejectedSamples: 0,
  kwhPerUnit: { sampleCount: 8, mean: 1, m2: 0, min: 1, max: 1, confidence: 'high' as const, lastUpdatedMs: nowMs },
};

const withHeatingDeliveryRate = (averagePowerKw: number, lastWindowEndsAtMs = nowMs) => ({
  ...learned,
  sustainableHeatingPowerSamples: Array.from({ length: 4 }, (_, index) => ({
    endedAtMs: lastWindowEndsAtMs - (3 - index) * HOUR_MS / 2,
    averagePowerKw,
  })),
});

const budget = (gapKWh: number): DailyBudgetUiPayload => partialDouble<DailyBudgetUiPayload>({
  todayKey: '2026-12-07', tomorrowKey: null,
  days: { '2026-12-07': partialDouble<DailyBudgetDayPayload>({
    budget: { enabled: true, dailyBudgetKWh: 100, priceShapingEnabled: true },
    buckets: partialDouble<DailyBudgetDayPayload['buckets']>({
      startUtc: Array.from({ length: 7 }, (_, index) => new Date(atHour(index + 2)).toISOString()),
      plannedControlledKWh: [4, 4, 4, 4, gapKWh, gapKWh, 4],
      plannedUncontrolledKWh: [0, 0, 0, 0, 0, 0, 0],
      plannedGrossUncontrolledKWh: [0, 0, 0, 0, 0, 0, 0],
    }),
  }) },
});

const snapshot = (
  objectivesByDeviceId: TaskEvaluationSnapshot['settings']['objectivesByDeviceId'] = {},
  dailyBudgetSnapshot = budget(4),
): TaskEvaluationSnapshot => ({
  nowMs, timeZone: 'UTC', priceBasis: 'planning', priceOptimizationEnabled: true, hasSolarProduction: false,
  devices: Object.hasOwn(objectivesByDeviceId, 'higher')
    ? [heater('higher'), heater('preparation')] : [heater('preparation')],
  settings: { objectivesByDeviceId },
  activePlans: createEmptyActivePlans(),
  allocationRoster: new TaskAllocationRoster(() => new Date(nowMs)).read(nowMs),
  profiles: { objectiveProfiles: { preparation: learned, higher: learned } },
  budgetOverlays: collectBudgetOverlays(dailyBudgetSnapshot), powerLimits: capacityOnlyPowerLimits(4),
});

const readers = (night: number, gap: number): TaskEvaluationReaders => ({
  ...taskReaderDefaults,
  prefersContinuousCharging: () => false,
  buildPriceHorizon: () => [
    { startMs: atHour(2), endMs: atHour(6), price: night, moneyPrice: night },
    { startMs: atHour(6), endMs: atHour(7.5), price: gap, moneyPrice: gap },
    { startMs: atHour(7.5), endMs: atHour(8.5), price: 200, moneyPrice: 200 },
  ],
  getPrioritiesForDevices: createFixturePriorityQuery([
    { id: 'higher', priority: 1 }, { id: 'preparation', priority: 2 },
  ]),
  getStallClassification: noStallEvidence,
  hasObservedTask: () => false,
  resolveDeviceExclusion: noDeviceExclusion,
  getDeliveredEnergyKWh: noDeliveredEnergy,
  isReservationSuppressed: noReservationSuppression,
});

const hourlyReaders = (): TaskEvaluationReaders => ({
  ...taskReaderDefaults,
  ...readers(1, 100),
  buildPriceHorizon: () => Array.from({ length: 7 }, (_, index) => ({
    startMs: atHour(index + 2), endMs: atHour(index + 3), price: index + 1, moneyPrice: index + 1,
  })),
});

const size = (input: TaskEvaluationSnapshot, source: TaskEvaluationReaders) => (
  resolveModePreparationTarget(input, source, 'preparation', first, later, capability)
);

const planningInput = (
  snapshot: TaskEvaluationSnapshot, targets: ModePreparationPlanningInput['targets'] = modes,
): ModePreparationPlanningInput => ({
  snapshot, targets, mode: 'Night', links,
  devices: [{ id: 'preparation', targets: [capability] }],
  canSetTemperature: () => true,
});

const plan = (
  planner: ModePreparationDevicePlanner,
  input: TaskEvaluationSnapshot,
  revision = 'before',
  targets: ModePreparationPlanningInput['targets'] = modes,
  acceptedLegs?: ReadonlyMap<string, ModePreparationLeg>,
) => planner.plan(planningInput(input, targets), revision, acceptedLegs);

const warmed = (
  currentTemperature: number, timestampMs: number, mean = 1,
): TaskEvaluationSnapshot => ({
  ...snapshot({ preparation: { ...first, targetTemperatureC: 23 } }),
  nowMs: timestampMs,
  devices: [{ ...heater('preparation'), currentTemperature }],
  profiles: {
    objectiveProfiles: {
      preparation: { ...learned, updatedAtMs: timestampMs, kwhPerUnit: { ...learned.kwhPerUnit, mean } },
    },
  },
});

const readLowerTaskPolicy = (input: TaskEvaluationSnapshot, source: TaskEvaluationReaders) => {
  const prefix = resolveCandidatePrefix(input, source, 'preparation');
  if (!prefix) throw new Error('Missing lower-ranked task');
  const deadline = prefix.task.objective.deadlineAtMs;
  const prices = source.buildPriceHorizon(input.nowMs, deadline, input.priceBasis);
  const policyInputs = buildPolicyHorizonInputs(input, prefix.task, prefix.reservations, deadline, prices);
  const reports = buildDeferredObjectiveTaskResults(input, source, {
    kind: 'preview', candidateDeviceId: 'preparation',
  });
  const diagnostic = reports.find((report) => report.diagnostic.deviceId === 'preparation')?.diagnostic;
  if (!diagnostic) throw new Error('Missing lower-ranked task allocation');
  return { horizon: buildDeferredObjectivePolicyHorizon(policyInputs), diagnostic, policyInputs };
};

describe('price-aware mode preparation', () => {
  it('uses cheaper earlier capacity and leaves cheaper available capacity for later', () => {
    expect(size(snapshot(), readers(1, 100))).toEqual({ kind: 'planned', targetTemperatureC: 23, atRisk: false });
    expect(size(snapshot(), readers(100, 1))).toEqual({ kind: 'planned', targetTemperatureC: 21, atRisk: false });
  });

  it('keeps the higher-task quarter decision private in both preview walks', () => {
    const source = readers(1, 100);
    const input = snapshot({ higher: higherTask, preparation: first });
    const needChecks = new CurrentPeriodNeedChecks();
    const check = vi.spyOn(needChecks, 'isCoveredLater');
    const prefix = resolveCandidatePrefix(input, source, 'preparation');
    expect(prefix?.reservations.map(({ deviceId }) => deviceId)).toContain('higher');
    const preview = buildDeferredObjectiveTaskResults(input, source, {
      kind: 'preview', candidateDeviceId: 'preparation',
    });
    expect(preview.map(({ diagnostic: { evaluation } }) => evaluation.deviceId)).toEqual(['higher', 'preparation']);
    expect(check).not.toHaveBeenCalled();
    buildDeferredObjectiveTaskResults(input, source, { kind: 'scheduled', turns: new TaskPlanningTurns(), needChecks });
    expect(check).toHaveBeenCalled();
  });

  it('quotes the chain without also planning the candidate as a single task', () => {
    const source = readers(1, 100);
    const readPrices = vi.fn(source.buildPriceHorizon);
    expect(size(snapshot(), { ...source, buildPriceHorizon: readPrices }))
      .toEqual({ kind: 'planned', targetTemperatureC: 23, atRisk: false });
    expect(readPrices).toHaveBeenCalledExactlyOnceWith(nowMs, atHour(7.5), 'planning');
  });

  it('returns unavailable when the preparation candidate is excluded from the walk', () => {
    expect(size(snapshot(), { ...readers(1, 100), resolveDeviceExclusion: () => 'unmanaged' }))
      .toEqual({ kind: 'unavailable' });
  });

  it('quotes deadline risk for a chained preparation at the observed delivery rate', () => {
    const input = { ...snapshot(), devices: [{ ...heater('preparation'), expectedPowerKw: 1 }] };
    const firstLeg = { ...first, targetTemperatureC: 20, deadlineAtMs: atHour(5) };
    const lastLeg = [{ deadlineAtMs: atHour(6), targetTemperatureC: 21 }];
    const quote = (state: TaskEvaluationSnapshot) => resolveModePreparationTarget(
      state, hourlyReaders(), 'preparation', firstLeg, lastLeg, capability,
    );
    expect(quote(input)).toMatchObject({ kind: 'planned', atRisk: false });
    expect(quote({
      ...input, profiles: { objectiveProfiles: { preparation: withHeatingDeliveryRate(0.55) } },
    })).toMatchObject({ kind: 'planned', atRisk: true });
  });

  it.each([
    ['mode preparation', first],
    ['heating Smart task', { ...first, preparation: undefined }],
  ] as const)('books 2 kWh at the sustainable rate for %s while admitting at peak', (_label, objective) => {
    const input = {
      ...snapshot({ preparation: objective }),
      devices: [{ ...heater('preparation'), expectedPowerKw: 1 }],
      profiles: { objectiveProfiles: { preparation: withHeatingDeliveryRate(0.55) } },
    };
    const [report] = buildDeferredObjectiveTaskResults(
      input, hourlyReaders(),
      { kind: 'scheduled', turns: new TaskPlanningTurns(), needChecks: new CurrentPeriodNeedChecks() },
    );
    expect(report?.diagnostic.planningSpeedKw).toBeCloseTo(0.55);
    const planning = report?.diagnostic.evaluation.planning;
    if (planning?.kind !== 'allocated') throw new Error('Expected a heating plan.');
    const booked = planning.plan.plannedBuckets.filter((bucket) => bucket.plannedUsefulEnergyKWh > 0);
    expect(booked).toHaveLength(4);
    expect(booked.every((bucket) => bucket.plannedAdmissionPowerKw === 1)).toBe(true);
    expect(planning.plan.plannedUsefulEnergyKWh).toBeCloseTo(2);
    expect(planning.plan.status).toBe('at_risk');
  });

  it('holds peak power across fresh and saved cycling bookings', () => {
    const input = {
      ...snapshot({ higher: { ...higherTask, targetTemperatureC: 19.25 }, preparation: higherTask }),
      devices: [{ ...heater('higher'), expectedPowerKw: 1 }, { ...heater('preparation'), expectedPowerKw: 1 }],
      profiles: { objectiveProfiles: { higher: withHeatingDeliveryRate(0.55), preparation: learned } },
      powerLimits: capacityOnlyPowerLimits(1.5),
    };
    const source = hourlyReaders();
    const [fresh] = buildDeferredObjectiveTaskResults(
      input, source, { kind: 'scheduled', turns: new TaskPlanningTurns(), needChecks: new CurrentPeriodNeedChecks() },
    );
    const recorder = new DeferredObjectiveActivePlanRecorder({ load: createEmptyActivePlans, save: () => undefined });
    if (!fresh) throw new Error('Expected a higher-ranked heating plan.');
    recorder.observe([fresh.diagnostic], nowMs);
    const activePlans = recorder.getPlanningSnapshot();
    const expected = { startMs: nowMs, endMs: nowMs + HOUR_MS, plannedKWh: 0.25 };
    const freshRead = readLowerTaskPolicy(input, source);
    const frozenRead = readLowerTaskPolicy({
      ...input,
      activePlans,
      profiles: { objectiveProfiles: { higher: learned, preparation: learned } },
    }, source);
    for (const { policyInputs, horizon } of [freshRead, frozenRead]) {
      expect(policyInputs.higherPriorityReservations.filter(({ deviceId }) => deviceId === 'higher'))
        .toMatchObject([{ admissionPowerKw: 1, energySegments: [expected] }]);
      expect(horizon.buckets[0]).toMatchObject({ higherPriorityAdmissionPowerKw: 1 });
    }
  });

  it('keeps a saved heating booking above the current minimum draw duration', () => {
    const [reservation] = narrowPriorityReservations([{
      deviceId: 'heater', topologyKey: 'hour', startsAtMs: nowMs, plannedKWh: 0.4, admissionPowerKw: 1,
      exemptFromBudget: false,
      energySegments: [{ startMs: nowMs, endMs: nowMs + HOUR_MS, plannedKWh: 0.4 }],
    }], { ...heater('heater'), expectedPowerKw: 0.8 }, nowMs, 1);
    expect(reservation).toMatchObject({
      admissionPowerKw: 0.8,
      energySegments: [{ startMs: nowMs, endMs: nowMs + HOUR_MS / 2, plannedKWh: 0.4 }],
    });
  });

  it('queues a material duty-cycle change and updates the saved booking without repeated planning turns', () => {
    const input = {
      ...snapshot({ preparation: first }),
      devices: [{ ...heater('preparation'), expectedPowerKw: 1 }],
    };
    const recorder = new DeferredObjectiveActivePlanRecorder({ load: createEmptyActivePlans, save: () => undefined });
    const turns = new TaskPlanningTurns();
    const tick = (state: TaskEvaluationSnapshot) => {
      const activePlans = recorder.getPlanningSnapshot();
      const [report] = buildDeferredObjectiveTaskResults(
        { ...state, activePlans }, hourlyReaders(),
        { kind: 'scheduled', turns, needChecks: new CurrentPeriodNeedChecks() },
      );
      if (!report) throw new Error('Expected a heating task report.');
      recorder.observe([report.diagnostic], state.nowMs);
      return report.diagnostic;
    };
    expect(tick(input).scheduledReplan).toBe(true);
    const withRate = (averagePowerKw: number, seconds: number): TaskEvaluationSnapshot => ({
      ...input,
      nowMs: nowMs + seconds * 1000,
      profiles: { objectiveProfiles: { preparation: withHeatingDeliveryRate(averagePowerKw) } },
    });
    expect(tick(withRate(0.95, 30)).scheduledReplan).toBeUndefined();
    expect(tick(withRate(0.55, 60)).scheduledReplan).toBe(true);
    const latest = recorder.getActivePlansSnapshot().plansByDeviceId.preparation?.latest;
    expect(latest?.planningSpeedKw).toBeCloseTo(0.55);
    expect(latest?.reservationSegments?.every((segment) => segment.plannedAdmissionPowerKw === 1)).toBe(true);
    expect(tick(withRate(0.55, 90)).scheduledReplan).toBeUndefined();
    const commitment = recorder.getActivePlansSnapshot().plansByDeviceId.preparation?.commitment;
    expect(commitment?.hours.length).toBeGreaterThan(0);
    const satisfied = tick({
      ...withRate(0.9, 120), devices: [{ ...input.devices[0]!, currentTemperature: 21 }],
    });
    expect(satisfied.replaceCommitment).toBeUndefined();
    // A fresh empty allocation replaces the earlier work once the target is satisfied.
    expect(recorder.getActivePlansSnapshot().plansByDeviceId.preparation?.commitment?.hours).toEqual([]);
  });

  it('replans settled heating when the learned rate expires across a restart', () => {
    const lastWindowEndsAtMs = nowMs - OBJECTIVE_PROFILE_SAMPLE_HORIZON_MS + 1.5 * HOUR_MS;
    const input = {
      ...snapshot({ preparation: first }),
      devices: [{ ...heater('preparation'), expectedPowerKw: 1 }],
      profiles: { objectiveProfiles: { preparation: withHeatingDeliveryRate(0.55, lastWindowEndsAtMs) } },
    };
    const recorder = new DeferredObjectiveActivePlanRecorder({ load: createEmptyActivePlans, save: () => undefined });
    const start = (atMs: number) => {
      const activePlans = recorder.getPlanningSnapshot();
      const [report] = buildDeferredObjectiveTaskResults(
        { ...input, nowMs: atMs, activePlans }, hourlyReaders(),
        { kind: 'scheduled', turns: new TaskPlanningTurns(), needChecks: new CurrentPeriodNeedChecks() },
      );
      if (!report) throw new Error('Expected a heating task report.');
      recorder.observe([report.diagnostic], atMs);
      return report.diagnostic;
    };
    expect(start(nowMs)).toMatchObject({ planningSpeedKw: 0.55, scheduledReplan: true });
    expect(start(nowMs + 30_000)).toMatchObject({ planningSpeedKw: 1, scheduledReplan: true });
    expect(start(nowMs + 60_000).scheduledReplan).toBeUndefined();
  });

  it('brings later heat forward when a higher task or the daily budget takes the cheap gap', () => {
    const source = readers(100, 1);
    expect(size(snapshot({ higher: higherTask }), source)).toEqual({
      kind: 'planned', targetTemperatureC: 23, atRisk: false,
    });
    expect(size(snapshot({}, budget(0)), source)).toEqual({
      kind: 'planned', targetTemperatureC: 23, atRisk: false,
    });
  });

  it('accounts for a higher preparation heater outside bookings without double-counting its booked load', () => {
    const input = {
      ...snapshot({ higher: { ...first, targetTemperatureC: 20 }, preparation: higherTask }),
      devices: [
        { ...heater('higher'), planningPowerKw: 2 },
        { ...heater('ordinary'), expectedPowerKw: 1 },
        heater('preparation'),
      ],
      powerLimits: capacityOnlyPowerLimits(6),
    };
    const source = {
      ...readers(1, 100),
      getPrioritiesForDevices: createFixturePriorityQuery([
        { id: 'higher', priority: 1 }, { id: 'ordinary', priority: 2 }, { id: 'preparation', priority: 3 },
      ]),
    };
    const { horizon, diagnostic } = readLowerTaskPolicy(input, source);
    const at = (hour: number) => horizon.buckets.find((bucket) => (
      bucket.startMs <= atHour(hour) && bucket.endMs > atHour(hour)
    ));
    expect(at(2.25)).toMatchObject({
      room: { kind: 'forecast', kw: 3 },
      higherPriorityAdmissionPowerKw: 3,
      higherPriorityEnergyReservations: [{ startMs: atHour(2), endMs: atHour(2.5), plannedKWh: 1 }],
    });
    expect(at(2.5)).toMatchObject({ room: { kind: 'forecast', kw: 1 }, higherPriorityAdmissionPowerKw: 5 });
    expect(at(2.5)?.higherPriorityEnergyReservations).toBeUndefined();
    expect(at(8)).toMatchObject({ room: { kind: 'forecast', kw: 1 }, higherPriorityAdmissionPowerKw: 5 });
    expect(at(8)?.higherPriorityEnergyReservations).toBeUndefined();
    expect(diagnostic.allocationContext).toBeDefined();
    expect(readLowerTaskPolicy({ ...input, nowMs: atHour(2.25) }, source).diagnostic.allocationContext)
      .toEqual(diagnostic.allocationContext);
  });

  it('accounts for preparation with suppressed or empty bookings as ordinary power without an energy claim', () => {
    const settled = snapshot({ higher: { ...first, targetTemperatureC: 19 }, preparation: higherTask });
    const source = readers(1, 100);
    const { horizon } = readLowerTaskPolicy(settled, source);
    expect(horizon.buckets[0]).toMatchObject({ room: { kind: 'forecast', kw: 0 }, higherPriorityAdmissionPowerKw: 4 });
    expect(horizon.buckets.every((bucket) => bucket.higherPriorityEnergyReservations === undefined)).toBe(true);

    const active = snapshot({ higher: { ...first, targetTemperatureC: 20 }, preparation: higherTask });
    const suppressed = readLowerTaskPolicy(active, {
      ...source, isReservationSuppressed: (deviceId) => deviceId === 'higher',
    });
    expect(suppressed.horizon.buckets[0]).toMatchObject({ room: { kind: 'forecast', kw: 0 }, higherPriorityAdmissionPowerKw: 4 });
    expect(suppressed.horizon.buckets.every((bucket) => bucket.higherPriorityEnergyReservations === undefined))
      .toBe(true);
  });

  it('accounts for expired preparation through ordinary ranked load without a reservation', () => {
    const input = {
      ...snapshot({ higher: { ...first, targetTemperatureC: 20 }, preparation: higherTask }),
      nowMs: first.deadlineAtMs + 1,
      devices: [{ ...heater('higher'), planningPowerKw: 2 }, heater('preparation')],
    };
    const { horizon, policyInputs } = readLowerTaskPolicy(input, readers(1, 100));

    expect(policyInputs.higherPriorityUnbookedPowerKw).toBe(4);
    expect(policyInputs.higherPriorityReservations).toEqual([]);
    expect(horizon.buckets[0]).toMatchObject({ room: { kind: 'forecast', kw: 0 }, higherPriorityAdmissionPowerKw: 4 });
    expect(horizon.buckets[0]?.higherPriorityEnergyReservations).toBeUndefined();
  });

  it('raises a released live booking to ordinary maximum power with its energy and signature intact', () => {
    const endMs = atHour(2.5);
    const currentBucket = {
      bucketId: 'current', sourceBucketId: 'current', plannedUsefulEnergyKWh: 1,
      booked: true, keepCharging: false, expectedStepId: null,
    };
    const evaluation = {
      ...inactiveTaskEvaluation('higher', first.deadlineAtMs, first.targetTemperatureC),
      planning: {
        kind: 'allocated' as const,
        plan: partialDouble<DeferredObjectiveHorizonPlan>({
          currentHourClaim: 'released', currentBucket,
          plannedBuckets: [partialDouble<DeferredObjectivePlannedBucket>({ id: 'current', startMs: nowMs, endMs })],
        }),
      },
    };
    const booking: DeferredObjectivePriorityReservation = {
      deviceId: 'higher', topologyKey: 'settled-claim', startsAtMs: nowMs,
      admissionPowerKw: 2, plannedKWh: 1, exemptFromBudget: false,
      energySegments: [{ startMs: nowMs, endMs, plannedKWh: 1 }],
    };
    const deadline = higherTask.deadlineAtMs;
    const reservations = (serveLiveRelease: boolean) => [
      booking, ...buildPreparationOrdinaryLoad(evaluation, [booking], 4, nowMs, deadline, serveLiveRelease),
    ];
    const live = reservations(true);
    const preview = reservations(false);
    const firstBucket = (higherPriorityReservations: readonly DeferredObjectivePriorityReservation[]) => (
      buildDeferredObjectivePolicyHorizon({
        ...snapshot(), deadlineAtMs: deadline, exemptFromBudget: false,
        priceHorizon: readers(1, 100).buildPriceHorizon(nowMs, deadline, 'planning'),
        higherPriorityReservations, higherPriorityUnbookedPowerKw: 0,
      }).buckets[0]
    );
    const signature = (higherPriorityReservations: readonly DeferredObjectivePriorityReservation[]) => (
      withReservationTopology(allocationContextFixture('same-roster'), higherPriorityReservations)
    );

    expect(firstBucket(preview)).toMatchObject({ higherPriorityAdmissionPowerKw: 2, room: { kind: 'forecast', kw: 2 } });
    expect(firstBucket(live)).toMatchObject({
      higherPriorityAdmissionPowerKw: 4, room: { kind: 'forecast', kw: 0 },
      higherPriorityEnergyReservations: [{ startMs: nowMs, endMs, plannedKWh: 1 }],
    });
    expect(signature(live)).toEqual(signature([booking]));
  });

  it('keeps a lower live commitment frozen when higher preparation makes no energy booking', () => {
    const input = snapshot({ higher: { ...first, targetTemperatureC: 19 }, preparation: higherTask });
    const recorder = new DeferredObjectiveActivePlanRecorder({ load: createEmptyActivePlans, save: () => undefined });
    const lane = { kind: 'scheduled' as const, turns: new TaskPlanningTurns() };
    const tick = () => buildDeferredObjectiveTaskResults(
      { ...input, activePlans: recorder.getPlanningSnapshot() }, readers(1, 100),
      { ...lane, needChecks: new CurrentPeriodNeedChecks() },
    );
    recorder.observe(tick().map(({ diagnostic }) => diagnostic), nowMs);
    recorder.observe(tick().map(({ diagnostic }) => diagnostic), nowMs);
    const reports = tick();
    expect(reports.find(({ diagnostic: { evaluation } }) => evaluation.deviceId === 'preparation')?.diagnostic.evaluation.planning)
      .toMatchObject({ kind: 'allocated', plan: { frozenRead: true } });
  });

  it('re-quotes a reduced gap allowance in the same settle hour and ignores actual-only budget updates', () => {
    const source = readers(100, 1);
    const readPrices = vi.fn(source.buildPriceHorizon);
    const planner = new ModePreparationDevicePlanner({ ...source, buildPriceHorizon: readPrices });
    const current = budget(4);
    expect(plan(planner, snapshot({}, current))[0]?.legs[0]?.targetC).toBe(21);
    const calls = readPrices.mock.calls.length;
    const day = current.days['2026-12-07']!;
    const actualOnly = {
      ...current, days: { '2026-12-07': { ...day, buckets: { ...day.buckets, actualKWh: [0.25] } } },
    };
    expect(plan(planner, { ...snapshot({}, actualOnly), nowMs: nowMs + 30_000 })[0]?.legs[0]?.targetC).toBe(21);
    expect(readPrices.mock.calls).toHaveLength(calls);

    expect(plan(planner, { ...snapshot({}, budget(0)), nowMs: nowMs + 60_000 })[0]?.legs[0]?.targetC).toBe(23);
    expect(readPrices.mock.calls.length).toBeGreaterThan(calls);
  });

  it('re-quotes metered preparation when effective planning prices change and import prices stay fixed', () => {
    const initial = snapshot();
    const night = { startsAt: new Date(atHour(2)).toISOString(), durationMinutes: 240, totalPrice: 100 };
    const gap = { startsAt: new Date(atHour(6)).toISOString(), durationMinutes: 90, totalPrice: 10 };
    let periods: CombinedPricePeriod[] = [night, gap];
    const revision = vi.fn((basis?: TaskEvaluationSnapshot['priceBasis']) => nativeTaskPriceRevision(periods, basis));
    const source: TaskEvaluationSource = {
      ...readers(100, 10),
      evSmartTaskSettings: () => undefined,
      ...taskSourceDefaults,
      getNativeTaskPriceRevision: revision,
      buildPriceHorizon: (startMs, endMs, basis) => buildPriceHorizonFromPeriods(periods, startMs, endMs, basis),
      getOperatingMode: () => ({ mode: 'metered', generation: 1 }),
      getChargingPhaseEnvelopes: () => new Map(),
      state: {
        allocationRoster: new TaskAllocationRoster(() => new Date(nowMs)),
        currentPeriodNeedChecks: new CurrentPeriodNeedChecks(),
      },
      getTimeZone: () => 'UTC',
      getThermalDirection: () => 'heating',
      getPowerTracker: () => initial.profiles,
      getPriceOptimizationEnabled: () => true,
      getDeferredObjectiveActivePlans: createEmptyActivePlans,
      getCapacitySettings: () => initial.powerLimits,
      getGrossBackgroundKwh: () => undefined,
      hasSolarProduction: () => false,
    };
    const observe = vi.spyOn(source.state.allocationRoster, 'observe');
    const retain = vi.spyOn(source.state.allocationRoster, 'retainObjectiveDeviceIds');
    const runtime = bindModePreparationPlanning(source, {
      settings: {
        readGoal: () => ({ state: 'none' }),
        readRoster: () => ({ status: 'resolved', settings: { objectivesByDeviceId: {} } }),
      },
      currentMode: () => 'Night',
      modeTargets: () => modes,
      readDevices: () => [{ ...heater('preparation'), expectedPowerSource: 'default', targets: [capability] }],
      readChain: () => links,
      readBudget: () => budget(4),
      getPriceSettings: () => ({ enabled: true }),
      allowsLimiting: () => true,
    });
    const importRevision = nativeTaskPriceRevision(periods);
    expect(runtime.plan(links, nowMs)).toMatchObject([{ legs: [{ targetC: 21 }, { targetC: 23 }] }]);
    periods = [{ ...night, budgetPrice: 1 }, gap];
    expect(nativeTaskPriceRevision(periods)).toBe(importRevision);
    expect(runtime.plan(links, nowMs + 30_000)).toMatchObject([{ legs: [{ targetC: 23 }, { targetC: 23 }] }]);
    expect(revision.mock.calls).toEqual([['planning'], ['planning']]);
    expect(observe).not.toHaveBeenCalled();
    expect(retain).not.toHaveBeenCalled();
  });

  it('keeps the earlier reserve classification when comparing it with later regular time', () => {
    const source = {
      ...readers(100, 10),
      buildPriceHorizon: () => [
        { startMs: atHour(2), endMs: atHour(5), price: 100, moneyPrice: 100 },
        { startMs: atHour(5), endMs: atHour(6), price: 1, moneyPrice: 1 },
        { startMs: atHour(6), endMs: atHour(7.5), price: 10, moneyPrice: 10 },
      ],
    };
    expect(size(snapshot(), source)).toEqual({ kind: 'planned', targetTemperatureC: 21, atRisk: false });
  });

  it('distinguishes missing future prices from missing heating data', () => {
    const source = readers(100, 1);
    expect(size(snapshot(), {
      ...source, buildPriceHorizon: () => source.buildPriceHorizon(nowMs, atHour(7.5), 'planning').slice(0, 1),
    })).toEqual({ kind: 'unavailable' });
    expect(size({ ...snapshot(), profiles: { objectiveProfiles: {} } }, source)).toEqual({
      kind: 'planned', targetTemperatureC: 23, atRisk: true,
    });
  });

  it('honors the supported setpoint step and reports a later deadline shortfall', () => {
    const source = readers(100, 1);
    expect(resolveModePreparationTarget(
      snapshot({}, budget(1)), source, 'preparation', first, later, { ...capability, step: 1 },
    )).toEqual({ kind: 'planned', targetTemperatureC: 23, atRisk: false });
    expect(size({ ...snapshot({}, budget(0)), nowMs: atHour(5.5) }, source)).toEqual({
      kind: 'planned', targetTemperatureC: 21, atRisk: true,
    });
  });

  it('retains earned carryover through warm samples, a settle turn, and a restart', () => {
    const source = readers(1, 100);
    const readPrices = vi.fn(source.buildPriceHorizon);
    const planner = new ModePreparationDevicePlanner({ ...source, buildPriceHorizon: readPrices });
    const allocated = plan(planner, snapshot())[0]?.legs[0];
    expect(allocated?.targetC).toBe(23);
    if (!allocated) throw new Error('Missing accepted preparation leg');
    const calls = readPrices.mock.calls.length;
    for (const [index, temperature] of [20, 21, 22, 23].entries()) {
      const input = warmed(temperature, nowMs + 30_000 * (index + 1), 1 + index * 0.025);
      expect(plan(planner, input)[0]?.legs[0]?.targetC).toBe(23);
    }
    expect(readPrices.mock.calls).toHaveLength(calls);
    expect(plan(planner, warmed(23, nowMs + 180_000, 1.25))[0]?.legs[0]?.targetC).toBe(23);
    expect(readPrices.mock.calls.length).toBeGreaterThan(calls);
    const afterRateChange = readPrices.mock.calls.length;
    const afterSettle = warmed(23, atHour(3));
    expect(plan(planner, afterSettle)[0]?.legs[0]?.targetC).toBe(23);
    expect(readPrices.mock.calls.length).toBeGreaterThan(afterRateChange);
    const accepted = new Map([['preparation', allocated]]);
    expect(plan(new ModePreparationDevicePlanner(source), afterSettle, 'before', modes, accepted)[0]?.legs[0]?.targetC)
      .toBe(23);
    const obsolete = new Map([['preparation', { ...allocated, milestoneTargetC: 20 }]]);
    expect(plan(new ModePreparationDevicePlanner(source), afterSettle, 'before', modes, obsolete)[0]?.legs[0]?.targetC)
      .toBe(21);
  });

  it('keeps every written leg after a restart until each device gets its own planning turn', () => {
    const written = { ...first, targetTemperatureC: 22 };
    const input = { ...snapshot({ higher: written, preparation: written }) };
    const both: ModePreparationPlanningInput = {
      ...planningInput(input, {
        Night: { preparation: 19, higher: 19 }, Home: { preparation: 21, higher: 21 },
        Office: { preparation: 23, higher: 23 },
      }),
      devices: [{ id: 'higher', targets: [capability] }, { id: 'preparation', targets: [capability] }],
    };
    const planner = new ModePreparationDevicePlanner(readers(1, 100));
    const accepted = new Map([['preparation', { link: links[0]!, targetC: 22, milestoneTargetC: 21, atRisk: true }]]);
    const restarted = planner.plan(both, 'before', accepted);
    expect(restarted.map(({ deviceId }) => deviceId).sort()).toEqual(['higher', 'preparation']);
    expect(restarted.find(({ deviceId }) => deviceId === 'preparation')?.legs[0])
      .toMatchObject({ targetC: 22, atRisk: true });
    const unwritten = new ModePreparationDevicePlanner(readers(1, 100))
      .plan({ ...both, snapshot: snapshot({ higher: written }) }, 'before');
    expect(unwritten.map(({ deviceId }) => deviceId)).toEqual(['higher']);
  });

  it('shows a heater whose own Smart task comes first and plans nothing for it', () => {
    const userTask = { ...higherTask, deadlineAtMs: atHour(7) };
    const input = planningInput({ ...snapshot({ preparation: userTask }), devices: [heater('preparation')] });
    const planner = new ModePreparationDevicePlanner(readers(1, 100));
    expect(planner.preview(input, links[0]!, new Set(['preparation']))).toEqual([{
      deviceId: 'preparation', name: 'preparation', fromC: 19, targetC: 21, state: 'smart_task',
    }]);
    expect(planner.plan(input, 'before')).toEqual([]);
  });

  it('ranks a saved Smart-task plan whose device is outside the task roster', () => {
    const hours = [{ startsAtMs: atHour(2), endsAtMs: atHour(3), plannedKWh: 1, plannedAdmissionPowerKw: 4 }];
    const latest: DeferredObjectiveActivePlanRevisionV1 = {
      revision: 1, revisedAtMs: nowMs, computedFromPricesUpTo: atHour(8.5), reason: 'flow_card',
      hours, energyNeededKWh: 6, planStatus: 'on_track',
    };
    const input: TaskEvaluationSnapshot = { ...snapshot(), activePlans: { version: 2, plansByDeviceId: {
      charger: {
        deviceId: 'charger', deviceName: 'Charger', objectiveKind: 'temperature',
        targetValue: higherTask.targetTemperatureC, deadlineAtMs: higherTask.deadlineAtMs, startedAtMs: nowMs,
        pending: false, liveCompletion: { kind: 'unmet', status: 'on_track' },
        objectiveSignature: buildObjectiveSignatureForEntry(higherTask, 'increasing'),
        commitment: { committedAtMs: nowMs, hours }, latest, original: latest,
      },
    } } };
    const [device] = plan(new ModePreparationDevicePlanner(readers(1, 100)), input);
    expect(device?.deviceId).toBe('preparation');
  });

  it('never caps an earlier leg with a lower later target', () => {
    const lowerLater = { Night: { preparation: 19 }, Home: { preparation: 23 }, Office: { preparation: 21 } };
    for (const [night, gap] of [[1, 100], [100, 1]] as const) {
      const [device] = plan(new ModePreparationDevicePlanner(readers(night, gap)), snapshot(), 'before', lowerLater);
      expect(device?.legs.map(({ targetC, milestoneTargetC }) => [targetC, milestoneTargetC]))
        .toEqual([[23, 23], [21, 21]]);
    }
  });

  it('revises unearned carryover on real price changes and keeps legs before a missing target', () => {
    const before = readers(1, 100);
    const after = readers(100, 1);
    const readPrices = vi.fn(before.buildPriceHorizon);
    const planner = new ModePreparationDevicePlanner({ ...before, buildPriceHorizon: readPrices });
    expect(plan(planner, snapshot())[0]?.legs[0]?.targetC).toBe(23);
    readPrices.mockImplementation(after.buildPriceHorizon);
    expect(plan(planner, warmed(20, nowMs + 30_000), 'new-prices')[0]?.legs[0]?.targetC).toBe(21);
    const [device] = plan(planner, snapshot(), 'new-prices', { Night: modes.Night, Home: modes.Home });
    expect(device?.legs).toMatchObject([{ targetC: 21, link: { scheduleId: 'morning' } }]);
  });

  it('defers an unlearned smart task to the two-hour lead and carries the later target', () => {
    const source = readers(100, 1);
    const readPrices = vi.fn(source.buildPriceHorizon);
    const planner = new ModePreparationDevicePlanner({ ...source, buildPriceHorizon: readPrices });
    const input = { ...snapshot(), profiles: { objectiveProfiles: {} } };
    const beforeLead = planningInput({ ...input, nowMs: atHour(4) - 1 });
    expect(planner.preview(beforeLead, links[0]!, new Set())).toEqual([{
      deviceId: 'preparation', name: 'preparation', fromC: 19, targetC: 21, state: 'awaiting_booking',
    }]);
    expect(planner.preview(beforeLead, links[0]!, new Set(['preparation']))).toEqual([]);
    expect(planner.plan(beforeLead, 'before')).toEqual([]);
    expect(readPrices).not.toHaveBeenCalled();
    expect(plan(planner, { ...input, nowMs: atHour(4) })[0]?.legs[0]).toMatchObject({
      targetC: 23, milestoneTargetC: 21, atRisk: true,
    });
  });
});
