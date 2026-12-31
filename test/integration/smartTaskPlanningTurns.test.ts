import { resolveTaskDeliveryFacts } from '../../lib/objectives/deferredObjectives/deliveryEvidence';
import { TaskDeliveryTracker } from '../../lib/objectives/deferredObjectives/taskDeliveryTracker';
import { resolveGroupedAdmission } from '../../lib/objectives/deferredObjectives/groupedAdmission';
import { resolveModePreparationAdmission } from '../../lib/objectives/deferredObjectives/modePreparationAdmission';
import { resolveDeviceClaims } from '../../lib/objectives/deferredObjectives/deviceClaims';
import { SERVING_LANE } from '../helpers/taskEvaluationFixture';
import { readDiagnosticPlan } from '../helpers/taskDiagnosticFixture';
import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import * as horizon from '../../lib/objectives/deferredObjectives/horizonPlanner';
import * as groupedPlanning from '../../lib/objectives/deferredObjectives/groupedDevicePlanning';
import { narrowedTaskBookings, reservationTask } from '../helpers/reservationTask';
import { readObservedPlan } from '../../lib/objectives/deferredObjectives/committedUserRevision';
import { readSmartModePreparationPreview } from '../../lib/objectives/deferredObjectives/modePreparationDevices';
import { assembleActivePlansUiView, userPlanReports } from '../../lib/objectives/deferredObjectives/activePlansUiView';
import { createActivePlanStore, createActivePlanPersistence } from '../../lib/objectives/deferredObjectives/activePlanStore';
import { planningGoalKey, resolveDeviceCommitment } from '../../lib/objectives/deferredObjectives/deviceCommitment';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { buildDeferredObjectiveDebugPayload } from '../../lib/objectives/deferredObjectives/diagnosticDebugPayload';
import { taskReaderDefaults, taskSourceDefaults } from '../helpers/taskEvaluationDefaults';
import { ObjectiveTaskReservationSource } from '../../lib/objectives/deferredObjectives/taskReservationSource';
import { CurrentPeriodNeedChecks } from '../../lib/objectives/deferredObjectives/currentPeriodNeed';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDeferredObjectiveTaskResults, orderTasksForEvaluation, type TaskEvaluationLane,
} from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import type {
  StampedPreparationGoal, TaskEvaluationReaders, TaskEvaluationSnapshot,
} from '../../lib/objectives/deferredObjectives/taskEvaluationInputs';
import type { TaskEvaluationReport } from '../../lib/objectives/deferredObjectives/taskEvaluationReport';
import { TaskPlanningTurns } from '../../lib/objectives/deferredObjectives/taskPlanningTurns';
import { TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import { DeferredObjectiveActivePlanRecorder } from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import * as priority from '../../lib/objectives/deferredObjectives/priorityAllocation';
import * as commitments from '../../lib/objectives/deferredObjectives/deviceCommitment';
import * as policyHorizon from '../../lib/objectives/deferredObjectives/policyHorizon';
import * as pricePlanning from '../../lib/objectives/deferredObjectives/taskPricePlanning';
import * as goalWindowOptimization from '../../lib/objectives/deferredObjectives/goalWindowOptimization';
import { applyDeferredAdmissionToInput } from '../../lib/objectives/deferredObjectives/admission';
import { applyDeferredObjectiveAdmission, everydayWithoutMode } from '../helpers/taskAdmission';
import type { PowerTrackerState } from '../../lib/power/tracker';
import type { DeferredObjectivePriorityReservation } from '../../lib/objectives/deferredObjectives/types';
import { OBJECTIVE_PROFILE_SAMPLE_HORIZON_MS } from '../../lib/objectives/bands';
import {
  buildPlanMeta, buildInitialPlanDevicesForSpec, buildPlanInputDevice, sheddingPlanFixture, steppedInputDevice, steppedProfile,
} from '../utils/planTestUtils';
import { getSteppedLoadNextRestoreStep } from '../../lib/plan/planSteppedLoad';
import { resolveStartPolicyHold } from '../../lib/plan/shedding/startPolicyHold';
import { isRestoreLiveEligibleDevice, isSwapRestoreCandidate } from '../../lib/plan/restore/devices';
import { buildExecutableDeviceIntent } from '../../lib/plan/planExecutionProjection';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { buildPlanCycle } from '../utils/planContextPowerFixture';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';
import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';
import {
  OBJECTIVE_PROFILE_RETENTION_MS, updateDeviceObjectiveProfile, updateObjectiveProfilesFromSnapshot,
} from '../../lib/objectives/profiles';
import type { DeferredObjectiveActivePlansV2 } from '../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectiveRoster } from '../../packages/contracts/src/deferredObjectiveSettings';
import type { PriceHorizonEntry } from '../../packages/planner-types/src/priceHorizon';
import type { ScheduledPowerLimits } from '../../lib/power/heldCapacityLimit';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import {
  noDeviceExclusion, noDeliveredEnergy, noReservationSuppression, noStallEvidence,
} from '../helpers/deferredObjectiveWiringFixtures';

const HOUR_MS = 3_600_000;
const START_MS = Date.UTC(2026, 0, 14, 17, 58);
const DEADLINE_MS = Date.UTC(2026, 0, 15, 2);

const deviceFor = (id: string): ObjectiveDeviceInput => ({
  id, name: id, deviceType: 'onoff', isEvCharger: false, energyIdleCapable: false,
  objectiveSessionInactive: false, waitingForCarAssociation: false, thermalDirection: 'heating',
  currentDrawKw: 0, expectedPowerKw: 1,
  control: { managed: true, commandAuthority: true },
  steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: 'run', planningPowerW: 1000 }] },
});

const prices = (): PriceHorizonEntry[] => Array.from({ length: 10 }, (_, index) => ({
  startMs: Date.UTC(2026, 0, 14, 17) + index * HOUR_MS,
  endMs: Date.UTC(2026, 0, 14, 18) + index * HOUR_MS,
  price: index + 1, moneyPrice: index + 1,
}));

/** Real evaluator and recorder, with only its device/price/household reads supplied. */
const createHarness = (count: number, load: () => DeferredObjectiveActivePlansV2 = createEmptyActivePlans) => {
  const devices = Array.from({ length: count }, (_, index) => deviceFor(`load-${index + 1}`));
  const settings: DeferredObjectiveRoster = {
    objectivesByDeviceId: Object.fromEntries(devices.map(({ id }) => [id, {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 1, deadlineAtMs: DEADLINE_MS,
    }])),
  };
  const recorder = new DeferredObjectiveActivePlanRecorder({ load, save: () => undefined });
  const roster = new TaskAllocationRoster(() => new Date(START_MS));
  const turns = new TaskPlanningTurns();
  const lane: TaskEvaluationLane = { kind: 'scheduled', turns };
  const powerTracker: PowerTrackerState = {};
  let powerLimits: ScheduledPowerLimits = capacityOnlyPowerLimits(20);
  let drawsBetweenBookings: TaskEvaluationSnapshot['drawsBetweenBookings'] = () => false;
  let priceReads = 0;
  let priceOptimizationEnabled = true;
  let readPrices = (_startMs: number, _endMs: number): PriceHorizonEntry[] => prices();
  let readEnergyIdle: TaskEvaluationReaders['getEnergyIdleState'];
  const needChecks = new CurrentPeriodNeedChecks();
  const readers: TaskEvaluationReaders = {
    ...taskReaderDefaults,
    prefersContinuousCharging: () => false,
    getPrioritiesForDevices: createFixturePriorityQuery(devices.map(({ id }, index) => ({ id, priority: index + 1 }))),
    resolveDeviceExclusion: noDeviceExclusion, getStallClassification: noStallEvidence,
    hasObservedTask: () => false, getDeliveredEnergyKWh: noDeliveredEnergy,
    isReservationSuppressed: noReservationSuppression,
    getEnergyIdleState: (deviceId, deadlineAtMs) => readEnergyIdle?.(deviceId, deadlineAtMs),
    buildPriceHorizon: (startMs, endMs) => { priceReads += 1; return readPrices(startMs, endMs); },
  };
  const preparationGoals = new Map<string, StampedPreparationGoal[]>();
  const budgetOverlays: Array<TaskEvaluationSnapshot['budgetOverlays'][number]> = [];
  const snapshotAt = (nowMs: number): TaskEvaluationSnapshot => {
    roster.observe(devices, nowMs, () => false);
    return {
      nowMs, timeZone: 'UTC', priceBasis: 'planning', drawsBetweenBookings, devices, settings, allocationRoster: roster.read(nowMs),
      profiles: powerTracker, budgetOverlays, preparationGoals, activePlans: recorder.getPlanningSnapshot(),
      priceOptimizationEnabled, powerLimits, hasSolarProduction: false,
      ...(powerLimits.tariffSchedule ? {
        tariffBackground: { timeZone: 'UTC', grossKwhByHour: Array.from({ length: 24 }, () => 0) },
      } : {}),
    };
  };
  const evaluate = (nowMs: number, evaluationLane: TaskEvaluationLane = lane): TaskEvaluationReport[] => (
    buildDeferredObjectiveTaskResults(snapshotAt(nowMs), readers,
      evaluationLane.kind === 'preview' ? evaluationLane : { ...evaluationLane, needChecks })
  );
  const tick = (nowMs: number): TaskEvaluationReport[] => {
    const reports = evaluate(nowMs);
    recorder.observe(reports.map(({ diagnostic }) => diagnostic), nowMs);
    return reports;
  };
  return {
    devices, settings, recorder, evaluate, tick, powerTracker, preparationGoals, budgetOverlays, readers, roster,
    /** What a device's goals hold back for the tasks below it, from its report. */
    heldBack: (report: TaskEvaluationReport, nowMs: number) => {
      const snapshot = snapshotAt(nowMs);
      const deviceById = new Map(snapshot.devices.map((device) => [device.id, device]));
      const task = orderTasksForEvaluation(snapshot, readers, deviceById)
        .find(({ deviceId }) => deviceId === report.diagnostic.deviceId)!;
      return resolveDeviceClaims(report, task, readers, snapshot, nowMs + 2 * 24 * HOUR_MS, false).reservations;
    },
    priceReadCount: () => priceReads,
    setPowerLimits: (limits: ScheduledPowerLimits) => { powerLimits = limits; },
    setPriceRead: (read: typeof readPrices) => { readPrices = read; },
    setDrawsBetweenBookings: (draws: typeof drawsBetweenBookings) => { drawsBetweenBookings = draws; },
    setPriceEnabled: (enabled: boolean) => { priceOptimizationEnabled = enabled; },
    setEnergyIdleRead: (read: typeof readEnergyIdle) => { readEnergyIdle = read; },
  };
};

const createHeatingHarness = (load?: () => DeferredObjectiveActivePlansV2, count = 1) => {
  const home = createHarness(count, load);
  const id = 'load-1';
  home.devices[0] = {
    ...home.devices[0]!, deviceType: 'temperature', steppedLoadProfile: undefined,
    currentTemperature: 17.5, expectedPowerKw: 2,
  };
  const objective = {
    enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 21, deadlineAtMs: DEADLINE_MS,
  } as const;
  home.settings.objectivesByDeviceId[id] = objective;
  home.powerTracker.objectiveProfiles = {
    [id]: {
      updatedAtMs: START_MS,
      lastSample: { observedAtMs: START_MS, value: 17.5 },
      kwhPerUnit: { sampleCount: 50, mean: 0.5, m2: 0, min: 0.5, max: 0.5, confidence: 'high', lastUpdatedMs: START_MS },
      acceptedSamples: 50,
      rejectedSamples: 0,
    },
  };
  return { ...home, id, objective };
};

function createGroupedHarness(load?: () => DeferredObjectiveActivePlansV2) {
  const home = createHeatingHarness(load, 2);
  const now = Date.UTC(2026, 0, 14, 18);
  const deadlineAtMs = now + HOUR_MS;
  const { id } = home;
  home.devices[0] = { ...home.devices[0]!, currentTemperature: 10, expectedPowerKw: 8 };
  home.budgetOverlays.push({ startMs: now, grossBackgroundKWh: 0, backgroundKWh: 0, controlledShareKWh: 1 });
  const user = {
    ...home.objective, deadlineAtMs, targetTemperatureC: 22,
    rescue: { exemptFromBudget: 'always' as const },
    goalIdentity: { version: 1 as const, id: 'user', revision: 1, startsAtMs: now },
  };
  const prepare: StampedPreparationGoal = {
    ...home.objective, deadlineAtMs, targetTemperatureC: 24,
    goalIdentity: { version: 1, id: 'prepare', revision: 1, startsAtMs: now },
    preparation: { scheduleId: 'schedule', occurrenceKey: '2026-01-14|19:00', atMs: deadlineAtMs, mode: 'home' },
  };
  home.settings.objectivesByDeviceId[id] = user;
  home.preparationGoals.set(id, [prepare]);
  // The current-period check reads prices on saved reads too, so count the joint solves themselves.
  const solves = vi.spyOn(groupedPlanning, 'planGroupedDeviceGoals');
  const solvesBefore = solves.mock.calls.length;
  home.setPriceRead(() => prices());
  return { ...home, now, deadlineAtMs, user, prepare, groupSolves: () => solves.mock.calls.length - solvesBefore };
}

const freshIds = (reports: readonly TaskEvaluationReport[]): string[] => reports.flatMap(({ diagnostic: { evaluation } }) => (
  evaluation.planning.kind === 'allocated' && evaluation.planning.plan.frozenRead !== true
    ? [evaluation.deviceId] : []
));

describe('bounded smart-task planning turns', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([0, 1, 2])('projects reservations only for lower-ranked tasks (%i devices)', (count) => {
    const home = createHarness(count);
    for (let i = 0; i < count; ++i) home.tick(START_MS + i * 30_000);
    const order = vi.spyOn(priority, 'orderDeferredObjectives');
    const ranks = vi.spyOn(home.readers, 'getPrioritiesForDevices');
    const validate = vi.spyOn(commitments, 'resolveDeviceCommitment');
    const project = vi.spyOn(priority, 'narrowTaskBookings');
    const allocate = vi.spyOn(horizon, 'planDeferredObjectiveHorizon');
    for (const delay of [60_000, 61_000]) {
      const reports = home.evaluate(START_MS + delay, SERVING_LANE);
      expect(reports).toHaveLength(count);
      expect(freshIds(reports)).toEqual([]);
    }
    expect({
      orders: order.mock.calls.length, rankings: ranks.mock.calls.length,
      validations: validate.mock.calls.length, projections: project.mock.calls.length, solves: allocate.mock.calls.length,
    }).toEqual({
      orders: 2, rankings: count ? 2 : 0, validations: count * 2, projections: Math.max(0, count - 1) * 2, solves: 0,
    });
  });

  it('serves a settled plan and measured satisfaction without running the allocator', () => {
    const home = createHeatingHarness();
    home.settings.objectivesByDeviceId[home.id] = {
      ...home.objective, rescue: { exemptFromBudget: 'always', limitLowerPriorityDevices: 'always' },
    };
    home.tick(START_MS);
    const allocate = vi.spyOn(horizon, 'planDeferredObjectiveHorizon');
    const read = () => home.evaluate(START_MS + 1000, SERVING_LANE)[0]!;
    expect(readDiagnosticPlan(read().diagnostic)?.frozenRead).toBe(true);
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 22 };
    const satisfied = read();
    expect(readDiagnosticPlan(satisfied.diagnostic)?.status).toBe('satisfied');
    expect(satisfied.diagnostic.evaluation.permissions).toEqual({
      budgetExempt: false, limitLowerPriority: false, pauseLowerPriority: false,
    });
    home.setPriceEnabled(false);
    expect(read().diagnostic.evaluation.planning.kind).toBe('inactive');
    expect(allocate).not.toHaveBeenCalled();
  });

  it('narrows a shared heater\'s held bookings to their draw from now, as a single goal\'s are', () => {
    const home = createGroupedHarness();
    const { now } = home;
    home.tick(now);
    // Each booking as [kWh, kW, from, to], in minutes after the plan.
    const held = (minutes: number) => {
      const at = now + minutes * 60_000;
      const [report] = home.evaluate(at, SERVING_LANE);
      return home.heldBack(report!, at).filter(({ admissionOnly }) => !admissionOnly).map((claim) => [
        claim.plannedKWh, claim.admissionPowerKw,
        ...claim.energySegments.flatMap(({ startMs, endMs }) => [(startMs - now) / 60_000, (endMs - now) / 60_000]),
      ]);
    };
    expect(held(0)).toEqual([[6, 8, 0, 45], [1, 8, 45, 52.5]]);
    // Each shared booking used to hold from its own start: [0, 45] at +15 min, and [45, 52.5] at +48 min.
    expect(held(15)).toEqual([[6, 8, 15, 45], [1, 8, 45, 52.5]]);
    expect(held(48)).toEqual([[1, 8, 48, 52.5]]);
  });

  it('gives coexisting goals one turn, one physical reservation and two scoped reports', () => {
    const home = createGroupedHarness();
    const { now, id } = home;
    const reports = home.tick(now);
    expect(freshIds(reports)).toEqual([id]);
    const grouped = reports[0]!;
    expect(grouped.currentAction).toMatchObject({
      startMs: now, endMs: now + 0.75 * HOUR_MS, target: { targetC: 22 },
      witness: { id: 'user' }, permissions: { budgetExempt: true },
    });
    expect(grouped.goals.map(({ projection }) => projection?.shortfallKWh)).toEqual([0, 0]);
    expect(grouped.goals[1]?.diagnostic.run?.goalId).toBe('user');
    expect(grouped.goals.every(({ diagnostic }) => !diagnostic.allocation)).toBe(true);
    expect(home.groupSolves()).toBe(1);
    expect(freshIds(home.tick(now + 30_000))).toEqual(['load-2']);
    expect(home.heldBack(reports[0]!, now).filter((claim) => !claim.admissionOnly)).toMatchObject([
      { plannedKWh: 6, exemptFromBudget: true }, { plannedKWh: 1, exemptFromBudget: false },
    ]);
  });

  it('reports reserve use at the settle exactly as the next saved read does', () => {
    const home = createGroupedHarness();
    const { now, id, user } = home;
    // The user goal starts inside its last-hour reserve. Its 0.5 kWh is the heat booked before it starts.
    const lateUser = { ...user, goalIdentity: { ...user.goalIdentity, startsAtMs: now + HOUR_MS / 2 } };
    home.settings.objectivesByDeviceId[id] = lateUser;
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 21 };
    const settled = home.tick(now)[0]!;
    const saved = home.evaluate(now, SERVING_LANE)[0]!;
    expect([settled.joint?.kind, saved.joint?.kind]).toEqual(['fresh', 'frozen']);
    expect(settled.allocation?.actions[0]).toMatchObject({ startMs: now, plannedKWh: 0.5 });
    const userGoal = ({ goals }: typeof settled) => goals.find(({ objective }) => !objective.preparation)!;
    expect(userGoal(settled).projection).toMatchObject({ shortfallKWh: 0, usesDeadlineReserve: true });
    expect(settled.goals.map(({ projection }) => projection)).toEqual(saved.goals.map(({ projection }) => projection));
    expect(readDiagnosticPlan(userGoal(settled).diagnostic)?.status).toBe('at_risk');
    expect(readDiagnosticPlan(userGoal(saved).diagnostic)?.status).toBe('at_risk');
  });

  it('lets a heater use spare power after it meets the preparation target, within the ordinary booking', () => {
    const home = createGroupedHarness();
    const { now, id, user, prepare } = home;
    home.settings.objectivesByDeviceId[id] = { ...user, targetTemperatureC: 70 };
    home.preparationGoals.set(id, [{ ...prepare, targetTemperatureC: 45 }]);
    // Allowing for the other device's 3 kW leaves only the lowest step to book.
    home.setPowerLimits(capacityOnlyPowerLimits(4.5));
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 50, steppedLoadProfile: steppedProfile };
    home.devices[1] = { ...home.devices[1]!, steppedLoadProfile: steppedProfile };
    const [report] = home.tick(now);
    expect(home.heldBack(report!, now)).toMatchObject([
      { admissionPowerKw: 1.25, plannedKWh: 1, exemptFromBudget: false },
      { admissionPowerKw: 1.25, plannedKWh: 0.25, exemptFromBudget: true },
    ]);

    const heater = steppedInputDevice({ id, selectedStepId: 'low' });
    const admission = (at: number, device = heater) => {
      const group = home.evaluate(at, SERVING_LANE)[0]!;
      return resolveGroupedAdmission(group, device, at, new Set(), everydayWithoutMode);
    };
    const ordinary = admission(now + 1000);
    expect(ordinary).toMatchObject({
      kind: 'planned', deadlineFloorTargetC: 70,
      budgetExempt: false, engageBoost: false, reservesStartupPower: false,
    });
    const { admittedDevices } = applyDeferredAdmissionToInput([heater], new Map([[id, ordinary]]));
    expect(getSteppedLoadNextRestoreStep(admittedDevices[0]!)?.id).toBe('medium');
    const borrowed = steppedInputDevice({ id, selectedStepId: 'low', commandAuthority: false });
    expect(admission(now + 1000, borrowed)).toMatchObject({ maximumStepId: 'low', maximumStepPowerW: 1250 });

    // With the preparation still short, the period is still the cheapest the goals book, so nothing limits it.
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 40 };
    const preparing = admission(now + 2000);
    expect(preparing).toMatchObject({ budgetExempt: false });
    expect(preparing).not.toHaveProperty('maximumStepId');
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 50 };
    expect(admission(now + 0.9 * HOUR_MS)).toMatchObject({
      budgetExempt: true, maximumStepId: 'low', maximumStepPowerW: 1250,
    });
  });

  it.each([true, false])('serves jointly booked battery reservations with an earlier user deadline (%s)', (userFirst) => {
    const home = createGroupedHarness();
    const { id, now, deadlineAtMs, prepare, user } = home;
    const userDeadline = userFirst ? deadlineAtMs : deadlineAtMs + HOUR_MS;
    const preparationDeadline = userFirst ? deadlineAtMs + HOUR_MS : deadlineAtMs;
    const prefixId = 'load-2';
    home.devices[1] = { ...home.devices[0]!, id: prefixId, name: prefixId, currentTemperature: 20 };
    delete home.settings.objectivesByDeviceId[prefixId];
    home.powerTracker.objectiveProfiles![prefixId] = home.powerTracker.objectiveProfiles![id]!;
    home.readers.getPrioritiesForDevices = createFixturePriorityQuery([{ id: prefixId, priority: 1 }, { id, priority: 2 }]);
    home.settings.objectivesByDeviceId[id] = { ...user, deadlineAtMs: userDeadline };
    home.preparationGoals.set(id, [{
      ...prepare, deadlineAtMs: preparationDeadline,
      preparation: { ...prepare.preparation, atMs: preparationDeadline },
      goalIdentity: { ...prepare.goalIdentity, startsAtMs: userFirst ? userDeadline : now },
    }]);
    home.preparationGoals.set(prefixId, [{
      ...prepare, targetTemperatureC: 21, goalIdentity: { ...prepare.goalIdentity, id: 'prefix' },
    }]);

    home.tick(now);
    const atMs = now + 30_000;
    home.tick(atMs);
    const plans = home.recorder.getPlanningSnapshot();
    const allocation = plans.plansByDeviceId[id]?.authority;
    expect(allocation?.goals).toHaveLength(2);
    expect(allocation?.context.roster.map(({ deviceId }) => deviceId)).toEqual([prefixId, id]);
    expect(plans.plansByDeviceId[prefixId]?.authority?.goals).toHaveLength(1);
    const committed = commitments.actionSegments(allocation!);
    const selected = committed.filter(({ startMs }) => startMs < userDeadline);
    expect(selected.length).toBeGreaterThan(0);
    if (userFirst) expect(selected.length).toBeLessThan(committed.length);

    const reader = new ObjectiveTaskReservationSource({
      ...taskSourceDefaults,
      ...home.readers,
      readTrustedObjectiveSettings: () => home.settings,
      readPreparationGoals: () => home.preparationGoals,
      state: { allocationRoster: home.roster },
      getCapacitySettings: () => capacityOnlyPowerLimits(20),
      getDeferredObjectiveActivePlans: () => plans,
      getPowerTracker: () => home.powerTracker,
      getPriceOptimizationEnabled: () => true,
      evSmartTaskSettings: () => undefined,
      getThermalDirection: () => 'heating',
      getChargingPhaseEnvelopes: () => new Map(),
    }, () => home.devices, (device) => ({ ...device, expectedPowerSource: 'manual' }));

    const read = reader.read(atMs, new Set([id, prefixId]));
    expect(read).toEqual({
      kind: 'ready',
      taskDeadlineMsByDeviceId: new Map([[id, userDeadline]]),
      energy: committed.map(({ startMs, endMs, plannedKWh }) => ({ deviceId: id, startMs, endMs, plannedKWh })),
      admission: committed.map(({ startMs, endMs, plannedAdmissionPowerKw }) => ({
        startMs, endMs, admissionPowerKw: plannedAdmissionPowerKw,
      })),
    });

    // Part-way through its first action the device still books that action's
    // energy, and its admission starts from the read, as a single goal's does.
    const [first] = committed;
    const midMs = (Math.max(first!.startMs, atMs) + first!.endMs) / 2;
    const started = reader.read(midMs, new Set([id, prefixId]));
    expect(started).toMatchObject({
      kind: 'ready',
      energy: committed.map(({ startMs, endMs, plannedKWh }) => ({ deviceId: id, startMs, endMs, plannedKWh })),
    });
    // Before, the admission of a shared device's started action still began at the action's own start.
    expect(started.kind === 'ready' && started.admission[0]).toEqual({
      startMs: midMs, endMs: first!.endMs, admissionPowerKw: first!.plannedAdmissionPowerKw,
    });

    if (userFirst) {
      home.devices[0] = { ...home.devices[0]!, currentTemperature: user.targetTemperatureC };
      const later = reader.read(atMs + 1_000, new Set([id, prefixId]));
      expect(later).toMatchObject({
        kind: 'ready',
        energy: committed.filter(({ startMs }) => startMs >= userDeadline)
          .map(({ startMs, endMs, plannedKWh }) => ({ deviceId: id, startMs, endMs, plannedKWh })),
      });
      home.devices[0] = { ...home.devices[0]!, currentTemperature: undefined };
      expect(reader.read(atMs + 1_000, new Set([id, prefixId]))).toEqual({ kind: 'waiting' });
    }

    home.devices[0] = { ...home.devices[0]!, currentTemperature: 25 };
    expect(reader.read(atMs + 1_000, new Set([id, prefixId]))).toEqual({
      kind: 'ready',
      taskDeadlineMsByDeviceId: new Map([[id, userDeadline]]),
      energy: [], admission: [],
    });
  });

  it('proves a 36-hour thermal plan with one user grant and four preparation deadlines in one solve', () => {
    const home = createHeatingHarness();
    const { id } = home;
    const now = Date.UTC(2026, 0, 14, 18);
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 12, expectedPowerKw: 6 };
    const user = {
      ...home.objective, targetTemperatureC: 21, deadlineAtMs: now + 36 * HOUR_MS,
      rescue: { exemptFromBudget: 'always' as const },
      goalIdentity: { version: 1 as const, id: 'user', revision: 1, startsAtMs: now },
    };
    home.settings.objectivesByDeviceId[id] = user;
    home.preparationGoals.set(id, [25, 24, 23, 22].map((targetTemperatureC, i): StampedPreparationGoal => {
      const deadlineAtMs = now + (i + 1) * HOUR_MS;
      return {
        ...home.objective, targetTemperatureC, deadlineAtMs,
        preparation: { scheduleId: `s-${i}`, occurrenceKey: new Date(deadlineAtMs).toISOString(),
          atMs: deadlineAtMs, mode: `Mode ${i}` },
        goalIdentity: { version: 1, id: `p-${i}`, revision: 1, startsAtMs: now },
      };
    }));
    for (let h = 0; h < 36; h += 1) home.budgetOverlays.push({
      startMs: now + h * HOUR_MS, grossBackgroundKWh: 0, backgroundKWh: 0, controlledShareKWh: 0.75,
    });
    const nativePrices = Array.from({ length: 144 }, (_unused, i) => {
      const price = 1 + (i * 7) % 29 + (i >= 24 ? 30 : 0);
      return { startMs: now + i * HOUR_MS / 4, endMs: now + (i + 1) * HOUR_MS / 4, price, moneyPrice: price };
    });
    home.setPriceRead(() => nativePrices);
    const solve = vi.spyOn(goalWindowOptimization, 'optimizeGoalWindows');
    const [report] = home.tick(now);
    expect(solve).toHaveBeenCalledTimes(1);
    expect(report?.allocation?.optimality).toBe('exact');
    expect(report?.allocation?.actions.some(({ sponsor }) => sponsor !== undefined)).toBe(true);
    expect(report?.goals).toHaveLength(5);
  });

  it('lets the user goal learn while an unprofiled heater has compatible preparation', () => {
    const home = createGroupedHarness();
    const { id, now } = home;
    const learned = home.powerTracker.objectiveProfiles;
    home.powerTracker.objectiveProfiles = {};
    const [report] = home.tick(now);
    expect(report).toMatchObject({
      diagnostic: {
        evaluation: { planning: { kind: 'learning' }, targetControl: { kind: 'temperature', value: 22 } },
      },
    });
    expect(report?.diagnostic.allocation).toBeUndefined();
    expect(buildDeferredObjectiveDebugPayload(report!.diagnostic).budgetExemptApplied).toBe(false);
    expect(applyDeferredObjectiveAdmission([report!.diagnostic.evaluation], []).get(id)).toMatchObject({
      kind: 'planned', deadlineFloorTargetC: 22,
      budgetExempt: false, engageBoost: false, reservesStartupPower: false,
    });

    home.powerTracker.objectiveProfiles = learned;
    const [resumed] = home.tick(now + 30_000);
    expect(resumed?.goals.map(({ objective }) => objective.goalIdentity?.id)).toEqual([
      'prepare', 'user',
    ]);
  });

  it.each([0, 30 * 60_000])('uses the earliest preparation with a later start offset of %s ms', (startOffsetMs) => {
    const home = createGroupedHarness();
    const { id, now, deadlineAtMs, prepare } = home;
    home.powerTracker.objectiveProfiles = {};
    home.settings.objectivesByDeviceId[id] = { ...home.user, enabled: false };
    const laterDeadline = deadlineAtMs + HOUR_MS;
    const later = {
      ...prepare, deadlineAtMs: laterDeadline, targetTemperatureC: 26,
      goalIdentity: { ...prepare.goalIdentity, id: 'later', startsAtMs: now + startOffsetMs },
      preparation: { ...prepare.preparation, scheduleId: 'later', occurrenceKey: '2026-01-14|20:00', atMs: laterDeadline },
    };
    home.preparationGoals.set(id, [later, prepare]);
    for (const time of [now, now + 30 * 60_000]) {
      const [report] = home.tick(time);
      expect(report).toMatchObject({
        diagnostic: {
          preparation: prepare.preparation,
          evaluation: { planning: { kind: 'learning' }, targetControl: { kind: 'temperature', value: 24 } },
        },
      });
      expect(report?.diagnostic.allocation).toBeUndefined();
    }
    const [next] = home.tick(deadlineAtMs);
    expect(next).toMatchObject({
      diagnostic: {
        preparation: later.preparation,
        evaluation: { planning: { kind: 'learning' }, targetControl: { kind: 'temperature', value: 26 } },
      },
    });
  });

  it('retains the shared commitment when boot has yet to hydrate the heating rate', () => {
    const first = createGroupedHarness();
    const { id, now } = first;
    first.tick(now);
    const saved = first.recorder.getPlanningSnapshot();
    expect(saved.plansByDeviceId[id]?.authority?.goals).toHaveLength(2);
    const restarted = createGroupedHarness(() => saved);
    const learned = restarted.powerTracker.objectiveProfiles;
    restarted.powerTracker.objectiveProfiles = {};
    const [waiting] = restarted.tick(now + 30_000);
    expect(waiting?.joint).toMatchObject({ kind: 'waiting' });
    expect(restarted.recorder.getPlanningSnapshot().plansByDeviceId[id]?.authority)
      .toEqual(saved.plansByDeviceId[id]?.authority);

    restarted.powerTracker.objectiveProfiles = learned;
    const [restored] = restarted.evaluate(now + 31_000, SERVING_LANE);
    expect(restored).toMatchObject({ joint: { kind: 'frozen' }, currentAction: { target: { targetC: 22 } } });
  });

  /** The first harness's saved plans, through the store, with each saved action rewritten by `rewrite`. */
  const restartThroughStore = (
    first: ReturnType<typeof createGroupedHarness>, rewrite: (action: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    createActivePlanStore(db).write(first.recorder.getPlanningSnapshot());
    const sql = 'SELECT plan_json FROM deferred_objective_active_plans WHERE device_id = ?';
    const row = JSON.parse((db.prepare(sql).get(first.id) as { plan_json: string }).plan_json);
    row.authority.actions = row.authority.actions.map(rewrite);
    db.prepare('UPDATE deferred_objective_active_plans SET plan_json = ? WHERE device_id = ?')
      .run(JSON.stringify(row), first.id);
    const loaded = createActivePlanStore(db).read()!;
    db.close();
    return { loaded, home: createGroupedHarness(() => loaded) };
  };

  it('withdraws a cheaper-hours pause when its future sponsor loses the grant within the quarter', () => {
    const configure = (home: ReturnType<typeof createGroupedHarness>, currentTemperature: number) => {
      const { id, now, prepare, user, budgetOverlays, devices, settings, preparationGoals } = home;
      const deadlineAtMs = now + 3 * HOUR_MS;
      budgetOverlays.length = 0;
      devices[0] = { ...devices[0]!, currentTemperature, expectedPowerKw: 1.25 };
      settings.objectivesByDeviceId[id] = { ...user, targetTemperatureC: 24, deadlineAtMs };
      preparationGoals.set(id, [{
        ...prepare, deadlineAtMs, preparation: { ...prepare.preparation, atMs: deadlineAtMs },
      }]);
      home.setPriceRead(() => [10, 10, 10].map((price, i) => ({
        startMs: now + i * HOUR_MS, endMs: now + (i + 1) * HOUR_MS, price, moneyPrice: price,
      })));
    };
    const first = createGroupedHarness();
    const { id, now } = first;
    configure(first, 20);
    first.tick(now);
    const { home } = restartThroughStore(first, (action) => (
      action.startMs === now + HOUR_MS && Number(action.plannedKWh) > 0 ? { ...action, sponsor: 1 } : action
    ));
    configure(home, 22.75);
    home.setPriceRead(() => [10, 1, 10].map((price, i) => ({
      startMs: now + i * HOUR_MS, endMs: now + (i + 1) * HOUR_MS, price, moneyPrice: price,
    })));
    const [before] = home.evaluate(now + 1000, SERVING_LANE);
    expect(before?.currentAction?.sponsor).toBeUndefined();
    expect(before?.allocation?.actions).toContainEqual(expect.objectContaining({ sponsor: 1, plannedKWh: 0.75 }));
    expect(readDiagnosticPlan(before?.diagnostic)?.claimReason).toBe('cheaper_periods');

    home.devices[0] = { ...home.devices[0]!, currentTemperature: 23.5 };
    home.readers.hasObservedTask = (deviceId) => deviceId === id;
    home.readers.getStallClassification = () => ({
      classification: 'near_target_idle', classifiedAgainstTargetValue: 24, temperatureGapC: 0.5,
    });
    const [after] = home.evaluate(now + 2000, SERVING_LANE);
    expect(after?.currentAction).toEqual(before?.currentAction);
    expect(after?.goals[1]?.diagnostic.evaluation.completion.kind).toBe('accepted_near_target');
    expect(after?.replan).toBe(true);
    expect(after?.allocation?.actions.some(({ sponsor }) => sponsor !== undefined)).toBe(false);
    expect(readDiagnosticPlan(after?.diagnostic)?.currentHourClaim).toBe('claimed');
  });

  it('serves a row saved with each action\'s grants exactly as the same plan without a restart', () => {
    const first = createGroupedHarness();
    const { now, id } = first;
    first.tick(now);
    const grants = (budgetExempt: boolean) => ({ budgetExempt, limitLowerPriority: false, pauseLowerPriority: false });
    const { loaded, home } = restartThroughStore(first, (action) => ({
      ...action, permissions: grants(action.sponsor !== undefined),
    }));
    expect(loaded.plansByDeviceId[id]?.authority?.actions.some((action) => 'permissions' in action)).toBe(false);
    for (const at of [now + 1, now + 0.75 * HOUR_MS]) {
      const [restored] = home.evaluate(at, SERVING_LANE);
      const [held] = first.evaluate(at, SERVING_LANE);
      expect(restored!.joint).toMatchObject({ kind: 'frozen' });
      expect(restored!.currentAction).toEqual(held!.currentAction);
      expect(home.heldBack(restored!, at)).toEqual(first.heldBack(held!, at));
    }
    const [sponsored] = home.evaluate(now + 1, SERVING_LANE);
    expect(sponsored!.currentAction).toMatchObject({ witness: { id: 'user' }, permissions: grants(true) });
    expect(home.heldBack(sponsored!, now + 1).filter((claim) => !claim.admissionOnly)).toMatchObject([
      { plannedKWh: 6, exemptFromBudget: true }, { plannedKWh: 1, exemptFromBudget: false },
    ]);
  });

  it('serves an action whose sponsor holds no grants without any', () => {
    const first = createGroupedHarness();
    const { now, id } = first;
    first.tick(now);
    // The goals are in id order, so the preparation is goal 0; it holds the ordinary 24 °C booking's level.
    const { loaded, home } = restartThroughStore(first, (action) => (
      action.sponsor === undefined && action.plannedKWh as number > 0 ? { ...action, sponsor: 0 } : action
    ));
    const saved = loaded.plansByDeviceId[id]?.authority?.actions;
    expect(saved).toMatchObject([
      { sponsor: 1, target: { targetC: 22 } }, { sponsor: 0, target: { targetC: 24 } }, { plannedKWh: 0 },
    ]);
    expect(saved?.[2]).not.toHaveProperty('sponsor');
    const [report] = home.evaluate(now + 0.75 * HOUR_MS, SERVING_LANE);
    expect(report!.currentAction).toMatchObject({
      target: { targetC: 24 }, witness: { id: 'prepare' },
      permissions: { budgetExempt: false, limitLowerPriority: false, pauseLowerPriority: false },
    });
    expect(report!.replan).toBeUndefined();
  });

  it('replays the exact grant boundary on restart and waits on a revised sponsor without allocating', () => {
    const first = createGroupedHarness();
    const { now, id } = first;
    first.tick(now);
    const home = createGroupedHarness(() => first.recorder.getPlanningSnapshot());
    const serve = (at: number) => home.evaluate(at, SERVING_LANE)[0]!;
    expect(serve(now + 1)).toMatchObject({
      joint: { kind: 'frozen' }, currentAction: { target: { targetC: 22 }, witness: { id: 'user' } },
    });
    const ordinary = serve(now + 0.75 * HOUR_MS);
    expect(ordinary.currentAction).toMatchObject({ target: { targetC: 24 }, permissions: { budgetExempt: false } });
    expect(ordinary.currentAction).not.toHaveProperty('witness');
    // The booked energy is delivered by now; the room keeps its target to the deadline.
    const keepsWarm = serve(now + 0.9 * HOUR_MS);
    expect(keepsWarm.currentAction).toMatchObject({
      plannedKWh: 0, target: { targetC: 24 }, permissions: { budgetExempt: false },
    });
    expect(keepsWarm.currentAction).not.toHaveProperty('stepId');
    const revised = { ...home.user, goalIdentity: { ...home.user.goalIdentity, revision: 2 } };
    home.settings.objectivesByDeviceId[id] = revised;
    const stale = serve(now + 1);
    expect(stale.joint?.kind).toBe('waiting');
    expect(stale.currentAction).toBeUndefined();
    expect(stale.goals.every(({ diagnostic: { evaluation } }) => !evaluation.permissions.budgetExempt)).toBe(true);
    expect(home.groupSolves()).toBe(0);
  });

  it('withdraws a satisfied sponsor and retains the independently ordinary continuation', () => {
    const home = createGroupedHarness();
    const { now } = home;
    home.tick(now);
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 22 };
    const [report] = home.evaluate(now + 30_000, SERVING_LANE);
    // The met user goal keeps its target at 0 kWh, without its grant, until the replan.
    expect(report!.currentAction).toMatchObject({
      plannedKWh: 0, target: { targetC: 22 }, permissions: { budgetExempt: false },
    });
    expect(report!.currentAction).not.toHaveProperty('witness');
    expect(report).toMatchObject({ replan: true });
    expect(report!.allocation?.actions).toMatchObject([
      { plannedKWh: 0, target: { targetC: 22 } },
      { plannedKWh: 1, target: { targetC: 24 } },
      { plannedKWh: 0, target: { targetC: 24 } },
    ]);
    expect(report!.allocation?.actions.every(({ sponsor }) => sponsor === undefined)).toBe(true);
    expect(home.heldBack(report!, now + 30_000).filter((claim) => !claim.admissionOnly)).toMatchObject([
      { plannedKWh: 1, exemptFromBudget: false },
    ]);
    expect(report!.goals[1]?.diagnostic.evaluation.completion.kind).toBe('target_reached');
    expect(home.groupSolves()).toBe(1);
  });

  it('withdraws the grant of a sponsor accepted near its target and keeps its room warm until the replan', () => {
    const home = createGroupedHarness();
    const { now, id } = home;
    home.tick(now);
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 21.5 };
    home.readers.hasObservedTask = (deviceId) => deviceId === id;
    home.readers.getStallClassification = (deviceId) => (deviceId === id ? {
      classification: 'near_target_idle', classifiedAgainstTargetValue: 22, temperatureGapC: 0.5,
    } : undefined);
    const [report] = home.evaluate(now + 30_000, SERVING_LANE);
    const group = report!;
    expect(group.goals[1]?.diagnostic.evaluation.completion.kind).toBe('accepted_near_target');
    expect(group.currentAction).toMatchObject({
      plannedKWh: 0, target: { targetC: 22 }, permissions: { budgetExempt: false },
    });
    expect(group.currentAction).not.toHaveProperty('witness');
    expect(group).toMatchObject({ replan: true });
    expect(group.allocation?.actions.every(({ sponsor }) => sponsor === undefined)).toBe(true);
    expect(home.heldBack(report!, now + 30_000).every(({ exemptFromBudget }) => !exemptFromBudget)).toBe(true);
    expect(home.groupSolves()).toBe(1);
  });

  it.each(['preparation', 'user', 'both'])('keeps a warm room at 0 kWh without permissions or reservation: %s', (goals) => {
    const home = createGroupedHarness();
    const { id, now, prepare, user } = home;
    const deadlineAtMs = now + 3 * HOUR_MS;
    const rescue = {
      exemptFromBudget: 'always', limitLowerPriorityDevices: 'always', pauseLowerPriorityDevices: 'always',
    } as const;
    home.budgetOverlays.length = 0;
    home.settings.objectivesByDeviceId[id] = { ...user, targetTemperatureC: 24, rescue, deadlineAtMs, enabled: goals !== 'preparation' };
    home.preparationGoals.set(id, goals === 'user' ? [] : [{
      ...prepare, deadlineAtMs, preparation: { ...prepare.preparation, atMs: deadlineAtMs },
    }]);
    home.readers.hasClaimedPeriod = () => true;
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 24 };
    for (const at of [now, now + 30_000, now + HOUR_MS + 30_000]) {
      const report = home.tick(at)[0]!;
      const plan = readDiagnosticPlan(report.diagnostic);
      expect(plan).toMatchObject({ currentHourClaim: 'claimed', claimReason: 'booked_without_energy', status: 'satisfied' });
      expect(plan?.plannedBuckets.at(-1)?.endMs).toBe(deadlineAtMs);
      const decision = report.joint
        ? resolveGroupedAdmission(report, buildPlanInputDevice({ id }), at, new Set(), everydayWithoutMode)
        : applyDeferredObjectiveAdmission([report.diagnostic.evaluation], []).get(id);
      expect(decision).toMatchObject({
        kind: 'planned', deadlineFloorTargetC: 24,
        budgetExempt: false, engageBoost: false, reservesStartupPower: false,
      });
      if (report.joint) expect(home.heldBack(report, at)).toEqual([]);
    }
  });

  it.each([55, 50])('recovers a skipped dear action without a reserve booking when the user target is %i °C', (
    userTargetC,
  ) => {
    const home = createGroupedHarness();
    const { id, now, prepare, user } = home;
    const quarter = HOUR_MS / 4;
    const deadlineAtMs = now + 7 * quarter;
    const steppedLoadProfile = { steps: [
      { id: 'low', planningPowerW: 1250 }, { id: 'middle', planningPowerW: 3750 }, { id: 'high', planningPowerW: 5000 },
    ] };
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 50.1, steppedLoadProfile };
    home.devices[1] = {
      ...home.devices[1]!, expectedPowerKw: 2, steppedLoadProfile: { steps: [{ id: 'run', planningPowerW: 2000 }] },
    };
    delete home.settings.objectivesByDeviceId['load-2'];
    home.settings.objectivesByDeviceId[id] = { ...user, rescue: {}, targetTemperatureC: userTargetC, deadlineAtMs };
    home.preparationGoals.set(id, [{
      ...prepare, targetTemperatureC: 55, deadlineAtMs, preparation: { ...prepare.preparation, atMs: deadlineAtMs },
    }]);
    // Six kW is available live. Holding room for the lower device books the 3.75 kW step.
    home.setPowerLimits(capacityOnlyPowerLimits(6));
    home.budgetOverlays.splice(0, 1,
      { startMs: now, grossBackgroundKWh: 0, backgroundKWh: 0, controlledShareKWh: null },
      { startMs: now + HOUR_MS, grossBackgroundKWh: 6, backgroundKWh: 6, controlledShareKWh: null });
    home.setPriceRead(() => [100, 70, 40, 100, 100, 100, 100].map((price, i) => ({
      startMs: now + i * quarter, endMs: now + (i + 1) * quarter, price, moneyPrice: price,
    })));

    const [report] = home.tick(now);
    expect(report?.allocation?.actions.map(({ startMs, endMs, stepId }) => ({
      start: (startMs - now) / 60_000, end: (endMs - now) / 60_000, stepId,
    }))).toEqual([
      { start: 0, end: 9.2, stepId: 'middle' },
      { start: 15, end: 30, stepId: 'middle' },
      { start: 30, end: 45, stepId: 'middle' },
    ]);
    const heater = steppedInputDevice({ id, selectedStepId: 'low', steppedLoadProfile });
    const admissionAt = (at: number) => resolveGroupedAdmission(
      home.evaluate(at, SERVING_LANE)[0]!, heater, at, new Set(), everydayWithoutMode,
    );
    expect(report?.goals.map(({ diagnostic }) => readDiagnosticPlan(diagnostic)?.claimReason))
      .toEqual(['cheaper_periods', 'cheaper_periods']);
    const tracker = new TaskDeliveryTracker(() => undefined);
    for (const { diagnostic, objective } of report!.goals) {
      const facts = resolveTaskDeliveryFacts(diagnostic, { kind: 'permitted' }, true, { kind: 'none' }, now);
      expect(facts.obligation).toBe(objective.preparation || userTargetC === 55 ? 'deferred' : 'satisfied');
      tracker.observe(diagnostic, facts, now);
      expect(tracker.hasClaimedPeriod(id, objective)).toBe(false);
    }
    expect(admissionAt(now)).toMatchObject({
      kind: 'idle', holdCause: 'cheaper_hours', deadlineFloorTargetC: 55, budgetExempt: false,
      modePreparationTemperature: { kind: 'claimed', target: { targetC: 55 } },
    });
    const raised = admissionAt(now + quarter);
    expect(raised.kind).toBe('planned');
    expect(raised).not.toHaveProperty('maximumStepId');
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 52.6 };
    expect(admissionAt(now + 2 * quarter).kind).toBe('planned');
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 55 };
    const [met] = home.evaluate(now + 3 * quarter, SERVING_LANE);
    expect(met?.goals.map(({ diagnostic }) => diagnostic.evaluation.completion.kind))
      .toEqual(['target_reached', 'target_reached']);
  });

  // Covered by the two cheap hours, so the dear hour's booking is given up.
  const sharedPreparations = (targets: readonly number[]) => {
    const home = createGroupedHarness();
    const { id, now, prepare } = home;
    const deadlineAtMs = now + 4 * HOUR_MS;
    home.budgetOverlays.length = 0;
    home.devices[0] = {
      ...home.devices[0]!, currentTemperature: 50, steppedLoadProfile: steppedProfile, expectedPowerKw: 3,
    };
    home.devices[1] = { ...home.devices[1]!, steppedLoadProfile: steppedProfile };
    home.setPowerLimits(capacityOnlyPowerLimits(4.5));
    delete home.settings.objectivesByDeviceId[id];
    home.preparationGoals.set(id, targets.map((targetTemperatureC) => ({
      ...prepare, targetTemperatureC, deadlineAtMs,
      goalIdentity: { ...prepare.goalIdentity, id: `prepare-${targetTemperatureC}` },
      preparation: { ...prepare.preparation, atMs: deadlineAtMs },
    })));
    home.setPriceRead(() => [5, 1, 1, 9].map((price, i) => ({
      startMs: now + i * HOUR_MS, endMs: now + (i + 1) * HOUR_MS, price, moneyPrice: price,
    })));
    home.tick(now);
    return { home, now, report: home.evaluate(now, SERVING_LANE)[0]! };
  };

  it('leaves the mode in charge when preparations sharing a heater give up a dear booking, as a single one does', () => {
    const heater = steppedInputDevice({ id: 'load-1', selectedStepId: 'low' });
    const single = sharedPreparations([58]);
    const shared = sharedPreparations([58, 59]);
    for (const { report } of [single, shared]) {
      expect(report.goals.map(({ diagnostic }) => readDiagnosticPlan(diagnostic)?.claimReason))
        .toEqual(report.goals.map(() => 'cheaper_periods'));
    }
    const alone = resolveModePreparationAdmission(single.report.diagnostic, heater, single.now);
    expect(alone?.kind).toBe('ordinary');
    expect(shared.report.joint).toBeDefined();
    expect(resolveGroupedAdmission(shared.report, heater, shared.now, new Set(), everydayWithoutMode)).toEqual(alone);
  });

  it('leaves the mode in charge before a joint booking, unless the action was withdrawn', () => {
    const home = createGroupedHarness();
    const { id, now, prepare, user } = home;
    const deadlineAtMs = now + 3 * HOUR_MS;
    home.budgetOverlays.length = 0;
    home.settings.objectivesByDeviceId[id] = { ...user, deadlineAtMs };
    home.preparationGoals.set(id, [{
      ...prepare, deadlineAtMs, preparation: { ...prepare.preparation, atMs: deadlineAtMs },
    }]);
    home.setPriceRead(() => [10, 1, 1].map((price, i) => ({
      startMs: now + i * HOUR_MS, endMs: now + (i + 1) * HOUR_MS, price, moneyPrice: price,
    })));
    const report = home.tick(now)[0]!;
    expect(report.currentAction).toBeUndefined();
    expect(report.allocation?.actions.length).toBeGreaterThan(0);
    const heater = buildPlanInputDevice({ id });
    expect(resolveGroupedAdmission(report, heater, now, new Set(), () => true))
      .toEqual({ kind: 'ordinary', budgetExempt: false });
    expect(resolveGroupedAdmission({ ...report, replan: true }, heater, now, new Set(), () => true).kind).toBe('idle');
  });

  it('waits without a grant or reservation when preparation and user goals use different progress bases', () => {
    const home = createGroupedHarness();
    const { id, user, now } = home;
    home.settings.objectivesByDeviceId[id] = { ...user, kind: 'energy', targetEnergyKWh: 4 };
    const [report] = home.tick(now);
    expect(report!.joint).toMatchObject({ kind: 'waiting', reason: 'mixed_goal_kinds' });
    expect(report!.currentAction).toBeUndefined();
    expect(report!.diagnostic.allocation).toBeUndefined();
    expect(home.heldBack(report!, now)).toEqual([]);
  });

  it.each([
    ['accepted', { kind: 'accepted' }],
    ['reopened', { kind: 'reopened', sinceMs: Date.UTC(2026, 0, 14, 18, 1) }],
  ] as const)('plans a shared device the same whether or not it reports an energy-idle state: %s', (_case, state) => {
    const run = (idleCapable: boolean) => {
      const home = createGroupedHarness();
      const { id, now, user, prepare } = home;
      const prepDeadline = now + 4 * HOUR_MS;
      home.budgetOverlays.length = 0;
      home.devices[0] = { ...home.devices[0]!, currentTemperature: 50, expectedPowerKw: 2, energyIdleCapable: idleCapable };
      // An energy user goal with the later deadline beside a temperature preparation.
      const energyUser = {
        enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 4, deadlineAtMs: now + 5 * HOUR_MS,
        goalIdentity: user.goalIdentity,
      } as const;
      home.settings.objectivesByDeviceId[id] = energyUser;
      home.preparationGoals.set(id, [{
        ...prepare, targetTemperatureC: 60, deadlineAtMs: prepDeadline, preparation: { ...prepare.preparation, atMs: prepDeadline },
      }]);
      home.settings.objectivesByDeviceId['load-2'] = {
        enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 5, deadlineAtMs: now + 5 * HOUR_MS,
      };
      home.setPowerLimits(capacityOnlyPowerLimits(3));
      home.setEnergyIdleRead((deviceId) => (deviceId === id ? state : undefined));
      const reports = [home.tick(now), home.tick(now + 30_000), home.evaluate(now + 5 * 60_000, SERVING_LANE)];
      return { reports, plans: home.recorder.getPlanningSnapshot() };
    };
    const reported = run(true);
    // The joint allocator has no energy-idle posture: the idle report neither moves the
    // device onto available power nor drops the lower task's replaceCommitment.
    expect(reported).toEqual(run(false));
    expect(reported.reports[1]![1]!.diagnostic.replaceCommitment).toBe(true);
  });

  it('previews and waits on a shared heater in the allocation context a lone heater gets', () => {
    const home = createGroupedHarness();
    const { id, now } = home;
    const contextKind = (report: TaskEvaluationReport) => report.diagnostic.allocationContext?.kind;
    const preview = () => home.evaluate(now + 60_000, { kind: 'preview', candidateDeviceId: id })[0]!;
    // Before one evaluation served both kinds of device, these read 'revision', and
    // nothing on the waiting reports.
    expect(contextKind(preview())).toBe('topology');
    home.tick(now);
    expect(contextKind(preview())).toBe('topology');
    home.setPriceEnabled(false);
    expect(contextKind(home.evaluate(now + 2 * 60_000, SERVING_LANE)[0]!)).toBe('revision');
    expect(contextKind(preview())).toBe('topology');
  });

  // The cheap bookings hold 6 kWh at full power. A 60 °C preparation needs 5 kWh
  // and can skip both dear hours. A 63 °C preparation needs 6.5 kWh and starts at
  // the booked step, until enough heat has been delivered to finish in the cheap hours.
  it.each([[60, 0], [63, 1.25]])('meets a shared stepped heater’s %i °C preparation with an initial draw of %i kW', (
    targetC, initialPowerKw,
  ) => {
    const home = createGroupedHarness();
    const { id, now, user, prepare } = home;
    const deadlineAtMs = now + 5 * HOUR_MS;
    home.budgetOverlays.length = 0;
    home.setPowerLimits(capacityOnlyPowerLimits(4.5));
    home.devices[1] = { ...home.devices[1]!, steppedLoadProfile: steppedProfile };
    home.settings.objectivesByDeviceId[id] = { ...user, rescue: undefined, targetTemperatureC: 55, deadlineAtMs };
    home.preparationGoals.set(id, [{
      ...prepare, targetTemperatureC: targetC, deadlineAtMs, preparation: { ...prepare.preparation, atMs: deadlineAtMs },
    }]);
    home.setPriceRead(() => [5, 6, 1, 1, 9].map((price, index) => ({
      startMs: now + index * HOUR_MS, endMs: now + (index + 1) * HOUR_MS, price, moneyPrice: price,
    })));
    const heater = steppedInputDevice({ id, selectedStepId: 'max' });
    const stepMs = 5 * 60_000;
    let temperature = 50;
    const admittedKw: number[] = [];
    for (let at = now; at < deadlineAtMs; at += stepMs) {
      home.devices[0] = {
        ...home.devices[0]!, currentTemperature: temperature, steppedLoadProfile: steppedProfile, expectedPowerKw: 3,
      };
      const report = home.tick(at).find(({ diagnostic }) => diagnostic.deviceId === id)!;
      const decision = resolveGroupedAdmission(report, heater, at, new Set(), everydayWithoutMode);
      const powerKw = decision.kind === 'planned' ? (decision.maximumStepPowerW ?? 3000) / 1000 : 0;
      admittedKw.push(powerKw);
      temperature = Math.min(targetC, temperature + powerKw * (stepMs / HOUR_MS) / 0.5);
    }
    expect(admittedKw[0]).toBe(initialPowerKw);
    expect(admittedKw.slice(0, 24)).toContain(0);
    expect(Math.max(...admittedKw.slice(0, 24))).toBe(initialPowerKw);
    expect(admittedKw.slice(24, 36)).toContain(3);
    expect(temperature).toBe(targetC);
  });

  it('restores both goal views from one shared commitment when preparation owns the later deadline', () => {
    const home = createGroupedHarness();
    const { user, prepare, id, now, deadlineAtMs } = home;
    home.devices[0] = { ...home.devices[0]!, expectedPowerKw: 4 };
    const laterPreparation = {
      ...prepare, deadlineAtMs: deadlineAtMs + HOUR_MS,
      preparation: { ...prepare.preparation, occurrenceKey: '2026-01-14|20:00', atMs: deadlineAtMs + HOUR_MS },
    };
    home.preparationGoals.set(id, [laterPreparation]);
    const [report] = home.tick(now);
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = createActivePlanStore(db);
    const persistence = createActivePlanPersistence(store);
    const recorder = new DeferredObjectiveActivePlanRecorder(persistence);
    recorder.observe([report!.diagnostic], now);
    recorder.flushIfDirty();
    const restarted = new DeferredObjectiveActivePlanRecorder(persistence);
    const snapshot = restarted.getPlanningSnapshot();
    expect(Object.keys(snapshot.plansByDeviceId)).toEqual([id]);
    const record = snapshot.plansByDeviceId[id]!;
    expect(record.preparation?.atMs).toBe(deadlineAtMs + HOUR_MS);
    expect(record.latest?.hours.at(-1)?.endsAtMs).toBeGreaterThan(deadlineAtMs);
    const view = (goal = user) => userPlanReports(snapshot, {
      status: 'resolved', settings: { objectivesByDeviceId: { [id]: goal } },
    }, () => false, restarted.getUserGoalDiagnostic.bind(restarted));
    const plans = assembleActivePlansUiView(view(), undefined, () => 0, () => true, { simulation: false, devices: [] });
    expect(plans.plansByDeviceId[id]?.report.pause).toBe('temperature_hold');
    const visible = plans.plansByDeviceId[id]!;
    expect(visible).toMatchObject({
      targetValue: 22, deadlineAtMs, creditedKWh: 4, shortfallKWh: 2,
      latest: { energyNeededKWh: 6, planStatus: 'cannot_meet' },
    });
    expect(visible.latest!.hours.every(({ endsAtMs }) => endsAtMs <= deadlineAtMs)).toBe(true);
    expect(JSON.stringify(visible)).not.toContain('prepare');
    expect(visible).not.toHaveProperty('authority');
    expect(visible).not.toHaveProperty('preparation');
    expect(view({ ...user, goalIdentity: { ...user.goalIdentity, revision: 2 } })).toEqual([]);
    expect(view({ ...user, goalIdentity: { ...user.goalIdentity, id: 'replacement' } })).toEqual([]);

    home.devices[0] = { ...home.devices[0]!, currentTemperature: 22 };
    const [later] = home.evaluate(now + 30_000);
    const latestUser = later!.goals.find(({ objective }) => !objective.preparation)!;
    const history = readObservedPlan(snapshot.plansByDeviceId[id], latestUser.diagnostic);
    expect(history?.latest).toEqual(visible.latest);
    expect(history?.deadlineAtMs).toBe(deadlineAtMs);
    expect(readObservedPlan(snapshot.plansByDeviceId[id], {
      ...latestUser.diagnostic, goalRevision: { key: 'replacement', startsAtMs: now },
    })).toBeUndefined();
    restarted.observe([later!.diagnostic], now + 30_000, [latestUser.diagnostic]);
    expect(view()[0]?.plan).toMatchObject({
      liveCompletion: { kind: 'satisfied' }, latest: { planStatus: 'cannot_meet' },
    });
    expect(later!.diagnostic.evaluation.completion.kind).toBe('unmet');

    const preview = (goalKey: string) => readSmartModePreparationPreview([{
      goalKey, deviceId: id, deviceName: 'Heater', targetC: 24, atRisk: false,
    }], { ...laterPreparation.preparation, at: '20:00' }, snapshot, { [id]: 20 }, now);
    expect(preview(planningGoalKey(laterPreparation))).toEqual([
      expect.objectContaining({ state: expect.stringMatching(/^(estimated|preparing)$/), targetC: 24 }),
    ]);
    expect(preview('other occurrence')).toMatchObject([{ state: 'awaiting_booking' }]);

    const damaged = { ...record.authority!.userProjection!, actionIndices: [0, 0] };
    store.write({ version: 2, plansByDeviceId: {
      [id]: { ...record, authority: { ...record.authority!, userProjection: damaged } },
    } });
    const read = store.read()!;
    expect(read.plansByDeviceId[id]!.authority?.actions).toEqual(record.authority!.actions);
    expect(userPlanReports(read, {
      status: 'resolved', settings: { objectivesByDeviceId: { [id]: user } },
    }, () => false, () => undefined)).toEqual([]);
    db.close();
  });

  it('commits exact private actions atomically and withholds mismatched authority on restart', () => {
    const home = createHarness(1);
    const id = 'load-1';
    const [report] = home.tick(START_MS);
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = createActivePlanStore(db);
    const recorder = new DeferredObjectiveActivePlanRecorder(createActivePlanPersistence(store));
    recorder.observe([report.diagnostic], START_MS);
    recorder.flushIfDirty();
    const saved = store.read()!.plansByDeviceId[id]!;
    expect(saved.authority?.actions[0]).toMatchObject({
      startMs: START_MS, plannedAdmissionPowerKw: 1, stepId: 'run', sponsor: 0,
    });
    const key = planningGoalKey(home.settings.objectivesByDeviceId[id]!);
    const context = saved.authority!.context;
    expect(saved.latest?.allocationContext).toEqual(context);
    const steps = [{ id: 'run', admissionPowerKw: 1, usefulPowerKw: 1 }];
    expect(resolveDeviceCommitment(saved, [key], context, steps).kind).toBe('accepted');
    expect(resolveDeviceCommitment(saved, [key], context, []).kind).toBe('accepted');
    expect(resolveDeviceCommitment(saved, ['replacement'], context, steps).kind).toBe('waiting');
    expect(resolveDeviceCommitment(saved, [key], { ...context, roster: [] }, steps).kind).toBe('waiting');
    expect(resolveDeviceCommitment(saved, [key], context, [{ ...steps[0]!, admissionPowerKw: 2 }]).kind)
      .toBe('waiting');
    const publicView = assembleActivePlansUiView(userPlanReports(recorder.getPlanningSnapshot(), {
      status: 'resolved', settings: home.settings,
    }, () => false, () => undefined), undefined, () => 0, () => false, { simulation: false, devices: [] });
    expect(publicView.plansByDeviceId[id]).not.toHaveProperty('authority');
    expect(recorder.getActivePlansSnapshot().plansByDeviceId[id]).not.toHaveProperty('authority');
    expect(recorder.getActivePlan(id)).not.toHaveProperty('authority');
    const sql = 'SELECT plan_json FROM deferred_objective_active_plans WHERE device_id = ?';
    const row = db.prepare(sql).get(id) as { plan_json: string };
    const { plan, authority, version } = JSON.parse(row.plan_json);
    expect(version).toBe(2);
    expect(plan).not.toHaveProperty('authority');
    const [action, ...other] = authority.actions;
    for (const damaged of [
      undefined, { ...authority, revision: 99 }, { ...authority, context: 'other' },
      ...[{ plannedKWh: 0.4 }, { sponsor: 1 }, { plannedAdmissionPowerKw: 2 }]
        .map((change) => ({ ...authority, actions: [{ ...action, ...change }, ...other] })),
    ]) {
      db.prepare('UPDATE deferred_objective_active_plans SET plan_json = ? WHERE device_id = ?')
        .run(JSON.stringify({ version, plan: { ...plan, authority }, authority: damaged }), id);
      const unverified = createActivePlanStore(db).read()!.plansByDeviceId[id]!;
      expect(unverified.latest?.hours).toEqual(saved.latest!.hours);
      expect(resolveDeviceCommitment(unverified, [key], context, steps).kind).toBe('waiting');
    }
    db.close();
  });

  it('does not increase newly allocated work to a previous floor when remaining need falls', () => {
    const home = createHeatingHarness();
    home.tick(START_MS);
    const previous = home.recorder.getPlanningSnapshot().plansByDeviceId[home.id]!;
    expect(previous.authority).toBeDefined();
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 20.5 };
    const [report] = home.tick(START_MS + HOUR_MS);
    const saved = home.recorder.getPlanningSnapshot().plansByDeviceId[home.id]!;
    const total = (work: typeof saved) => work.latest!.hours.reduce((sum, hour) => sum + hour.plannedKWh, 0);
    expect(total(saved)).toBeLessThan(total(previous));
    expect(total(saved)).toBeCloseTo(readDiagnosticPlan(report.diagnostic)!.plannedUsefulEnergyKWh);
    expect(saved.authority!.revision).toBe(saved.latest!.revision);
    expect(commitments.actionSegments(saved.authority!).reduce((sum, segment) => sum + segment.plannedKWh, 0))
      .toBeCloseTo(total(saved));
  });

  it('withholds legacy work and grants until a fresh turn, even within a settled generation', () => {
    const home = createHarness(1);
    const id = 'load-1';
    const original = home.settings.objectivesByDeviceId[id]!;
    home.settings.objectivesByDeviceId[id] = { ...original, rescue: { exemptFromBudget: 'always' } };
    home.tick(START_MS);
    home.settings.objectivesByDeviceId[id] = original;
    const revoked = home.evaluate(START_MS + 1_000, SERVING_LANE)[0]!;
    expect(revoked.diagnostic.evaluation.planning).toEqual({ kind: 'awaiting_plan', device: 'replanning' });
    expect(revoked.diagnostic.evaluation.permissions.budgetExempt).toBe(false);
    expect(freshIds(home.tick(START_MS + 30_000))).toEqual([id]);
    const legacy = home.recorder.getActivePlansSnapshot();
    const restarted = createHarness(1, () => legacy);
    const now = START_MS + 60_000;
    expect(restarted.evaluate(now, SERVING_LANE)[0]!.diagnostic.evaluation.planning)
      .toEqual({ kind: 'awaiting_plan', device: 'replanning' });
    expect(freshIds(restarted.tick(now))).toEqual([id]);
    expect(restarted.recorder.getPlanningSnapshot().plansByDeviceId[id]!.authority).toBeDefined();
    expect(restarted.evaluate(now + 1_000, SERVING_LANE)[0]!.diagnostic.evaluation.planning)
      .toMatchObject({ kind: 'allocated', plan: { frozenRead: true } });
  });

  it('keeps a known tariff transition stable and revokes stale bookings when future capacity changes', () => {
    const home = createHarness(1);
    const transition = Date.UTC(2026, 0, 14, 18);
    const recovered = Date.UTC(2026, 0, 14, 20);
    home.setPowerLimits({
      ...capacityOnlyPowerLimits(9),
      tariffSchedule: {
        at: (atMs) => atMs < transition ? 3 : 9,
        transitions: (start, end) => transition > start && transition < end ? [transition] : [],
        fingerprint: 'original-tariff',
      },
    });
    expect(freshIds(home.tick(START_MS))).toEqual(['load-1']);
    const original = home.recorder.getActivePlan('load-1')?.latest;
    expect(original?.hours.some((hour) => hour.startsAtMs === transition && hour.plannedKWh > 0)).toBe(true);

    // The new target is already represented in the commitment; crossing it
    // isn't a policy revision and grants no extra allocation turn.
    expect(freshIds(home.tick(transition))).toEqual([]);
    expect(home.recorder.getActivePlan('load-1')?.latest?.allocationContext)
      .toEqual(original?.allocationContext);

    home.setPowerLimits({
      ...capacityOnlyPowerLimits(9),
      tariffSchedule: {
        at: (atMs) => {
          if (atMs < transition) return 3;
          return atMs < recovered ? 0 : 9;
        },
        transitions: (start, end) => [transition, recovered].filter((atMs) => atMs > start && atMs < end),
        fingerprint: 'refreshed-tariff',
      },
    });
    const afterRefresh = transition + 30_000;
    const waiting = home.evaluate(afterRefresh, SERVING_LANE)[0];
    expect(waiting?.diagnostic.reasonCode).toBe('objective_waiting_for_plan');
    expect(freshIds(home.tick(afterRefresh))).toEqual(['load-1']);
    const replanned = home.recorder.getActivePlan('load-1')?.latest;
    expect(replanned?.allocationContext).not.toEqual(original?.allocationContext);
    const future = replanned?.hours.filter((hour) => hour.endsAtMs > afterRefresh && hour.plannedKWh > 0);
    expect(future?.length).toBeGreaterThan(0);
    expect(future?.every((hour) => hour.startsAtMs >= recovered)).toBe(true);
  });

  it('logs the final idle plan after the relay releases its saved step', () => {
    const home = createHarness(1);
    home.devices[0] = {
      ...home.devices[0], steppedLoadProfile: undefined, energyIdleCapable: true,
    };
    home.tick(START_MS);
    const nowMs = START_MS + 10 * 60_000;
    const served = () => home.evaluate(nowMs, SERVING_LANE)[0]!.diagnostic;
    expect(buildDeferredObjectiveDebugPayload(served()).expectedStepId).toBe('charge');

    home.setEnergyIdleRead(() => ({ kind: 'accepted' }));
    const idle = served();
    expect(readDiagnosticPlan(idle)?.currentBucket?.expectedStepId).toBeNull();
    expect(buildDeferredObjectiveDebugPayload(idle)).toMatchObject({
      expectedStepId: null, budgetExemptApplied: false, limitLowerPriorityApplied: false, pauseLowerPriorityApplied: false,
    });
  });

  it('leaves lower bookings in place when previewing and then reopening an idle task', () => {
    const home = createHarness(2);
    home.devices[0] = { ...home.devices[0], steppedLoadProfile: undefined, energyIdleCapable: true };
    home.setPowerLimits(capacityOnlyPowerLimits(1));
    home.setEnergyIdleRead((id) => id === 'load-1' ? { kind: 'accepted' } : undefined);
    home.tick(START_MS);
    home.tick(START_MS + 30_000);
    const lower = home.recorder.getActivePlan('load-2')?.latest;
    const reopening = START_MS + HOUR_MS;
    const current = lower?.hours.find((hour) => hour.startsAtMs <= reopening && hour.endsAtMs > reopening);
    expect(current?.plannedKWh).toBeGreaterThan(0);
    const original = home.settings.objectivesByDeviceId['load-1']!;
    home.setEnergyIdleRead((id) => id === 'load-1' ? { kind: 'reopened', sinceMs: reopening } : undefined);
    home.settings.objectivesByDeviceId['load-1'] = {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 1.2, deadlineAtMs: DEADLINE_MS,
    };
    const [preview] = home.evaluate(reopening, { kind: 'preview', candidateDeviceId: 'load-1' });
    expect(preview.diagnostic.evaluation.usesAvailablePower).toBe(true);
    expect(home.recorder.getActivePlan('load-2')?.latest).toBe(lower);
    // The edit was only previewed. Saving it would change the lower plan's allocation context.
    home.settings.objectivesByDeviceId['load-1'] = original;
    const [reopened] = home.tick(reopening);
    expect(reopened.diagnostic.restoresIdleBookings).toBe(true);
    expect(readDiagnosticPlan(reopened.diagnostic)?.currentBucket?.plannedUsefulEnergyKWh).toBe(0);
  });

  it('retries a failed idle reopening on the next planning turn', () => {
    const home = createHarness(1);
    home.devices[0] = {
      ...home.devices[0], steppedLoadProfile: undefined, energyIdleCapable: true,
    };
    expect(freshIds(home.tick(START_MS))).toEqual(['load-1']);
    const reopening = START_MS + HOUR_MS;
    home.setEnergyIdleRead(() => ({ kind: 'reopened', sinceMs: reopening }));
    home.setPriceRead(() => []);

    const [failed] = home.tick(reopening);
    expect(failed?.diagnostic.evaluation).toMatchObject({
      usesAvailablePower: true, planning: { kind: 'allocated', plan: { frozenRead: true, plannedUsefulEnergyKWh: 0 } },
    });
    home.setPriceRead(prices);
    const [retried] = home.tick(reopening + 30_000);
    expect(retried?.diagnostic).toMatchObject({ scheduledReplan: true, restoresIdleBookings: true });
  });

  it('reports price-off ahead of a queued cached allocation and retains its planning turn', () => {
    const home = createHarness(2);
    home.tick(START_MS);
    home.tick(START_MS + 30_000);
    home.settings.objectivesByDeviceId['load-1'] = {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 1.2, deadlineAtMs: DEADLINE_MS,
    };
    expect(freshIds(home.tick(START_MS + 60_000))).toEqual(['load-1']);
    expect(home.recorder.getActivePlan('load-2')?.diagnosticReasonCode).toBe('objective_waiting_for_plan');
    home.setPriceEnabled(false);
    const paused = home.tick(START_MS + 90_000);
    expect(freshIds(paused)).toEqual([]);
    for (const { diagnostic } of paused) {
      expect(diagnostic.reasonCode).toBe('objective_price_feature_disabled');
      expect(readDiagnosticPlan(diagnostic)).toBeUndefined();
      expect(diagnostic.evaluation.planning.kind).toBe('inactive');
      expect(home.recorder.getActivePlan(diagnostic.deviceId)?.diagnosticReasonCode)
        .toBe('objective_price_feature_disabled');
    }
    home.setPriceEnabled(true);
    expect(freshIds(home.tick(START_MS + 120_000))).toEqual(['load-2']);
  });

  it('accepts the whole roster while one task gets each planning turn', () => {
    const home = createHarness(6);
    const reports = home.tick(START_MS);

    expect(reports).toHaveLength(6);
    expect(freshIds(reports)).toEqual(['load-1']);
    expect(reports.slice(1).map(({ diagnostic: { evaluation } }) => evaluation.planning.kind))
      .toEqual(Array(5).fill('awaiting_plan'));
    expect(Object.values(home.recorder.getActivePlansSnapshot().plansByDeviceId)
      .filter((plan) => plan.pending)).toHaveLength(5);
  });

  it('drains a priority-ordered queue across the end of the settle window', () => {
    const home = createHarness(6);
    const selected = Array.from({ length: 6 }, (_, index) => {
      const nowMs = START_MS + index * 30_000;
      const fresh = freshIds(home.tick(nowMs));
      expect(fresh).toHaveLength(1);
      return fresh[0];
    });

    expect(selected).toEqual(home.devices.map(({ id }) => id));
    expect(Object.values(home.recorder.getActivePlansSnapshot().plansByDeviceId)
      .every((plan) => !plan.pending && plan.latest !== null)).toBe(true);
    expect(home.recorder.getActivePlan('load-6')?.latest?.revisedAtMs).toBe(START_MS + 150_000);
  });

  it('keeps the booked allocation rank during a roster review and updates it on fresh allocation', () => {
    const home = createHarness(2);
    // A higher-ranked managed load competes for headroom even without a task.
    delete home.settings.objectivesByDeviceId['load-1'];
    const laterIsCheaper = () => prices().map((period) => ({
      ...period, price: 100 - period.price, moneyPrice: 100 - period.moneyPrice,
    }));
    home.setPriceRead(laterIsCheaper);
    expect(freshIds(home.tick(START_MS))).toEqual(['load-2']);
    const before = home.recorder.getActivePlan('load-2')?.latest;
    expect(before?.allocationRank).toBe(2);

    home.devices.shift();
    home.setPriceRead(() => []);
    const [reviewed] = home.tick(START_MS + 30_000);
    expect(reviewed?.diagnostic.allocationContext).toEqual(before?.allocationContext);
    expect(reviewed?.diagnostic.evaluation.planning).toMatchObject({ kind: 'awaiting_plan', device: 'replanning' });
    expect(home.recorder.getActivePlan('load-2')?.latest).toMatchObject({
      revision: before?.revision, allocationRank: 2,
    });

    home.setPriceRead(laterIsCheaper);
    expect(freshIds(home.tick(START_MS + 60_000))).toEqual(['load-2']);
    const after = home.recorder.getActivePlan('load-2');
    expect(after?.original?.allocationRank).toBe(2);
    expect(after?.latest?.allocationRank).toBe(1);
    expect(after?.latest?.hours.filter((hour) => hour.plannedKWh > 0))
      .toEqual(before?.hours.filter((hour) => hour.plannedKWh > 0));
  });

  it.each([
    { scenario: 'backfills a missing rank', savedRank: undefined },
    { scenario: 'retains an existing rank until a real revision', savedRank: 4 },
  ])('$scenario without holding a lower task', ({ savedRank }) => {
    const laterIsCheaper = () => prices().map((period) => ({
      ...period, price: 100 - period.price, moneyPrice: 100 - period.moneyPrice,
    }));
    const before = createHarness(2);
    before.setPriceRead(laterIsCheaper);
    before.tick(START_MS);
    before.tick(START_MS + 30_000);
    const saved = structuredClone(before.recorder.getPlanningSnapshot());
    for (const { latest, original } of Object.values(saved.plansByDeviceId)) {
      if (latest === null) throw new Error('Expected a committed plan');
      delete latest.allocationRank;
      if (original) delete original.allocationRank;
    }
    const high = saved.plansByDeviceId['load-1'].latest;
    if (high === null) throw new Error('Expected a committed higher plan');
    if (savedRank !== undefined) high.allocationRank = savedRank;
    const home = createHarness(2, () => saved);
    home.setPriceRead(laterIsCheaper);
    const settleAt = START_MS + HOUR_MS;
    const reports = home.tick(settleAt);
    expect(freshIds(reports)).toEqual(['load-1']);
    expect(reports[0].diagnostic.allocationRank).toBe(1);
    expect(home.recorder.getActivePlan('load-1')?.latest).toEqual({
      ...high, allocationRank: savedRank ?? 1,
    });
    expect(home.recorder.getActivePlan('load-1')?.original).toEqual(saved.plansByDeviceId['load-1'].original);

    const lower = home.evaluate(settleAt + 1_000, SERVING_LANE)
      .find(({ diagnostic: { evaluation } }) => evaluation.deviceId === 'load-2');
    expect(lower?.diagnostic.evaluation.planning).toMatchObject({ kind: 'allocated', plan: { frozenRead: true } });
    expect(lower?.diagnostic.reasonCode).not.toBe('objective_waiting_for_plan');

    if (savedRank === undefined) expect(home.recorder.flushIfDirty()).toBe(true);
    const persisted = structuredClone(home.recorder.getPlanningSnapshot());
    const restarted = createHarness(2, () => persisted);
    restarted.setPriceRead(laterIsCheaper);
    restarted.tick(settleAt + HOUR_MS);
    expect(restarted.recorder.getActivePlan('load-1')?.latest)
      .toEqual(persisted.plansByDeviceId['load-1'].latest);
  });

  it('serves committed plans without price reads or building policy horizons', () => {
    const home = createHarness(2);
    home.tick(START_MS);
    home.tick(START_MS + 30_000);
    const readsBefore = home.priceReadCount();
    const buildPolicyHorizon = vi.spyOn(policyHorizon, 'buildDeferredObjectivePolicyHorizon');

    const reports = home.evaluate(START_MS + 60_000, SERVING_LANE);

    expect(freshIds(reports)).toEqual([]);
    expect(reports.map(({ diagnostic: { evaluation } }) => evaluation.planning.kind)).toEqual(['allocated', 'allocated']);
    expect(home.priceReadCount()).toBe(readsBefore);
    expect(buildPolicyHorizon).not.toHaveBeenCalled();
  });

  describe.each(['frozen', 'replanning'] as const)('%s horizon availability', (path) => {
    it.each(['disabled', 'missing', 'available'] as const)('preserves the %s outcome', (availability) => {
      const home = createHarness(1);
      home.tick(START_MS - 10 * 60_000);
      const committed = home.recorder.getActivePlan('load-1')?.latest;
      expect(committed).toBeDefined();
      home.setPriceEnabled(availability !== 'disabled');
      if (availability === 'missing') home.setPriceRead(() => []);
      const buildPolicyHorizon = vi.spyOn(policyHorizon, 'buildDeferredObjectivePolicyHorizon');

      const reports = path === 'frozen'
        ? home.evaluate(START_MS - 5 * 60_000, SERVING_LANE)
        : home.evaluate(START_MS);
      const report = reports[0];

      if (availability === 'disabled') {
        expect(report?.diagnostic.reasonCode).toBe('objective_price_feature_disabled');
        expect(readDiagnosticPlan(report?.diagnostic)).toBeUndefined();
        expect(report?.diagnostic.evaluation.planning.kind).toBe('inactive');
      } else if (path === 'replanning' && availability === 'available') {
        expect(freshIds(reports)).toEqual(['load-1']);
        expect(buildPolicyHorizon).toHaveBeenCalled();
        return;
      } else {
        expect(report?.diagnostic.evaluation.planning).toMatchObject({ kind: 'allocated', plan: { frozenRead: true } });
        expect(report?.diagnostic.horizonBucketCount).toBe(committed?.hours.length);
        expect(freshIds(reports)).toEqual([]);
      }
      expect(buildPolicyHorizon).not.toHaveBeenCalled();
      expect(home.recorder.getActivePlan('load-1')?.latest).toEqual(committed);
    });
  });

  it('does not build a policy horizon when a selected turn serves a live step gap frozen', () => {
    const home = createHarness(1);
    home.tick(START_MS - 10 * 60_000);
    delete home.devices[0]!.steppedLoadProfile;
    home.devices[0]!.steppedLadderMissing = true;
    const buildPolicyHorizon = vi.spyOn(policyHorizon, 'buildDeferredObjectivePolicyHorizon');

    const [report] = home.evaluate(START_MS);

    expect(report?.diagnostic.evaluation.planning).toMatchObject({ kind: 'allocated', plan: { frozenRead: true } });
    expect(report?.diagnostic.liveStepsUnavailable).toBe(true);
    expect(buildPolicyHorizon).not.toHaveBeenCalled();
  });

  it.each(['serving', 'scheduled'] as const)('reports a missing bootstrap horizon on the %s lane', (lane) => {
    const home = createHarness(1);
    home.setPriceRead(() => []);
    const buildPolicyHorizon = vi.spyOn(policyHorizon, 'buildDeferredObjectivePolicyHorizon');

    const report = (lane === 'serving' ? home.evaluate(START_MS, SERVING_LANE) : home.evaluate(START_MS))[0];

    expect(report?.diagnostic.trajectory).toEqual({
      kind: 'unavailable', reasonCode: 'objective_missing_price_horizon',
    });
    expect(report?.diagnostic.reasonCode).toBe('objective_missing_price_horizon');
    expect(report?.diagnostic.evaluation.planning.kind).toBe('inactive');
    expect(buildPolicyHorizon).not.toHaveBeenCalled();
    expect(home.recorder.getActivePlan('load-1')?.latest).toBeUndefined();
  });

  it('keeps compatible settled plans frozen when the planning queue restarts mid-hour', () => {
    const home = createHarness(2);
    home.tick(START_MS);
    home.tick(START_MS + 30_000);
    const saved = home.recorder.getActivePlansSnapshot();
    const restarted: TaskEvaluationLane = { kind: 'scheduled', turns: new TaskPlanningTurns() };

    const reports = home.evaluate(Date.UTC(2026, 0, 14, 18, 20), restarted);

    expect(freshIds(reports)).toEqual([]);
    expect(reports.map(({ diagnostic: { evaluation } }) => evaluation.planning.kind)).toEqual(['allocated', 'allocated']);
    expect(home.recorder.getActivePlansSnapshot()).toEqual(saved);
  });

  it('records the latest heater work and power without enlarging the fresh allocation', () => {
    const home = createHeatingHarness();
    const { id, objective } = home;
    const firstBooking = Date.UTC(2026, 0, 14, 20);
    const preferFirstBooking = () => prices().map((period) => period.startMs === firstBooking
      ? { ...period, price: 0, moneyPrice: 0 } : period);
    home.setPriceRead(preferFirstBooking);

    expect(freshIds(home.tick(START_MS))).toEqual([id]);
    expect(home.recorder.getActivePlan(id)?.latest).toMatchObject({
      planningSpeedKw: 2,
      hours: expect.arrayContaining([expect.objectContaining({ startsAtMs: firstBooking, plannedAdmissionPowerKw: 2 })]),
    });

    // Every replacement interval carries its own current power.
    const settleAt = START_MS + HOUR_MS;
    home.devices[0] = { ...home.devices[0]!, currentDrawKw: 1.6, currentTemperature: 17 };
    expect(freshIds(home.tick(settleAt))).toEqual([id]);
    const saved = home.recorder.getPlanningSnapshot();
    const latest = saved.plansByDeviceId[id]?.latest;
    expect(latest).toMatchObject({
      revision: 2, planningSpeedKw: 1.6,
      hours: expect.arrayContaining([expect.objectContaining({
        startsAtMs: firstBooking, plannedAdmissionPowerKw: 1.6, plannedKWh: 1.6,
      })]),
    });

    const idleHeater = { ...home.devices[0], currentDrawKw: 0, currentTemperature: 20 };
    home.devices[0] = idleHeater;
    const [next] = home.tick(settleAt + HOUR_MS);
    expect(next?.diagnostic).toMatchObject({ scheduledReplan: true, planningSpeedKw: 2 });
    expect(next?.diagnostic.replaceCommitment).toBeUndefined();
    const floor = home.recorder.getActivePlan(id)?.commitment?.hours.find(({ startsAtMs }) => startsAtMs === firstBooking);
    expect(floor).toMatchObject({ plannedKWh: 0.5, plannedAdmissionPowerKw: 2 });

    const restarted = createHeatingHarness(() => saved);
    restarted.devices[0] = idleHeater;
    restarted.setPriceRead(preferFirstBooking);
    const restartAt = settleAt + 10 * 60_000;
    const reports = restarted.tick(restartAt);
    expect(freshIds(reports)).toEqual([]);
    const reservations = narrowedTaskBookings(
      reports[0]!.diagnostic.evaluation,
      reservationTask(id, objective, idleHeater, saved.plansByDeviceId[id]),
      restartAt, null,
    );
    const reserved = reservations.flatMap(({ energySegments }) => energySegments)
      .find(({ startMs }) => startMs === firstBooking);
    expect(reserved).toEqual({
      startMs: firstBooking, endMs: firstBooking + HOUR_MS, plannedKWh: 1.6,
    });
  });

  it('replans a settled learned heating booking after its sustainable-power samples expire', () => {
    const home = createHeatingHarness();
    const { id } = home;
    const profile = home.powerTracker.objectiveProfiles![id]!;
    home.powerTracker.objectiveProfiles = {
      [id]: {
        ...profile,
        sustainableHeatingPowerSamples: Array.from({ length: 4 }, (_, index) => ({
          endedAtMs: START_MS - OBJECTIVE_PROFILE_SAMPLE_HORIZON_MS + (5 + index * 30) * 60_000,
          averagePowerKw: 0.8,
        })),
      },
    };

    expect(freshIds(home.tick(START_MS))).toEqual([id]);
    const saved = home.recorder.getPlanningSnapshot();
    expect(saved.plansByDeviceId[id]?.latest).toMatchObject({ planningSpeedKw: 0.8, learnedHeatingDeliveryKw: 0.8 });

    // One of four power samples ages out while the scheduler is stopped.
    const restarted = createHeatingHarness(() => saved);
    restarted.powerTracker.objectiveProfiles = home.powerTracker.objectiveProfiles;
    const [report] = restarted.tick(START_MS + 10 * 60_000);
    expect(report?.diagnostic).toMatchObject({
      scheduledReplan: true, planningSpeedKw: 2, replaceCommitment: true, heatingDeliveryRateChanged: true,
    });
    expect(restarted.recorder.getActivePlan(id)?.latest?.learnedHeatingDeliveryKw).toBeUndefined();
  });

  it('saves only the learned delivery constraint that sized the latest work', () => {
    const home = createHeatingHarness();
    const { id, objective } = home;
    const firstBooking = Date.UTC(2026, 0, 14, 20);
    home.setPriceRead(() => prices().map((period) => period.startMs === firstBooking
      ? { ...period, price: 0, moneyPrice: 0 } : period));
    home.devices[0] = { ...home.devices[0]!, currentTemperature: 20 };
    const profile = home.powerTracker.objectiveProfiles![id]!;
    home.powerTracker.objectiveProfiles = {
      [id]: {
        ...profile,
        sustainableHeatingPowerSamples: Array.from({ length: 4 }, (_, index) => ({
          endedAtMs: START_MS - (3 - index) * 30 * 60_000,
          averagePowerKw: 0.5,
        })),
      },
    };

    expect(freshIds(home.tick(START_MS))).toEqual([id]);
    expect(home.recorder.getActivePlan(id)?.latest).toMatchObject({ planningSpeedKw: 0.5 });
    const firstAuthority = home.recorder.getPlanningSnapshot().plansByDeviceId[id]?.authority;
    expect(commitments.actionSegments(firstAuthority!)).toEqual(expect.arrayContaining([{
      startMs: firstBooking, endMs: firstBooking + HOUR_MS, plannedKWh: 0.5, plannedAdmissionPowerKw: 2,
      sourceBucketId: expect.any(String),
    }]));

    const settleAt = START_MS + HOUR_MS;
    home.devices[0] = { ...home.devices[0]!, currentDrawKw: 0.48 };
    const [settled] = home.tick(settleAt);
    expect(settled?.diagnostic).toMatchObject({ scheduledReplan: true, planningSpeedKw: 0.48 });
    expect(settled?.diagnostic.replaceCommitment).toBeUndefined();
    expect(home.recorder.getActivePlan(id)?.latest).toMatchObject({
      revision: 2, planningSpeedKw: 0.48,
    });

    expect(home.recorder.getActivePlan(id)?.latest?.learnedHeatingDeliveryKw).toBeUndefined();
    home.devices[0] = { ...home.devices[0], currentDrawKw: 2 };
    const readAt = settleAt + 10 * 60_000;
    const reports = home.tick(readAt);
    expect(freshIds(reports)).toEqual([]);
    const reservations = narrowedTaskBookings(
      reports[0]!.diagnostic.evaluation,
      reservationTask(id, objective, home.devices[0], home.recorder.getPlanningSnapshot().plansByDeviceId[id]),
      readAt, null,
    );
    const retained = reservations.flatMap(({ energySegments }) => energySegments)
      .find(({ startMs }) => startMs === firstBooking);
    expect(retained).toEqual({ startMs: firstBooking, endMs: firstBooking + HOUR_MS, plannedKWh: 0.48 });
  });

  it('opens one due turn when a restarted queue reaches the next settle generation', () => {
    const home = createHarness(2);
    home.tick(START_MS);
    home.tick(START_MS + 30_000);
    const restarted: TaskEvaluationLane = { kind: 'scheduled', turns: new TaskPlanningTurns() };

    const reports = home.evaluate(Date.UTC(2026, 0, 14, 18, 58), restarted);

    expect(freshIds(reports)).toEqual(['load-1']);
    expect(reports.find(({ diagnostic: { evaluation } }) => evaluation.deviceId === 'load-2')?.diagnostic.evaluation.planning.kind)
      .toBe('allocated');
  });

  it('persists queued replan revisions even when their turn comes after :00', () => {
    const home = createHarness(6);
    for (let index = 0; index < 6; index += 1) home.tick(START_MS - 10 * 60_000 + index * 30_000);
    const previousRevision = home.recorder.getActivePlan('load-6')?.latest?.revision;
    expect(previousRevision).toBeDefined();
    home.setPriceRead(() => prices().map((period) => ({
      ...period, price: 100 - period.price, moneyPrice: 100 - period.moneyPrice,
    })));

    for (let index = 0; index < 6; index += 1) {
      expect(freshIds(home.tick(START_MS + index * 30_000))).toHaveLength(1);
    }

    const latest = home.recorder.getActivePlan('load-6')?.latest;
    expect(latest?.revision).toBeGreaterThan(previousRevision ?? 0);
    expect(latest?.revisedAtMs).toBe(START_MS + 150_000);
  });

  it('moves a blocked higher task behind the other waiting tasks', () => {
    const home = createHarness(3);
    const highDeadline = DEADLINE_MS + HOUR_MS;
    home.settings.objectivesByDeviceId['load-1'] = {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 1, deadlineAtMs: highDeadline,
    };
    home.setPriceRead((_startMs, endMs) => endMs === highDeadline ? [] : prices());

    expect(freshIds(home.tick(START_MS))).toEqual([]);
    expect(freshIds(home.tick(START_MS + 30_000))).toEqual(['load-2']);
    expect(freshIds(home.tick(START_MS + 60_000))).toEqual(['load-3']);
  });

  it('retries a committed task after a transient price gap in its settle turn', () => {
    const home = createHarness(1);
    home.tick(START_MS - 10 * 60_000);
    const committed = home.recorder.getActivePlan('load-1')?.latest;
    expect(committed).toBeDefined();
    home.setPriceRead(() => []);
    const buildPolicyHorizon = vi.spyOn(policyHorizon, 'buildDeferredObjectivePolicyHorizon');

    const duringGap = home.tick(START_MS);

    expect(freshIds(duringGap)).toEqual([]);
    expect(duringGap[0]?.diagnostic.evaluation.planning).toMatchObject({ kind: 'allocated', plan: { frozenRead: true } });
    expect(home.recorder.getActivePlan('load-1')?.latest).toEqual(committed);
    expect(buildPolicyHorizon).not.toHaveBeenCalled();
    home.setPriceRead(() => prices().map((period) => ({
      ...period, price: 100 - period.price, moneyPrice: 100 - period.moneyPrice,
    })));

    expect(freshIds(home.tick(START_MS + 30_000))).toEqual(['load-1']);
    expect(buildPolicyHorizon).toHaveBeenCalled();
    expect(home.recorder.getActivePlan('load-1')?.latest?.revision).toBeGreaterThan(committed?.revision ?? 0);
  });

  it('allocates partial prices only on the task’s planning turn', () => {
    const home = createHarness(1);
    home.setPriceRead(() => prices().slice(0, 2));

    const report = home.evaluate(START_MS, SERVING_LANE)[0];

    expect(report?.diagnostic.evaluation.planning).toEqual({ kind: 'awaiting_plan', device: 'unchanged' });
    expect(freshIds(home.tick(START_MS))).toEqual(['load-1']);
  });

  it('serves a priced commitment during a shorter read and revises when partial coverage extends', () => {
    const home = createHarness(1);
    home.settings.objectivesByDeviceId['load-1'] = {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 4, deadlineAtMs: DEADLINE_MS,
    };
    const initialCoverage = prices().slice(0, 3);
    home.setPriceRead(() => initialCoverage);
    home.tick(START_MS);
    const initial = home.recorder.getActivePlan('load-1')?.latest;
    expect(initial?.computedFromPricesUpTo).toBe(initialCoverage.at(-1)?.endMs);
    expect(initial?.hours.at(-1)?.plannedKWh).toBeGreaterThan(0);

    home.setPriceRead(() => initialCoverage.slice(0, 2));
    const nextTurn = START_MS + HOUR_MS;
    expect(home.tick(nextTurn)[0]?.diagnostic.evaluation.planning).toMatchObject({
      kind: 'allocated', plan: { frozenRead: true },
    });
    expect(home.recorder.getActivePlan('load-1')?.latest).toEqual(initial);

    const extendedCoverage = prices().slice(0, 4);
    home.setPriceRead(() => extendedCoverage);
    expect(freshIds(home.tick(nextTurn + 30_000))).toEqual(['load-1']);
    const revised = home.recorder.getActivePlan('load-1')?.latest;
    expect(revised?.computedFromPricesUpTo).toBe(extendedCoverage.at(-1)?.endMs);
    expect(revised?.partialPriceSchedule?.fallbackWindows).toBeDefined();
    expect(revised?.reason).toBe('prices_revised');
  });

  it('keeps an uncalibrated thermal task learning while it awaits its turn', () => {
    const home = createHarness(1);
    home.devices[0] = { ...deviceFor('load-1'), deviceType: 'temperature', currentTemperature: 20 };
    home.settings.objectivesByDeviceId['load-1'] = {
      enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 40, deadlineAtMs: DEADLINE_MS,
    };

    const report = home.evaluate(START_MS, SERVING_LANE)[0];

    expect(report?.diagnostic.evaluation.planning.kind).toBe('learning');
    expect(report?.diagnostic.reasonCode).toBe('objective_missing_capacity');
    expect(freshIds(home.tick(START_MS))).toEqual([]);
  });

  describe('a higher goal that cannot plan', () => {
    // A heater with no learnt rate, so its goal stays learning.
    const learningHeater: ObjectiveDeviceInput = { ...deviceFor('load-1'), deviceType: 'temperature', currentTemperature: 20 };
    const heatGoal = {
      enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 40, deadlineAtMs: DEADLINE_MS,
    } as const;
    /** Eight ticks: the lower task plans once, then stays accepted and is never queued again. */
    const expectLowerServedThroughout = (home: ReturnType<typeof createHarness>) => {
      const fresh: string[] = [];
      let revision: number | undefined;
      for (let tick = 0; tick < 8; tick += 1) {
        const reports = home.tick(START_MS + tick * 30_000);
        fresh.push(...freshIds(reports));
        const lower = reports.find(({ diagnostic }) => diagnostic.deviceId === 'load-2')!.diagnostic;
        if (!fresh.includes('load-2')) continue;
        expect(lower.reasonCode).not.toBe('objective_waiting_for_plan');
        expect(lower.evaluation.planning.kind).toBe('allocated');
        revision ??= home.recorder.getActivePlan('load-2')?.latest?.revision;
        expect(home.recorder.getActivePlan('load-2')?.latest?.revision).toBe(revision);
      }
      expect(fresh).toEqual(['load-2']);
      expect(revision).toBeDefined();
    };

    it('keeps a lower task accepted while a higher preparation stays unplanned', () => {
      const home = createHarness(2);
      home.devices[0] = learningHeater;
      delete home.settings.objectivesByDeviceId['load-1'];
      home.preparationGoals.set('load-1', [{
        ...heatGoal, goalIdentity: { version: 1, id: 'prepare', revision: 1, startsAtMs: START_MS - HOUR_MS },
        preparation: { scheduleId: 'schedule', occurrenceKey: '2026-01-15|02:00', atMs: DEADLINE_MS, mode: 'home' },
      }]);
      expectLowerServedThroughout(home);
      expect(home.evaluate(START_MS + 240_000, SERVING_LANE)[0]?.diagnostic.evaluation.planning.kind).toBe('learning');
    });

    it.each(['learning', 'missing prices'])('keeps a lower task accepted while a higher goal cannot plan: %s', (cause) => {
      const home = createHarness(2);
      const higher = { version: 1 as const, id: 'higher', revision: 1, startsAtMs: START_MS - HOUR_MS };
      if (cause === 'learning') {
        home.devices[0] = learningHeater;
        const goal: StoredObjectiveEntry = { ...heatGoal, goalIdentity: higher };
        home.settings.objectivesByDeviceId['load-1'] = goal;
      } else {
        const deadlineAtMs = DEADLINE_MS + HOUR_MS;
        const goal: StoredObjectiveEntry = {
          enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 1, deadlineAtMs, goalIdentity: higher,
        };
        home.settings.objectivesByDeviceId['load-1'] = goal;
        home.setPriceRead((_startMs, endMs) => endMs === deadlineAtMs ? [] : prices());
      }
      expectLowerServedThroughout(home);
    });
  });

  it('keeps lower tickets ahead of a repeatedly edited higher task', () => {
    const home = createHarness(3);
    expect(freshIds(home.tick(START_MS))).toEqual(['load-1']);
    home.settings.objectivesByDeviceId['load-1'] = {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 1.2, deadlineAtMs: DEADLINE_MS,
    };
    expect(freshIds(home.tick(START_MS + 30_000))).toEqual(['load-2']);
    home.settings.objectivesByDeviceId['load-1'] = {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 1.4, deadlineAtMs: DEADLINE_MS,
    };
    expect(freshIds(home.tick(START_MS + 60_000))).toEqual(['load-3']);
  });

  it('holds a lower commitment after higher energy changes on the same price grid', () => {
    const home = createHarness(2);
    home.devices[0]!.steppedLoadProfile = {
      steps: [{ id: 'off', planningPowerW: 0 }, { id: 'run', planningPowerW: 2000 }],
    };
    home.tick(START_MS);
    home.tick(START_MS + 30_000);
    const highBefore = home.recorder.getActivePlan('load-1')?.latest;
    expect(highBefore).toBeDefined();
    home.settings.objectivesByDeviceId['load-1'] = {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 1.2, deadlineAtMs: DEADLINE_MS,
    };
    expect(freshIds(home.tick(START_MS + 60_000))).toEqual(['load-1']);
    const highAfter = home.recorder.getActivePlan('load-1')?.latest;
    expect(highAfter?.revision).toBeGreaterThan(highBefore?.revision ?? 0);
    // The current partial interval moves with the clock; future native slots stay the same.
    const futureStarts = (plan: typeof highBefore) => plan?.hours
      .filter(({ startsAtMs }) => startsAtMs >= START_MS + 2 * 60_000)
      .map(({ startsAtMs }) => startsAtMs);
    expect(futureStarts(highAfter)).toEqual(futureStarts(highBefore));

    const lower = home.evaluate(START_MS + 90_000, SERVING_LANE)
      .find(({ diagnostic: { evaluation } }) => evaluation.deviceId === 'load-2');

    expect(lower?.diagnostic.evaluation.planning.kind).toBe('awaiting_plan');
    expect(lower?.diagnostic.reasonCode).toBe('objective_waiting_for_plan');
    expect(home.recorder.getActivePlan('load-2')?.latest).not.toBeNull();
    expect(freshIds(home.tick(START_MS + 90_000))).toEqual(['load-2']);
    expect(home.evaluate(START_MS + 120_000, SERVING_LANE)
      .find(({ diagnostic: { evaluation } }) => evaluation.deviceId === 'load-2')?.diagnostic.evaluation.planning.kind).toBe('allocated');
  });

  it('keeps a lower task waiting when its learned rate is missing after a higher change', () => {
    const home = createHarness(2);
    const higherId = 'load-1';
    const lowerId = 'load-2';
    home.devices[1] = { ...deviceFor(lowerId), deviceType: 'temperature', currentTemperature: 20 };
    home.settings.objectivesByDeviceId[lowerId] = {
      enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 24, deadlineAtMs: DEADLINE_MS,
    };
    const initialSampleAt = START_MS - OBJECTIVE_PROFILE_RETENTION_MS + 50_000;
    const learnRate = (atMs: number) => {
      const sample = { observedAtMs: atMs - 18 * 60_000, value: 19, crediblePowerW: 1000 };
      const baseline = updateDeviceObjectiveProfile(undefined, sample, lowerId, 'Heater', undefined);
      return updateDeviceObjectiveProfile(baseline, { ...sample, observedAtMs: atMs, value: 20 },
        lowerId, 'Heater', undefined);
    };
    home.powerTracker.objectiveProfiles = { [lowerId]: learnRate(initialSampleAt) };
    home.tick(START_MS);
    expect(freshIds(home.tick(START_MS + 30_000))).toEqual([lowerId]);
    const initial = home.recorder.getActivePlan(lowerId)?.latest;
    if (!initial) throw new Error('Expected a saved commitment');
    const now = START_MS + 60_000;
    home.powerTracker.objectiveProfiles = updateObjectiveProfilesFromSnapshot(home.powerTracker, [], now, undefined)
      .objectiveProfiles;
    expect(home.powerTracker.objectiveProfiles?.[lowerId]).toBeUndefined();
    const lowerReport = (reports: readonly TaskEvaluationReport[]) => (
      reports.find(({ diagnostic: { evaluation } }) => evaluation.deviceId === lowerId)
    );
    const unchangedContext = lowerReport(home.evaluate(now, SERVING_LANE));
    expect(unchangedContext).toMatchObject({
      diagnostic: { reasonCode: 'objective_missing_capacity', evaluation: { planning: { kind: 'inactive' } } },
    });
    expect(unchangedContext?.diagnostic.allocationContext).toEqual(initial.allocationContext);

    home.settings.objectivesByDeviceId[higherId] = {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 1.2, deadlineAtMs: DEADLINE_MS,
    };
    expect(freshIds(home.tick(now))).toEqual([higherId]);
    const reviewed = lowerReport(home.tick(now + 30_000));
    expect(reviewed).toMatchObject({
      diagnostic: { reasonCode: 'objective_missing_capacity', evaluation: { planning: { kind: 'inactive' } } },
    });
    expect(home.recorder.getActivePlan(lowerId)?.latest).toMatchObject({
      revision: initial.revision, hours: initial.hours,
      allocationContext: reviewed?.diagnostic.allocationContext,
    });

    const duringBooking = now + 65_000;
    expect(initial.hours.some(hour =>
      hour.plannedKWh > 0 && hour.startsAtMs <= duringBooking && duringBooking < hour.endsAtMs)).toBe(true);
    const serving = home.evaluate(duringBooking, SERVING_LANE);
    expect(lowerReport(serving)?.diagnostic.evaluation.planning.kind).toBe('awaiting_plan');
    const decisions = applyDeferredObjectiveAdmission(serving.map(({ diagnostic: { evaluation } }) => evaluation), []);
    expect(decisions.get(lowerId)).toEqual({ kind: 'waiting', budgetExempt: false });
    expect(decisions.get(lowerId)?.releaseIntent).toBeUndefined();

    home.powerTracker.objectiveProfiles = { [lowerId]: learnRate(duringBooking) };
    expect(freshIds(home.tick(duringBooking + 30_000))).toEqual([lowerId]);
    expect(home.recorder.getActivePlan(lowerId)?.latest?.allocationContext)
      .not.toEqual(reviewed?.diagnostic.allocationContext);
  });

  it('withholds a lower commitment saved before planning turns until its queued turn replans it', () => {
    const before = createHarness(2);
    before.tick(START_MS);
    before.tick(START_MS + 30_000);
    const saved = structuredClone(before.recorder.getPlanningSnapshot());
    const lowerLatest = saved.plansByDeviceId['load-2']?.latest;
    const planned = lowerLatest?.allocationContext;
    if (!lowerLatest || planned?.kind !== 'revision') throw new Error('the lower task did not commit a plan');
    // The earlier format: the roster, then each higher claim as a device and topology pair.
    lowerLatest.allocationContext = { ...planned, kind: 'topology', higherClaims: [['load-1', 'main']] };
    delete lowerLatest.allocationRank;
    const restarted = createHarness(2, () => saved);
    const lowerOf = (reports: readonly TaskEvaluationReport[]) => (
      reports.find(({ diagnostic: { evaluation } }) => evaluation.deviceId === 'load-2')
    );

    const frozen = restarted.evaluate(START_MS + 60_000, SERVING_LANE);
    expect(lowerOf(frozen)?.diagnostic.evaluation.planning)
      .toMatchObject({ kind: 'awaiting_plan', device: 'replanning' });
    restarted.recorder.observe(frozen.map(({ diagnostic }) => diagnostic), START_MS + 60_000);
    expect(restarted.recorder.getActivePlan('load-2')?.latest).not.toHaveProperty('allocationRank');
    expect(freshIds(restarted.tick(START_MS + 60_000))).toEqual(['load-2']);
    expect(restarted.recorder.getActivePlan('load-2')?.latest?.allocationContext).toEqual(planned);
    expect(restarted.recorder.getActivePlan('load-2')?.latest?.allocationRank).toBe(2);
    expect(lowerOf(restarted.evaluate(START_MS + 90_000, SERVING_LANE))?.diagnostic.evaluation.planning.kind).toBe('allocated');
  });

  it('withholds a lower commitment whose turn cannot replan after a higher change, and replans it later', () => {
    const home = createHarness(2);
    home.tick(START_MS);
    home.tick(START_MS + 30_000);
    home.settings.objectivesByDeviceId['load-1'] = {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 1.2, deadlineAtMs: DEADLINE_MS,
    };
    expect(freshIds(home.tick(START_MS + 60_000))).toEqual(['load-1']);
    const lowerBefore = home.recorder.getActivePlan('load-2')?.latest;
    const lowerOf = (reports: readonly TaskEvaluationReport[]) => (
      reports.find(({ diagnostic: { evaluation } }) => evaluation.deviceId === 'load-2')
    );
    expect(lowerOf(home.evaluate(START_MS + 75_000, SERVING_LANE))?.diagnostic.evaluation.planning.kind).toBe('awaiting_plan');
    home.setPriceRead(() => []);

    expect(freshIds(home.tick(START_MS + 90_000))).toEqual([]);

    expect(lowerOf(home.evaluate(START_MS + 105_000, SERVING_LANE))?.diagnostic.evaluation.planning)
      .toMatchObject({ kind: 'awaiting_plan', device: 'replanning' });
    expect(home.recorder.getActivePlan('load-2')?.latest?.revision).toBe(lowerBefore?.revision);
    home.setPriceRead(() => prices());
    expect(freshIds(home.tick(START_MS + 120_000))).toEqual(['load-2']);
    expect(home.recorder.getActivePlan('load-2')?.latest?.revision).toBeGreaterThan(lowerBefore?.revision ?? 0);
    expect(lowerOf(home.evaluate(START_MS + 150_000, SERVING_LANE))?.diagnostic.evaluation.planning)
      .toMatchObject({ kind: 'allocated' });
  });

  it('serves a higher saved task until the settle mark when previewing a lower task', () => {
    const home = createHarness(2);
    home.tick(START_MS - 10 * 60_000);
    const preview = (at: number) => home.evaluate(at, { kind: 'preview', candidateDeviceId: 'load-2' });
    expect(preview(START_MS - 1)[0]?.diagnostic.evaluation.planning).toMatchObject({
      kind: 'allocated', plan: { frozenRead: true },
    });
    expect(freshIds(preview(START_MS))).toContain('load-1');
  });

  it('does not let previews spend the pending live planning turn', () => {
    const home = createHarness(3);
    const before = home.recorder.getActivePlansSnapshot();

    const preview = home.evaluate(START_MS, { kind: 'preview', candidateDeviceId: 'load-3' });

    expect(freshIds(preview)).toContain('load-3');
    expect(home.recorder.getActivePlansSnapshot()).toEqual(before);
    expect(freshIds(home.tick(START_MS))).toEqual(['load-1']);
    expect(freshIds(home.tick(START_MS + 30_000))).toEqual(['load-2']);
  });

  it('evaluates higher priorities and the candidate without planning lower tasks', () => {
    const home = createHarness(3);
    home.devices[2] = { ...home.devices[2]!, energyIdleCapable: true };
    const readLowerIdleState = vi.fn(() => undefined);
    home.setEnergyIdleRead(readLowerIdleState);

    const preview = home.evaluate(START_MS, { kind: 'preview', candidateDeviceId: 'load-2' });

    expect(preview.map(({ diagnostic: { evaluation } }) => evaluation.deviceId)).toEqual(['load-1', 'load-2']);
    expect(freshIds(preview)).toContain('load-2');
    expect(readLowerIdleState).not.toHaveBeenCalled();
  });
});

describe('device control during a queued replan', () => {
  it.each([
    ['EV charge level', { kind: 'ev_soc', targetPercent: 55 }, {
      isEvCharger: true, stateOfCharge: { level: { kind: 'known', percent: 50, carId: null } },
    }, 50],
    ['temperature', { kind: 'temperature', targetTemperatureC: 23 }, {
      deviceType: 'temperature', currentTemperature: 20,
    }, 20],
    ['delivered energy', { kind: 'energy', targetEnergyKWh: 1 }, {}, 0],
  ] as const)('applies the same queued replan decision to a %s task', (_label, objective, observation, progress) => {
    const home = createHarness(2);
    const lower = home.devices[1]!;
    home.devices[1] = { ...lower, ...observation, currentDrawKw: 1 };
    home.settings.objectivesByDeviceId[lower.id] = {
      ...objective, enabled: true, enforcement: 'soft', deadlineAtMs: DEADLINE_MS,
    };
    home.powerTracker.objectiveProfiles = {
      [lower.id]: {
        updatedAtMs: START_MS,
        lastSample: { observedAtMs: START_MS, value: progress },
        kwhPerUnit: { sampleCount: 50, mean: 0.5, m2: 0, min: 0.5, max: 0.5, confidence: 'high', lastUpdatedMs: START_MS },
        acceptedSamples: 50,
        rejectedSamples: 0,
      },
    };
    home.tick(START_MS);
    home.tick(START_MS + 30_000);
    expect(home.recorder.getActivePlan(lower.id)?.latest).toBeTruthy();

    home.settings.objectivesByDeviceId['load-1'] = {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 1.2, deadlineAtMs: DEADLINE_MS,
    };
    expect(freshIds(home.tick(START_MS + 60_000))).toEqual(['load-1']);

    const queued = home.evaluate(START_MS + 90_000, SERVING_LANE);
    const evaluations = queued.map(({ diagnostic: { evaluation } }) => evaluation);
    const decisions = applyDeferredObjectiveAdmission(evaluations, []);
    expect(decisions.get(lower.id)).toEqual({ kind: 'waiting', budgetExempt: false });
    expect(decisions.get(lower.id)?.releaseIntent).toBeUndefined();

    if (objective.kind === 'ev_soc') {
      // A new reading can complete the task before the next allocation turn.
      home.devices[1] = {
        ...home.devices[1]!, stateOfCharge: { level: { kind: 'known', percent: 55, carId: null } },
      };
      const met = home.evaluate(START_MS + 91_000, SERVING_LANE);
      expect(applyDeferredObjectiveAdmission(met.map(({ diagnostic: { evaluation } }) => evaluation), []).get(lower.id))
        .toMatchObject({ kind: 'hold_charge_target', hold: { kind: 'target_reached', targetPercent: 55 } });
    }
  });

  it('keeps an already-running heater on without task authority or a new command while it awaits its turn', () => {
    const home = createHarness(2);
    const heaters = home.devices.map(({ id }, index) => buildPlanInputDevice({
      id,
      deviceType: 'temperature',
      controlModel: 'binary_power',
      currentTemperature: 20,
      currentTarget: 23,
      currentDrawKw: 1,
      expectedPowerKw: 1,
      controllable: true,
      currentOn: true,
      binaryControl: { on: true },
      priority: index + 1,
    }));
    home.devices.forEach((device, index) => {
      home.devices[index] = { ...device, deviceType: 'temperature', currentTemperature: 20, currentDrawKw: 1 };
      home.settings.objectivesByDeviceId[device.id] = {
        enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 23,
        deadlineAtMs: DEADLINE_MS,
      };
    });
    home.powerTracker.objectiveProfiles = Object.fromEntries(home.devices.map(({ id }) => [id, {
      updatedAtMs: START_MS,
      lastSample: { observedAtMs: START_MS, value: 20 },
      kwhPerUnit: { sampleCount: 50, mean: 1.5, m2: 0, min: 1.5, max: 1.5, confidence: 'high', lastUpdatedMs: START_MS },
      acceptedSamples: 50,
      rejectedSamples: 0,
    }]));
    const state = createPlanEngineState();
    const pending = createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows);
    const admissionAt = (time: number, devices = heaters, capacityShed = false) => {
      const reports = home.evaluate(time, SERVING_LANE);
      const decisions = applyDeferredObjectiveAdmission(reports.map(({ diagnostic: { evaluation } }) => evaluation), devices);
      const input = applyDeferredAdmissionToInput(devices, decisions);
      const { context } = buildPlanCycle({ devices: input.admittedDevices, total: 2, softLimit: 20 });
      const plan = buildInitialPlanDevicesForSpec({
        context,
        state,
        sheddingPlan: sheddingPlanFixture({
          shedSet: new Set([
            ...[...input.decisionsByDeviceId].filter(([, decision]) => decision.forceShed).map(([id]) => id),
            ...(capacityShed ? ['load-2'] : []),
          ]),
          shedReasons: new Map(capacityShed ? [['load-2', { code: PLAN_REASON_CODES.capacity }]] : []),
        }),
        deps: {
          getInferredSurplusKw: () => 0,
          getShedBehavior: () => ({ action: 'turn_off' }),
          getPriceOptimizationSettings: () => ({}),
          pendingBinaryCommandStore: pending,
        },
      });
      return {
        decisions, input, lowerPlan: plan.find(({ id }) => id === 'load-2')!,
        lowerReport: reports.find(({ diagnostic: { evaluation } }) => evaluation.deviceId === 'load-2'),
      };
    };
    expect(freshIds(home.tick(START_MS))).toEqual(['load-1']);
    expect(freshIds(home.tick(START_MS + 30_000))).toEqual(['load-2']);
    const settleAt = START_MS + HOUR_MS;
    const before = admissionAt(settleAt - 1_000);
    expect(before.decisions.get('load-2')).toMatchObject({ kind: 'planned' });
    expect(before.input.decisionsByDeviceId.get('load-2')?.forceShed).toBe(false);
    expect(before.lowerPlan?.plannedState).toBe('keep');

    home.devices[0]!.currentTemperature = 19;
    expect(freshIds(home.tick(settleAt))).toEqual(['load-1']);

    const revision = home.recorder.getActivePlan('load-2')?.latest?.revision;
    const priceReadsBeforeWait = home.priceReadCount();
    const waiting = admissionAt(settleAt + 1_000);
    expect(waiting.lowerReport?.diagnostic.reasonCode).toBe('objective_waiting_for_plan');
    expect(waiting.decisions.get('load-2')).toMatchObject({ kind: 'waiting', budgetExempt: false });
    expect(waiting.input.decisionsByDeviceId.get('load-2')?.releaseIntent).toBeUndefined();
    expect(waiting.input.decisionsByDeviceId.get('load-2')?.forceShed).toBe(false);
    expect(waiting.lowerPlan.plannedState).toBe('keep');
    const commands = buildExecutableDeviceIntent(waiting.lowerPlan, buildPlanMeta(), false);
    expect(commands).not.toHaveProperty('binary');
    expect(commands).not.toHaveProperty('target');
    expect(home.priceReadCount()).toBe(priceReadsBeforeWait);
    expect(home.recorder.getActivePlan('load-2')?.latest?.revision).toBe(revision);

    pending.record('load-2', { desired: false, startedMs: Date.now() });
    const pendingOff = admissionAt(settleAt + 1_000);
    expect(buildExecutableDeviceIntent(pendingOff.lowerPlan, buildPlanMeta(), false)).not.toHaveProperty('binary');
    pending.clear('load-2');

    const [first, second] = heaters;
    const stopped = buildPlanInputDevice({
      id: 'load-2', deviceType: 'temperature', controlModel: 'binary_power',
      currentTemperature: 20, currentTarget: 23, currentDrawKw: 0, expectedPowerKw: 1,
      controllable: true, binaryControl: { on: false }, priority: 2,
    });
    const offWhileWaiting = admissionAt(settleAt + 1_000, [first!, stopped]).lowerPlan;
    expect(isRestoreLiveEligibleDevice(offWhileWaiting)).toBe(false);
    expect(buildExecutableDeviceIntent(offWhileWaiting, buildPlanMeta(), false)).not.toHaveProperty('binary');
    expect(buildExecutableDeviceIntent(admissionAt(settleAt + 1_000, [
      { ...first!, reservesStartupPower: true, currentDrawKw: 0 }, second!,
    ]).lowerPlan, buildPlanMeta(), false)).not.toHaveProperty('binary');
    expect(buildExecutableDeviceIntent(admissionAt(settleAt + 4 * 60_000).lowerPlan, buildPlanMeta(), false)).not.toHaveProperty('binary');

    const charger = buildPlanInputDevice({
      id: 'load-2', isEvCharger: true, controlModel: 'stepped_load',
      binaryControl: { on: true }, currentDrawKw: 1.3, expectedPowerKw: 1.38, priority: 2,
      startPolicyInForce: 'pels_only', selectedStepId: '6a',
      steppedLoadProfile: { steps: [
        { id: 'off', planningPowerW: 0 }, { id: '6a', planningPowerW: 1380 }, { id: '8a', planningPowerW: 1840 },
      ] },
    });
    const waitingCharger = admissionAt(settleAt + 1_000, [first!, charger]);
    expect(resolveStartPolicyHold(waitingCharger.input.admittedDevices).holdIds.has(charger.id)).toBe(false);
    expect(waitingCharger.lowerPlan.plannedState).toBe('keep');
    expect(isRestoreLiveEligibleDevice(waitingCharger.lowerPlan)).toBe(false);
    expect(isSwapRestoreCandidate(waitingCharger.lowerPlan)).toBe(true);
    expect(buildExecutableDeviceIntent(waitingCharger.lowerPlan, buildPlanMeta(), false)).not.toHaveProperty('steppedLoad');
    const limited = admissionAt(settleAt + 1_000, heaters, true);
    expect(limited.lowerPlan.plannedState).toBe('shed');
    expect(buildExecutableDeviceIntent(limited.lowerPlan, buildPlanMeta(), false)).toMatchObject({ binary: { desiredOn: false } });

    expect(freshIds(home.tick(settleAt + 30_000))).toEqual(['load-2']);
    const replanned = admissionAt(settleAt + 31_000);
    expect(replanned.decisions.get('load-2')).toMatchObject({ kind: 'planned' });
    expect(replanned.input.decisionsByDeviceId.get('load-2')?.forceShed).toBe(false);
    expect(replanned.lowerPlan?.plannedState).toBe('keep');
  });
});

// A higher heater with a 2.5 kW and a 4 kW step above a lower 2 kW load, under a
// 4 kW limit. The lower task plans against the heater's bookings at their booked
// power while the heater governs, and against its 4 kW maximum step everywhere
// while it does not.
describe('what a higher Smart task holds back from the tasks below', () => {
  afterEach(() => vi.restoreAllMocks());

  const LOWER_ID = 'load-2';
  const heaterSteps = { steps: [
    { id: 'off', planningPowerW: 0 }, { id: 'low', planningPowerW: 2500 }, { id: 'high', planningPowerW: 4000 },
  ] };

  const createHome = (currentTemperature: number) => {
    const home = createHeatingHarness(undefined, 2);
    const [heater, lower] = home.devices;
    home.devices[0] = { ...heater!, currentTemperature, expectedPowerKw: 4, steppedLoadProfile: heaterSteps };
    home.devices[1] = { ...lower!, expectedPowerKw: 2, steppedLoadProfile: {
      steps: [{ id: 'off', planningPowerW: 0 }, { id: 'run', planningPowerW: 2000 }],
    } };
    home.settings.objectivesByDeviceId[LOWER_ID] = {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 2, deadlineAtMs: DEADLINE_MS,
    };
    home.setPowerLimits(capacityOnlyPowerLimits(4));
    // The observer has seen the heater park at its 21 °C target.
    home.readers.hasObservedTask = (deviceId) => deviceId === home.id;
    home.readers.getStallClassification = (deviceId) => (deviceId === home.id ? {
      classification: 'near_target_idle', classifiedAgainstTargetValue: 21, temperatureGapC: 1,
    } : undefined);
    return home;
  };

  // The user goal shares the heater with a 20 °C preparation, which a reading of 20 °C or more meets.
  const createGroupedHome = (currentTemperature: number) => {
    const home = createHome(currentTemperature);
    const identity = (id: string) => ({ version: 1 as const, id, revision: 1, startsAtMs: START_MS });
    const user = { ...home.objective, rescue: { exemptFromBudget: 'always' as const }, goalIdentity: identity('user') };
    home.settings.objectivesByDeviceId[home.id] = user;
    home.preparationGoals.set(home.id, [{
      ...home.objective, targetTemperatureC: 20, goalIdentity: identity('prepare'),
      preparation: { scheduleId: 'schedule', occurrenceKey: '2026-01-15|02:00', atMs: DEADLINE_MS, mode: 'home' },
    }]);
    // Only the user goal's 21 °C target has been observed.
    home.readers.hasObservedTask = (deviceId, objective) => (
      deviceId === home.id && objective.kind === 'temperature' && objective.targetTemperatureC === 21
    );
    return home;
  };

  /** What the lower task's planning receives from the tasks above it. */
  const lowerPlanningInputs = (evaluate: () => TaskEvaluationReport[]) => {
    const inputs = vi.spyOn(pricePlanning, 'buildTaskPolicyHorizonInputs');
    const reports = evaluate();
    const call = inputs.mock.calls.find(([, , task]) => task.deviceId === LOWER_ID);
    if (!call) throw new Error('Expected the lower task to be planned');
    const [, , task, held] = call;
    inputs.mockRestore();
    return { reports, held, unbookedPowerKw: task.higherPriorityUnbookedPower(START_MS) };
  };

  const heldPeriods = (held: readonly DeferredObjectivePriorityReservation[]) => held.map((reservation) => ({
    deviceId: reservation.deviceId, admissionOnly: reservation.admissionOnly === true,
    startsAtMs: reservation.startsAtMs, admissionPowerKw: reservation.admissionPowerKw,
    plannedKWh: Number(reservation.plannedKWh.toFixed(6)),
  }));

  const bookedPeriods = (report: TaskEvaluationReport | undefined) => (
    readDiagnosticPlan(report?.diagnostic)?.plannedBuckets.filter((bucket) => bucket.plannedUsefulEnergyKWh > 0) ?? []
  );

  const bookedEnergy = (report: TaskEvaluationReport | undefined) => bookedPeriods(report)
    .reduce((sum, bucket) => sum + bucket.plannedUsefulEnergyKWh, 0);

  it('holds back only the booked top-up of a task accepted near its target, at its booked power', () => {
    const home = createHome(20);
    const [heater] = home.tick(START_MS);
    expect(heater!.diagnostic.evaluation.completion.kind).toBe('accepted_near_target');
    // One degree at 0.5 kWh per degree, planned on the lower step without rescue permissions.
    expect(bookedEnergy(heater)).toBeCloseTo(0.5, 6);
    const topUps = bookedPeriods(heater);
    // Its plan reads on track while its completion stays accepted.
    expect(readDiagnosticPlan(heater!.diagnostic)?.status).toBe('on_track');

    const { reports, held, unbookedPowerKw } = lowerPlanningInputs(() => home.tick(START_MS + 30_000));
    expect(freshIds(reports)).toEqual([LOWER_ID]);
    // Not the heater's 4 kW maximum step across the horizon, and not nothing.
    expect(unbookedPowerKw).toBe(0);
    expect(heldPeriods(held)).toEqual(topUps.map((bucket) => ({
      deviceId: home.id, admissionOnly: false, startsAtMs: bucket.startMs, admissionPowerKw: 2.5,
      plannedKWh: Number(bucket.plannedUsefulEnergyKWh.toFixed(6)),
    })));

    // The lower task books its whole need outside the top-up's draw.
    const lower = reports.find(({ diagnostic }) => diagnostic.deviceId === LOWER_ID);
    expect(bookedEnergy(lower)).toBeCloseTo(2, 6);
    const drawWindows = held.flatMap(({ energySegments }) => energySegments);
    for (const bucket of bookedPeriods(lower)) {
      for (const window of drawWindows) {
        expect(bucket.endMs <= window.startMs || bucket.startMs >= window.endMs).toBe(true);
      }
    }
  });

  it('plans a near-target goal sharing its heater its top-up without a grant, and holds back only that', () => {
    const home = createGroupedHome(20.5);
    const [heater] = home.tick(START_MS);
    const group = heater!;
    const goal = (id: string) => group.goals.find(({ objective }) => objective.goalIdentity?.id === id)!;
    expect(goal('user').diagnostic.evaluation.completion.kind).toBe('accepted_near_target');
    expect(goal('prepare').diagnostic.evaluation.completion.kind).toBe('target_reached');
    // Half a degree at 0.5 kWh per degree, planned without the user's budget exemption.
    expect(goal('user').diagnostic.energyNeededKWh).toBeCloseTo(0.25, 6);
    expect(goal('user').projection).toMatchObject({ shortfallKWh: 0 });
    // As a single goal's top-up, its plan reads on track.
    expect(readDiagnosticPlan(goal('user').diagnostic)?.status).toBe('on_track');
    const topUps = group.allocation!.actions.filter(({ plannedKWh }) => plannedKWh > 0);
    expect(topUps.reduce((sum, { plannedKWh }) => sum + plannedKWh, 0)).toBeCloseTo(0.25, 6);
    expect(topUps.map(({ sponsor }) => sponsor)).toEqual(topUps.map(() => undefined));
    const expected = topUps.map((action) => ({
      deviceId: home.id, admissionOnly: false, startsAtMs: action.startMs, admissionPowerKw: 2.5,
      plannedKWh: Number(action.plannedKWh.toFixed(6)),
    }));
    expect(heldPeriods(home.heldBack(heater!, START_MS))).toEqual(expected);
    // The saved status follows completion for both goals, as a single goal's revision does.
    const saved = heater!.diagnostic.allocation!;
    expect([saved.userProjection, ...saved.preparationProjections ?? []].map((view) => view?.planStatus))
      .toEqual(['satisfied', 'satisfied']);

    // The top-up runs when its period comes.
    const at = Math.max(topUps[0]!.startMs, START_MS + 1000);
    const served = home.evaluate(at, SERVING_LANE)[0]!;
    expect(served.currentAction).toMatchObject({ plannedKWh: topUps[0]!.plannedKWh });
    const admitted = resolveGroupedAdmission(served, buildPlanInputDevice({ id: home.id }), at, new Set(), everydayWithoutMode);
    expect(admitted).toMatchObject({ kind: 'planned', budgetExempt: false, deadlineFloorTargetC: 21 });

    const { held, unbookedPowerKw } = lowerPlanningInputs(() => home.tick(START_MS + 30_000));
    expect(unbookedPowerKw).toBe(0);
    expect(heldPeriods(held)).toEqual(expected);
  });

  it('runs a near-target preparation top-up on a shared heater as it needs in its cheapest period', () => {
    const home = createGroupedHome(20.5);
    // The user goal is met at 20 °C; the 21 °C preparation is the one accepted near its target.
    const [prepare] = home.preparationGoals.get(home.id)!;
    const user = home.settings.objectivesByDeviceId[home.id]!;
    if (user.kind !== 'temperature' || prepare!.kind !== 'temperature') throw new Error('Expected two heating goals');
    home.settings.objectivesByDeviceId[home.id] = { ...user, targetTemperatureC: 20 };
    home.preparationGoals.set(home.id, [{ ...prepare!, targetTemperatureC: 21 }]);
    const [heater] = home.tick(START_MS);
    const group = heater!;
    const goal = (id: string) => group.goals.find(({ objective }) => objective.goalIdentity?.id === id)!;
    expect(goal('user').diagnostic.evaluation.completion.kind).toBe('target_reached');
    expect(goal('prepare').diagnostic.evaluation.completion.kind).toBe('accepted_near_target');
    const topUps = group.allocation!.actions.filter(({ plannedKWh }) => plannedKWh > 0);
    expect(topUps.length).toBeGreaterThan(0);
    expect(topUps.every(({ sponsor }) => sponsor === undefined)).toBe(true);
    // The preparation's saved status is what its row in the mode preview reads.
    expect(heater!.diagnostic.allocation!.preparationProjections).toMatchObject([{ planStatus: 'satisfied' }]);

    const at = Math.max(topUps[0]!.startMs, START_MS + 1000);
    const served = home.evaluate(at, SERVING_LANE)[0]!;
    const device = steppedInputDevice({ id: home.id, selectedStepId: 'low', steppedLoadProfile: heaterSteps });
    // No cheaper period is booked after this one, so the top-up takes what it needs.
    const admitted = resolveGroupedAdmission(served, device, at, new Set(), everydayWithoutMode);
    expect(admitted).toMatchObject({ kind: 'planned', budgetExempt: false });
    expect(admitted).not.toHaveProperty('maximumStepId');
  });

  it('holds back a near-target preparation top-up at its booked power, with its mode load outside it', () => {
    const home = createHome(20);
    delete home.settings.objectivesByDeviceId[home.id];
    home.preparationGoals.set(home.id, [{
      ...home.objective, goalIdentity: { version: 1, id: 'prepare', revision: 1, startsAtMs: START_MS },
      preparation: { scheduleId: 'schedule', occurrenceKey: '2026-01-15|02:00', atMs: DEADLINE_MS, mode: 'home' },
    }]);
    const [heater] = home.tick(START_MS);
    expect(heater!.joint).toBeUndefined();
    expect(heater!.diagnostic.evaluation.completion.kind).toBe('accepted_near_target');
    expect(bookedEnergy(heater)).toBeCloseTo(0.5, 6);
    const topUps = bookedPeriods(heater);
    const { held, unbookedPowerKw } = lowerPlanningInputs(() => home.tick(START_MS + 30_000));
    // The same answer as a user task: the top-up at its booked power, not the
    // maximum step across the horizon.
    expect(unbookedPowerKw).toBe(0);
    expect(heldPeriods(held.filter(({ admissionOnly }) => admissionOnly !== true))).toEqual(topUps.map((bucket) => ({
      deviceId: home.id, admissionOnly: false, startsAtMs: bucket.startMs, admissionPowerKw: 2.5,
      plannedKWh: Number(bucket.plannedUsefulEnergyKWh.toFixed(6)),
    })));
    // Outside its bookings the heater follows its mode, so those periods carry its maximum step.
    const modeLoad = held.filter(({ admissionOnly }) => admissionOnly === true);
    expect(heldPeriods(modeLoad)).toEqual([{
      deviceId: home.id, admissionOnly: true, startsAtMs: START_MS + 30_000, admissionPowerKw: 4, plannedKWh: 0,
    }]);
    const bookedWindows = held.filter(({ admissionOnly }) => admissionOnly !== true)
      .flatMap(({ energySegments }) => energySegments);
    for (const gap of modeLoad[0]!.energySegments) {
      for (const window of bookedWindows) {
        expect(gap.endMs <= window.startMs || gap.startMs >= window.endMs).toBe(true);
      }
    }
  });

  it.each([false, true])('holds nothing back for a task with no work left, which still governs (grouped: %s)', (grouped) => {
    const home = grouped ? createGroupedHome(21.5) : createHome(21.5);
    const [heater] = home.tick(START_MS);
    const completions = heater!.goals.map(({ diagnostic }) => diagnostic.evaluation.completion.kind);
    expect(new Set(completions)).toEqual(new Set(['target_reached']));
    expect(heater!.diagnostic.evaluation.planning.kind).toBe('allocated');

    const { reports, held, unbookedPowerKw } = lowerPlanningInputs(() => home.tick(START_MS + 30_000));
    expect(held).toEqual([]);
    // It governs its device until its deadline, so its device is not charged at its maximum step either.
    expect(unbookedPowerKw).toBe(0);
    expect(bookedEnergy(reports.find(({ diagnostic }) => diagnostic.deviceId === LOWER_ID))).toBeCloseTo(2, 6);
  });

  // What the lower task plans around from a shared heater that holds a single goal's claims.
  const lowerView = (home: ReturnType<typeof createGroupedHome>, evaluate: () => TaskEvaluationReport[]) => {
    const { reports, held, unbookedPowerKw } = lowerPlanningInputs(evaluate);
    const lower = reports.find(({ diagnostic }) => diagnostic.deviceId === LOWER_ID);
    return {
      held: held.map((claim) => [claim.admissionOnly === true, claim.admissionPowerKw, ...claim.energySegments
        .flatMap(({ startMs, endMs }) => [(startMs - START_MS) / 60_000, (endMs - START_MS) / 60_000])]),
      unbookedPowerKw,
      lowerKWh: Number(bookedEnergy(lower).toFixed(3)),
      lowerFromMinutes: bookedPeriods(lower).map(({ startMs }) => (startMs - START_MS) / 60_000)[0],
    };
  };

  it.each([
    ['met', 21.5, false],
    ['preparation suppressed', 18, true],
  ])('holds no mode load for a shared heater before its user goal\'s window: %s', (_case, temperature, suppressed) => {
    const home = createGroupedHome(temperature);
    const user = home.settings.objectivesByDeviceId[home.id]!;
    // The user goal's window opens two hours in, so only the preparation stands now.
    const later: StoredObjectiveEntry = {
      ...user, goalIdentity: { version: 1, id: 'user', revision: 1, startsAtMs: START_MS + 2 * HOUR_MS },
    };
    home.settings.objectivesByDeviceId[home.id] = later;
    if (suppressed) home.readers.isReservationSuppressed = (_id, _deadline, preparation) => preparation !== undefined;
    home.tick(START_MS);
    const view = lowerView(home, () => home.tick(START_MS + 30_000));
    // Before, the heater also held its 4 kW maximum step as ordinary mode load in every unbooked minute
    // to the end of the reservations ([0.5, 482] met; [24, 120] and [132, 482] suppressed), so the
    // lower task booked nothing. A governing user goal now accounts for the device instead.
    expect(view.unbookedPowerKw).toBe(0);
    expect(view.held.filter(([ordinary]) => ordinary)).toEqual([]);
    expect(view.held).toEqual(suppressed ? [
      [false, 2.5, 0.5, 2], [false, 2.5, 2, 24], [false, 2.5, 120, 122], [false, 2.5, 122, 132],
    ] : []);
    expect(view).toMatchObject({ lowerKWh: 2, lowerFromMinutes: suppressed ? 24 : 0.5 });
  });

  it('keeps a shared heater that waits for its plan at its maximum step, also when its user goal is suppressed', () => {
    const home = createGroupedHome(18);
    const user = home.settings.objectivesByDeviceId[home.id]!;
    // An energy user goal beside a temperature preparation leaves the device waiting.
    home.settings.objectivesByDeviceId[home.id] = { ...user, kind: 'energy', targetEnergyKWh: 4 } as typeof user;
    home.readers.isReservationSuppressed = (_id, _deadline, preparation) => preparation === undefined;
    home.tick(START_MS);
    const view = lowerView(home, () => home.tick(START_MS + 30_000));
    // The preparation cannot plan, so the heater's 4 kW stays unbooked load and the lower task books nothing.
    expect(view).toEqual({ held: [], unbookedPowerKw: 4, lowerKWh: 0, lowerFromMinutes: undefined });
  });

  it('holds a heater\'s everyday load around its bookings until the last one, for the tasks below', () => {
    const home = createHome(18);
    home.setDrawsBetweenBookings(() => true);
    home.setPriceRead(() => prices().map((entry, index) => ({ ...entry, price: index === 2 ? 1 : 10 + index })));
    home.tick(START_MS);
    const view = lowerView(home, () => home.tick(START_MS + 30_000));
    const booked = view.held.filter(([ordinary]) => !ordinary);
    const lastBookedMinute = Math.max(...booked.map((row) => Number(row.at(-1))));
    expect(booked.length).toBeGreaterThan(0);
    expect(view.held.at(-1)?.slice(0, 3)).toEqual([true, 4, 0.5]);
    // The heater can take its 4 kW until then, so the lower task books after it.
    expect(view.unbookedPowerKw).toBe(0);
    expect(view.lowerKWh).toBe(2);
    expect(view.lowerFromMinutes).toBeGreaterThanOrEqual(lastBookedMinute);
  });

  // A suppressed user goal's device contributes nothing beyond the bookings a
  // goal still holds, so the preparation beside it adds no mode load.
  it.each([
    ['preparation with work', 18, [[false, 2.5, 0.5, 2], [false, 2.5, 2, 36]], 36],
    ['preparation met', 21.5, [], 0.5],
  ])('holds only bookings for a shared heater whose user goal is suppressed: %s', (_case, temperature, held, from) => {
    const home = createGroupedHome(temperature);
    home.readers.isReservationSuppressed = (_id, _deadline, preparation) => preparation === undefined;
    home.tick(START_MS);
    const view = lowerView(home, () => home.tick(START_MS + 30_000));
    expect(view).toEqual({ held, unbookedPowerKw: 0, lowerKWh: 2, lowerFromMinutes: from });
  });

  it.each([false, true])('does not govern a device before it has a plan (grouped: %s)', (grouped) => {
    const home = grouped ? createGroupedHome(20) : createHome(20);
    const { reports, held, unbookedPowerKw } = lowerPlanningInputs(() => home.evaluate(START_MS, SERVING_LANE));
    const [heater] = reports;
    expect(heater!.diagnostic.evaluation.planning.kind).not.toBe('allocated');
    expect(heater!.allocation).toBeUndefined();
    expect(held).toEqual([]);
    expect(unbookedPowerKw).toBe(4);
  });
});

describe('rows saved before every allocation context named each device\'s goals', () => {
  // Rows the release before goal lists wrote for these scenarios, three ticks in.
  const saved = JSON.parse(readFileSync(
    path.resolve(__dirname, '../fixtures/activePlanRowsBeforeGoalKeys.json'), 'utf8',
  )) as Record<string, Record<string, unknown>>;
  const insertSaved = (scenario: string) => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = createActivePlanStore(db);
    const insert = db.prepare('INSERT INTO deferred_objective_active_plans (device_id, plan_json) VALUES (?, ?)');
    for (const [deviceId, row] of Object.entries(saved[scenario]!)) insert.run(deviceId, JSON.stringify(row));
    return { db, store };
  };
  const short = START_MS + 2 * HOUR_MS + 2 * 60_000;
  const identified = (entry: StoredObjectiveEntry, id: string): StoredObjectiveEntry => ({
    ...entry, goalIdentity: { version: 1, id, revision: 1, startsAtMs: START_MS - HOUR_MS },
  });
  const energy = (id: string, deadlineAtMs = short) => identified({
    enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 1, deadlineAtMs,
  }, id);
  type Load = () => DeferredObjectiveActivePlansV2;
  const scenarios: Record<string, (load?: Load) => { home: ReturnType<typeof createHarness>; startMs: number }> = {
    'single-pair': (load) => {
      const home = createHarness(2, load);
      home.settings.objectivesByDeviceId['load-1'] = energy('high');
      home.settings.objectivesByDeviceId['load-2'] = energy('low');
      return { home, startMs: START_MS };
    },
    shared: (load) => {
      const home = createGroupedHarness(load);
      home.settings.objectivesByDeviceId['load-2'] = energy('low', home.deadlineAtMs);
      return { home, startMs: home.now };
    },
    'higher-learning': (load) => {
      const home = createHarness(2, load);
      home.devices[0] = { ...deviceFor('load-1'), deviceType: 'temperature', currentTemperature: 20 };
      home.settings.objectivesByDeviceId['load-1'] = identified({
        enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 40, deadlineAtMs: short,
      }, 'high');
      home.settings.objectivesByDeviceId['load-2'] = energy('low');
      return { home, startMs: START_MS };
    },
    'higher-awaiting-prices': (load) => {
      const home = createHarness(2, load);
      const later = short + HOUR_MS;
      home.settings.objectivesByDeviceId['load-1'] = energy('high', later);
      home.settings.objectivesByDeviceId['load-2'] = energy('low');
      home.setPriceRead((_s, endMs) => endMs === later ? [] : prices());
      return { home, startMs: START_MS };
    },
    'higher-met': (load) => {
      const home = createHeatingHarness(load, 2);
      home.devices[0] = { ...home.devices[0]!, currentTemperature: 22 };
      home.settings.objectivesByDeviceId['load-1'] = identified({ ...home.objective, deadlineAtMs: short }, 'high');
      home.settings.objectivesByDeviceId['load-2'] = energy('low');
      return { home, startMs: START_MS };
    },
  };
  const runThreeTicks = (scenario: string) => {
    const run = scenarios[scenario]!();
    for (const delay of [0, 30_000, 60_000]) run.home.tick(run.startMs + delay);
    return run;
  };

  const restore = (scenario: string, store = insertSaved(scenario).store) => {
    const loaded = store.read()!;
    return { loaded, ...scenarios[scenario]!(() => loaded) };
  };
  const loadTwo = (reports: readonly TaskEvaluationReport[]) => reports.find(({ diagnostic }) => (
    diagnostic.deviceId === 'load-2'
  ))!.diagnostic;

  it.each(['single-pair', 'shared', 'higher-met'])('serves %s exactly as the same plans without a restart', (scenario) => {
    const control = runThreeTicks(scenario);
    const { loaded, home, startMs } = restore(scenario);
    expect(loaded).toEqual(control.home.recorder.getPlanningSnapshot());
    for (const at of [startMs + 61_000, startMs + HOUR_MS]) {
      expect(home.evaluate(at, SERVING_LANE)).toEqual(control.home.evaluate(at, SERVING_LANE));
    }
    for (const at of [startMs + 90_000, startMs + 120_000]) {
      expect(home.tick(at)).toEqual(control.home.tick(at));
    }
  });

  it.each(['higher-learning', 'higher-awaiting-prices'])(
    'replans the task below a higher task that held no plan once (%s)', (scenario) => {
      const { loaded, home, startMs } = restore(scenario);
      const saved = loaded.plansByDeviceId['load-2']!;
      expect(saved.authority).toBeUndefined();
      expect(saved.latest).toMatchObject({ revision: 1, allocationContext: { kind: 'reviewed' } });
      expect(loadTwo(home.tick(startMs + 90_000))).toMatchObject({
        reasonCode: 'objective_waiting_for_plan',
        evaluation: { planning: { kind: 'awaiting_plan', device: 'replanning' } },
      });
      expect(freshIds(home.tick(startMs + 120_000))).toEqual(['load-2']);
      expect(loadTwo(home.tick(startMs + 150_000)).evaluation.planning).toMatchObject({
        kind: 'allocated', plan: { frozenRead: true },
      });
      expect(home.recorder.getPlanningSnapshot().plansByDeviceId['load-2']).toMatchObject({
        latest: { revision: 2, reason: 'schedule_revised' }, authority: { revision: 2 },
      });
    },
  );

  it('deletes no saved row when a store writes before it has read', () => {
    const { loaded } = restore('shared');
    const { db, store } = insertSaved('shared');
    store.write(loaded);
    expect(db.prepare('SELECT COUNT(*) AS n FROM deferred_objective_active_plans').get()).toEqual({ n: 2 });
    expect(createActivePlanStore(db).read()).toEqual(loaded);
  });
});
