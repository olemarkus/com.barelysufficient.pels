import { readDiagnosticPlan } from '../helpers/taskDiagnosticFixture';
import { fixtureListStatus } from '../helpers/activePlanFixtures';
import { taskSourceDefaults } from '../helpers/taskEvaluationDefaults';
import { CurrentPeriodNeedChecks } from '../../lib/objectives/deferredObjectives/currentPeriodNeed';
import { TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import { resolveTaskDeliveryControl } from '../../lib/plan/taskDeliveryControl';
import { resolveDeviceExecutionState } from '../../lib/executor/deviceExecutionState';
import { buildExecutableDeviceIntent } from '../utils/executionDecisionFixture';
import { buildExecutableObservedDeviceState } from '../../lib/executor/executablePlanProjection';
import type { ExecutorDeviceRead } from '../../lib/executor/executorDeviceRead';
// Multi-owner integration reproduction: relay on/off + measured watts, or EV SoC +
// car charge limit, with real lifecycle, diagnostics, allocation, energy and
// history recorders. No allocator milestone or internal status is supplied.
import { describe, expect, it } from 'vitest';
import { DeferredObjectiveLifecycleEmitter } from '../../lib/objectives/deferredObjectives/lifecycleEmitter';
import {
  createDeferredObjectiveHoursRemainingBus,
  createDeferredObjectiveHoursRemainingTracker,
} from '../../lib/objectives/deferredObjectives';
import { DeferredObjectivePlanHistoryRecorder, type PlanHistoryLoadResult } from '../../lib/objectives/deferredObjectives/planHistory';
import { DeferredObjectiveActivePlanRecorder } from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import { EnergyTaskDeliveryTracker } from '../../lib/objectives/deferredObjectives/energyDelivery';
import type { TaskDeliveryCheckpoint } from '../../lib/objectives/deferredObjectives/taskDeliveryTracker';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';
import { buildFixtureDiagnostics, SERVING_LANE } from '../helpers/taskEvaluationFixture';
import { applyDeferredAdmissionToInput } from '../../lib/objectives/deferredObjectives/admission';
import { applyDeferredObjectiveAdmission } from '../helpers/taskAdmission';
import { priceHorizonFromStore } from '../helpers/priceHorizonFromStore';
import type { CombinedPricesV2 } from '../../lib/price/priceTypes';
import type { DeferredObjectiveDiagnostic } from '../../lib/objectives/deferredObjectives/diagnosticTypes';
import type { DeferredObjectiveRoster } from '../../packages/contracts/src/deferredObjectiveSettings';
import type { DeferredObjectiveActivePlansV2 } from '../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectivePlanRevisionEvent } from '../../lib/objectives/deferredObjectives/planRevisionBus';
import type { TaskDeliveryControl, TaskDeviceConstraint } from '../../packages/contracts/src/taskDelivery';
import { formatDeviceIdleHistoryReason } from '../../packages/shared-domain/src/deferredPlanHistoryPostmortem';
import { NO_TASK_PERMISSIONS } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { effectivePlanStatusOf } from '../../lib/objectives/deferredObjectives/effectivePlanStatusEvents';
import { resolveSmartTaskWidgetDetailCopy } from '../../packages/shared-domain/src/smartTaskCopy/widgetCopy';
import { objectiveRosterFor } from '../utils/objectiveRoster';
import { resolveDeferredPlanHistoryMissAttribution } from '../../packages/shared-domain/src/deferredPlanHistoryAttribution';
import { type MeteredPlanInputDevice, withBinaryDiscriminant } from '../../lib/plan/planTypes';
import { buildPlanMeta, buildPlanDevice, fixtureControlPosture, withFixtureResidualKw } from '../utils/planTestUtils';
import { stateOfChargeFixture } from '../utils/stateOfChargeFixture';
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import { createMemoryEnergyDeliveryStore, inertPlanHistoryDeps, noDeviceExclusion, noStallEvidence } from '../helpers/deferredObjectiveWiringFixtures';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';

const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;
const START_MS = Date.UTC(2026, 0, 1, 17);
const DEADLINE_MS = START_MS + 4 * HOUR_MS;
const HIGH_ID = 'heater-relay';
const LOW_ID = 'second-relay';

type Device = MeteredPlanInputDevice & {
  thermalDirection: 'heating'; stateOfCharge?: ReturnType<typeof stateOfChargeFixture>;
};
const relay = (id: string, drawKw: number, nowMs: number): Device => withBinaryDiscriminant(withFixtureResidualKw({
  id, name: id, available: true, currentDrawKw: drawKw,
  expectedPowerKw: 2, expectedPowerSource: 'measured-peak',
  commandableNow: true, objectiveSessionInactive: false, waitingForCarAssociation: false,
  boostSupported: false, boostRequested: false,
  hasStandingDemand: true, surplusTracking: false, confirmedNotDrawing: false,
  targets: [], binaryCapabilityId: 'onoff', binaryControl: { on: true },
  control: fixtureControlPosture({ controllable: true }),
  controlModel: 'binary_power',
  deviceType: 'onoff', lastFreshDataMs: nowMs, thermalDirection: 'heating',
})) as unknown as Device;

const charger = (percent: number, limitPercent: number, drawKw: number, nowMs: number): Device => {
  const snapshot = stateOfChargeFixture({ percent, observedAtMs: nowMs, carId: 'car' });
  return {
    ...relay(HIGH_ID, drawKw, nowMs),
    isEvCharger: true,
    stateOfCharge: {
      ...snapshot,
      source: { kind: 'car', carId: 'car', chargeLimitPercent: limitPercent },
      level: { kind: 'known', percent, observedAtMs: nowMs, carId: 'car', carChargeLimitPercent: limitPercent },
    },
  };
};

const prices: CombinedPricesV2 = {
  version: 2,
  days: {
    '2026-01-01': {
      hours: Array.from({ length: 24 }, (_, hour) => ({
        startsAt: new Date(Date.UTC(2026, 0, 1, hour)).toISOString(),
        total: 10, isCheap: false, isExpensive: false,
      })),
    },
  },
  avgPrice: 10, lowThreshold: 5, highThreshold: 15,
  priceScheme: 'norway', priceUnit: 'øre/kWh',
};
const priceHorizon = (nowMs: number, deadlineMs: number) => priceHorizonFromStore(prices, nowMs, deadlineMs);
const priorities = createFixturePriorityQuery([{ id: HIGH_ID, priority: 1 }, { id: LOW_ID, priority: 2 }]);

const energySettings = (targetEnergyKWh = 6): DeferredObjectiveRoster => objectiveRosterFor({
  objectivesByDeviceId: {
    [HIGH_ID]: { enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh, deadlineAtMs: DEADLINE_MS },
    [LOW_ID]: { enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 4, deadlineAtMs: DEADLINE_MS },
  },
});
// One task, half the window's room: the earliest hours are claimed (flat
// prices tie-break earlier first) and the plan has margin.
const claimedEnergySettings = (): DeferredObjectiveRoster => objectiveRosterFor({
  objectivesByDeviceId: {
    [HIGH_ID]: { enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 4, deadlineAtMs: DEADLINE_MS },
  },
});
const ALWAYS_RESCUE = {
  exemptFromBudget: 'always', limitLowerPriorityDevices: 'always', pauseLowerPriorityDevices: 'always',
} as const;
const evSettings = (rescue?: typeof ALWAYS_RESCUE): DeferredObjectiveRoster => objectiveRosterFor({
  objectivesByDeviceId: {
    [HIGH_ID]: {
      enabled: true, kind: 'ev_soc', enforcement: 'soft', targetPercent: 80, deadlineAtMs: DEADLINE_MS,
      ...(rescue ? { rescue } : {}),
    },
  },
});

// Stores are the external persistence seam. Restart constructs fresh owners
// against the same durable rows; no observation/time anchor is injected.
const createScenario = (settings: DeferredObjectiveRoster) => {
  const energyStore = createMemoryEnergyDeliveryStore();
  let persistedHistory: PlanHistoryLoadResult = {
    snapshot: { version: 7, entries: [] }, persistenceSafe: true, meteredDeliveryStates: [],
  };
  let persistedEvidence: readonly TaskDeliveryCheckpoint[] = [];
  let persistedActive: DeferredObjectiveActivePlansV2 | null = null;
  let devices: Device[] = [];
  let reported: DeferredObjectiveDiagnostic[] = [];
  let active: DeferredObjectiveActivePlanRecorder;
  let history: DeferredObjectivePlanHistoryRecorder;
  let energy: EnergyTaskDeliveryTracker;
  let lifecycle: DeferredObjectiveLifecycleEmitter;
  // The plan owner's decision for the task's device, when a case drives one
  // (a capacity shed, a settle). Absent, the device runs at PELS' requested
  // setting, resolved through the real control resolver below.
  let planDecision: TaskDeliveryControl | null = null;
  // The car link's own stop, when a case drives one PELS cannot see in the
  // car's reported limit. Absent, the device owner reports a car idle at its
  // reported limit, as the qualified-limit path does.
  let constraintOverride: TaskDeviceConstraint | null = null;
  const getDeviceConstraint = (deviceId: string): TaskDeviceConstraint => {
    if (constraintOverride !== null && deviceId === HIGH_ID) return constraintOverride;
    const device = devices.find((entry) => entry.id === deviceId);
    const level = device?.stateOfCharge?.level;
    return device?.currentDrawKw === 0 && level?.kind === 'known'
      && level.carChargeLimitPercent !== undefined && level.percent >= level.carChargeLimitPercent
      ? { kind: 'limit_reached' } : { kind: 'none' };
  };
  const revisionEvents: DeferredObjectivePlanRevisionEvent[] = [];
  const powerTracker = {
    objectiveProfiles: {
      [HIGH_ID]: {
        updatedAtMs: START_MS,
        lastSample: { observedAtMs: START_MS, value: 60 },
        kwhPerUnit: { sampleCount: 8, mean: 0.2, m2: 0, min: 0.2, max: 0.2, confidence: 'high' as const, lastUpdatedMs: START_MS },
        acceptedSamples: 8, rejectedSamples: 0,
      },
    },
  };
  const restart = () => {
    energy = new EnergyTaskDeliveryTracker(energyStore, () => true, () => false, {
      read: () => persistedEvidence,
      write: (states) => { persistedEvidence = states; },
    });
    active = new DeferredObjectiveActivePlanRecorder({
      load: () => persistedActive, save: (value) => { persistedActive = value; return true; },
      onRevisionWritten: (event) => { revisionEvents.push(event); },
    });
    const historyDeps = inertPlanHistoryDeps();
    history = new DeferredObjectivePlanHistoryRecorder({
      ...historyDeps,
      offlineRecovery: { ...historyDeps.offlineRecovery, readFreshRoster: () => ({ status: 'resolved', settings }) },
      getLiveDrawAt: (deviceId) => devices.find((entry) => entry.id === deviceId)?.currentDrawKw ?? null,
      deliveryEvidence: energy.deliveryEvidence.getDeliveryEvidence,
      load: () => persistedHistory,
      save: (snapshot, meteredDeliveryStates) => {
        persistedHistory = JSON.parse(JSON.stringify({ snapshot, meteredDeliveryStates, persistenceSafe: true }));
        return true;
      },
    });
    lifecycle = new DeferredObjectiveLifecycleEmitter({
      source: {
        evSmartTaskSettings: () => undefined,
        prefersContinuousCharging: () => false,
        ...taskSourceDefaults,
        getChargingPhaseEnvelopes: () => new Map(),
        state: {
          allocationRoster: new TaskAllocationRoster(() => new Date(START_MS)),
          currentPeriodNeedChecks: new CurrentPeriodNeedChecks(),
        },
        hasSolarProduction: () => false,
        getThermalDirection: () => 'heating',
        getTimeZone: () => 'UTC',
        getPowerTracker: () => powerTracker,
        buildPriceHorizon: priceHorizon, getPriceOptimizationEnabled: () => true,
        getDeferredObjectiveActivePlans: () => active.getPlanningSnapshot(),
        getGrossBackgroundKwh: () => undefined,
        getCapacitySettings: () => capacityOnlyPowerLimits(2),
        getPrioritiesForDevices: priorities,
        resolveDeviceExclusion: noDeviceExclusion, getStallClassification: noStallEvidence,
        hasObservedTask: () => false,
        getDeliveredEnergyKWh: energy.getDeliveredKWh, isReservationSuppressed: energy.deliveryEvidence.isReservationSuppressed,
        getEnergyIdleState: (id, deadline, identity) => energy.deliveryEvidence.getDeliveryEvidence(id, deadline, undefined, identity).energyIdle,
        getDeviceConstraint,
      },
      getDeferredObjectiveSettings: () => settings,
      getDevices: () => devices, getDailyBudgetSnapshot: () => null,
      energyDelivery: energy,
      isLiveMeasuredDraw: () => true,
      // The simulated relay/charger remains on at PELS' requested setting.
      // Whole-home control is not imposing any lower setting in this case.
      getDeliveryControl: (deviceId) => {
        const device = devices.find((entry) => entry.id === deviceId);
        if (!device) return { kind: 'no_decision' };
        if (planDecision !== null && deviceId === HIGH_ID) return planDecision;
        const planDevice = buildPlanDevice({
          id: device.id, name: device.name, deviceType: 'onoff',
          currentOn: true, currentState: 'on', plannedState: 'keep',
          binaryCapabilityId: 'onoff', control: fixtureControlPosture({ controllable: true }),
        });
        const observed = buildExecutableObservedDeviceState({
          id: device.id, name: device.name, available: true, isEvCharger: false,
          targets: [], binaryControl: { on: true },
        } as ExecutorDeviceRead, undefined);
        return resolveTaskDeliveryControl(planDevice, resolveDeviceExecutionState(
          buildExecutableDeviceIntent(planDevice, buildPlanMeta(), false), observed,
          { binary: { kind: 'none' }, step: { kind: 'none' }, target: null, refusedStops: 0, unansweredStepCommands: { kind: 'none' as const } }, false,
        ));
      },
      // Device-owner semantic port; the car correlation and qualified-limit
      // production path is covered by evCarLinkProducer.test.ts.
      getDeviceConstraint,
      observeDeferredObjectivePlanHistory: (...args) => history.observe(...args),
      observeDeferredObjectiveActivePlans: (diagnostics, nowMs) => {
        reported = diagnostics;
        active.observe(diagnostics, nowMs);
      },
      deferredObjectiveHoursRemainingBus: createDeferredObjectiveHoursRemainingBus(),
      deferredObjectiveHoursRemainingTracker: createDeferredObjectiveHoursRemainingTracker({ load: () => undefined, save: () => {} }),
    });
  };
  restart();
  const tick = (nowMs: number, observed: Device[]) => {
    devices = observed;
    lifecycle.tick(nowMs);
    history.flushIfDirty();
    active.flushIfDirty();
    energy.flushIfDirty();
    return reported;
  };
  const build = (nowMs: number, priceOptimizationEnabled = true) => buildFixtureDiagnostics({
    hasSolarProduction: false,
    nowMs, timeZone: 'UTC', devices, settings, powerTracker,
    dailyBudgetSnapshot: null, buildPriceHorizon: priceHorizon,
    priceOptimizationEnabled, powerLimits: capacityOnlyPowerLimits(2),
    activePlans: active.getPlanningSnapshot(), getPrioritiesForDevices: priorities,
    resolveDeviceExclusion: noDeviceExclusion, getStallClassification: noStallEvidence,
    hasObservedTask: () => false,
    getDeliveredEnergyKWh: energy.getDeliveredKWh, isReservationSuppressed: energy.deliveryEvidence.isReservationSuppressed,
    getEnergyIdleState: (id, deadline, identity) => energy.deliveryEvidence.getDeliveryEvidence(id, deadline, undefined, identity).energyIdle,
    getDeviceConstraint,
  }, SERVING_LANE);
  return {
    tick, build, restart,
    setPlanDecision: (control: TaskDeliveryControl | null) => { planDecision = control; },
    setDeviceConstraint: (constraint: TaskDeviceConstraint | null) => { constraintOverride = constraint; },
    revisionEvents: () => [...revisionEvents],
    activePlan: (deviceId = HIGH_ID) => {
      const plan = active.getActivePlansSnapshot()?.plansByDeviceId[deviceId];
      if (!plan) throw new Error('Missing active plan');
      return plan;
    },
    evidence: () => energy.deliveryEvidence.getDeliveryEvidence(HIGH_ID, DEADLINE_MS),
    reservationSuppressed: () => energy.deliveryEvidence.isReservationSuppressed(HIGH_ID, DEADLINE_MS),
    delivered: () => energy.getDeliveredKWh(HIGH_ID, DEADLINE_MS),
    archive: () => history.getHistorySnapshot(),
    persisted: () => persistedHistory,
    checkpoint: (deviceId: string) => persistedEvidence.find((row) => row.deviceId === deviceId),
  };
};
const task = (diagnostics: DeferredObjectiveDiagnostic[], id: string) => {
  const diagnostic = diagnostics.find((entry) => entry.deviceId === id);
  if (!diagnostic) throw new Error(`Missing diagnostic for ${id}`);
  return diagnostic;
};
const plannedKWh = (diagnostic: DeferredObjectiveDiagnostic) => readDiagnosticPlan(diagnostic)?.plannedUsefulEnergyKWh ?? 0;


describe('task delivery evidence at the device boundary', () => {
  it('keeps a stopped charger energy task unmet, releases reservations, and recovers when drawing resumes', () => {
    const scenario = createScenario(energySettings());
    // A charger below the car limit can stop without qualifying for relay idle completion.
    const observed = (atMs: number, highKw: number) => [charger(60, 80, highKw, atMs), relay(LOW_ID, 0.02, atMs)];
    for (let minutes = 0; minutes < 20; minutes += 5) {
      scenario.tick(START_MS + minutes * MIN_MS, observed(START_MS + minutes * MIN_MS, 2));
    }
    const stoppedAt = START_MS + 20 * MIN_MS;
    scenario.tick(stoppedAt, observed(stoppedAt, 0));
    const before = plannedKWh(task(scenario.build(stoppedAt), LOW_ID));
    const beforeCount = scenario.delivered();
    expect(beforeCount).toBeGreaterThan(0);
    expect(beforeCount).toBeLessThan(6);
    for (let minutes = 21; minutes < 35; minutes += 1) {
      scenario.tick(START_MS + minutes * MIN_MS, observed(START_MS + minutes * MIN_MS, 0));
    }
    expect(scenario.evidence().nonDelivery.kind).toBe('watching');
    const confirmedAt = START_MS + 35 * MIN_MS;
    const confirmed = task(scenario.tick(confirmedAt, observed(confirmedAt, 0)), HIGH_ID);
    expect(confirmed.trajectory).toEqual({ kind: 'resolved', status: 'at_risk' });
    expect(confirmed.reasonCode).toBe('objective_not_accepting_energy');
    // The persisted plan every surface reads carries the confirmed cause, and the
    // list chip and widget row say what the device needs, not "limited time".
    const plan = scenario.activePlan();
    expect(plan.diagnosticReasonCode).toBe('objective_not_accepting_energy');
    const statusId = fixtureListStatus(plan, confirmedAt);
    expect(statusId).toBe('at_risk');
    expect(effectivePlanStatusOf(plan)).toBe('at_risk');
    expect(resolveSmartTaskWidgetDetailCopy({ statusId, diagnosticReasonCode: plan.diagnosticReasonCode }))
      .toEqual({ whyLabel: 'Device stopped taking power.', recourseHint: null });
    expect(confirmed.currentValue).toBeCloseTo(beforeCount);
    expect(scenario.evidence().explanation).toMatchObject({
      kind: 'recorded', primary: { kind: 'blocked', cause: 'device_not_accepting' },
    });
    expect(scenario.evidence().nonDelivery.kind).toBe('confirmed');
    const decision = applyDeferredObjectiveAdmission((scenario.build(confirmedAt)).map((diagnostic) => diagnostic.evaluation), observed(confirmedAt, 0)).get(HIGH_ID);
    expect(decision?.kind).toBe('planned');

    // Lower tasks acquire the freed physical room at the ordinary :58 settle.
    const settleAt = START_MS + 58 * MIN_MS;
    for (let atMs = confirmedAt + MIN_MS; atMs <= settleAt; atMs += MIN_MS) {
      scenario.tick(atMs, observed(atMs, 0));
    }
    // The lower task plans on the next tick after the higher one.
    const lowerTurn = settleAt + 30_000;
    scenario.tick(lowerTurn, observed(lowerTurn, 0));
    const freed = plannedKWh(task(scenario.build(lowerTurn), LOW_ID));
    expect(freed).toBeGreaterThan(before);

    const resumedAt = START_MS + HOUR_MS;
    scenario.tick(resumedAt, observed(resumedAt, 2));
    expect(scenario.evidence().nonDelivery.kind).toBe('none');
    expect(scenario.evidence().explanation).toMatchObject({ kind: 'recorded', primary: { kind: 'clear' } });
    const nextSettle = START_MS + HOUR_MS + 58 * MIN_MS;
    scenario.tick(nextSettle, observed(nextSettle, 2));
    expect(scenario.delivered()).toBeGreaterThan(beforeCount);
    scenario.tick(nextSettle + 30_000, observed(nextSettle + 30_000, 2));
    expect(plannedKWh(task(scenario.build(nextSettle + 30_000), LOW_ID))).toBeLessThan(freed);
  });

  it('keeps governing the idle relay after its last booked interval', () => {
    const scenario = createScenario(claimedEnergySettings());
    for (let minute = 0; minute <= 181; minute += 1) {
      const atMs = START_MS + minute * MIN_MS;
      scenario.tick(atMs, [relay(HIGH_ID, minute < 10 ? 2 : 0, atMs)]);
    }
    const nowMs = START_MS + 181 * MIN_MS;
    expect(scenario.activePlan().latest?.hours.every((hour) => hour.endsAtMs <= nowMs)).toBe(true);
    const served = task(scenario.build(nowMs), HIGH_ID);
    expect(served.evaluation.planning).toMatchObject({ kind: 'allocated', plan: { currentHourClaim: 'released' } });
    const decisions = applyDeferredObjectiveAdmission([served.evaluation], [relay(HIGH_ID, 0, nowMs)]);
    expect(decisions.get(HIGH_ID)).toMatchObject({ kind: 'idle' });
  });

  it('only serves a relay idle latch to the same goal before the next tick', () => {
    const settings = energySettings();
    const original: StoredObjectiveEntry = {
      ...settings.objectivesByDeviceId[HIGH_ID]!,
      goalIdentity: { version: 1, id: 'first', revision: 1, startsAtMs: START_MS },
    };
    settings.objectivesByDeviceId[HIGH_ID] = original;
    const scenario = createScenario(settings);
    for (let minute = 0; minute < 70; minute += 1) {
      const nowMs = START_MS + minute * MIN_MS;
      scenario.tick(nowMs, [relay(HIGH_ID, minute < 20 ? 2 : 0, nowMs), relay(LOW_ID, 0.02, nowMs)]);
    }
    const nowMs = START_MS + 70 * MIN_MS;
    expect(scenario.evidence().energyIdle).toEqual({ kind: 'accepted' });
    const revised: StoredObjectiveEntry = { ...original, goalIdentity: { ...original.goalIdentity!, revision: 2 } };
    settings.objectivesByDeviceId[HIGH_ID] = revised;
    expect(task(scenario.build(nowMs), HIGH_ID).evaluation.usesAvailablePower).toBe(true);
    const replacement: StoredObjectiveEntry = {
      ...original,
      goalIdentity: { version: 1, id: 'second', revision: 1, startsAtMs: nowMs },
    };
    settings.objectivesByDeviceId[HIGH_ID] = replacement;
    expect(task(scenario.build(nowMs), HIGH_ID).evaluation.usesAvailablePower).not.toBe(true);
  });

  it('rebooks a cycling relay around the lower task that used its released room', () => {
    const scenario = createScenario(energySettings());
    const sample = (minute: number, drawKw: number) => {
      const nowMs = START_MS + minute * MIN_MS;
      return scenario.tick(nowMs, [relay(HIGH_ID, drawKw, nowMs), relay(LOW_ID, 0.02, nowMs)]);
    };
    for (let minute = 0; minute < 20; minute += 1) sample(minute, 2);
    for (let minute = 20; minute < 70; minute += 1) sample(minute, 0);
    expect(scenario.activePlan().liveCompletion.kind).toBe('device_idle');
    expect(scenario.activePlan().latest?.hours.some((hour) => (
      hour.endsAtMs > START_MS + 70 * MIN_MS && hour.plannedKWh > 0
    ))).toBe(false);
    for (let minute = 70; minute < 118; minute += 1) sample(minute, 2);
    const lowerCommitment = scenario.activePlan(LOW_ID).latest;
    expect(lowerCommitment?.hours.some((hour) => (
      hour.endsAtMs > START_MS + 118 * MIN_MS && hour.plannedKWh > 0
    ))).toBe(true);
    const cycle = sample(118, 2);
    expect(task(cycle, LOW_ID).evaluation.planning.kind).toBe('allocated');
    expect(scenario.activePlan(LOW_ID).latest).toEqual(lowerCommitment);
    const served = scenario.build(START_MS + 118 * MIN_MS);
    expect(task(served, LOW_ID).evaluation.planning.kind).toBe('allocated');
    expect(scenario.activePlan().latest?.hours.some((hour) => (
      hour.endsAtMs > START_MS + 118 * MIN_MS && hour.plannedKWh > 0
    ))).toBe(true);
  });

  it('keeps a claimed hour on track through capacity shed and settle cycles, with no status event', () => {
    // Production: an EV task 3 h from its deadline, shed by the house capacity
    // limit in its claimed hour, flipped At risk <-> On track on every
    // shed/cooldown cycle and fired the status Flow trigger each time. Capacity
    // limiting and settles are PELS' own decisions, which the plan prices in.
    const scenario = createScenario(claimedEnergySettings());
    const observed = (atMs: number, kw: number) => [charger(60, 80, kw, atMs)];
    const first = task(scenario.tick(START_MS, observed(START_MS, 2)), HIGH_ID);
    expect(first.trajectory).toEqual({ kind: 'resolved', status: 'on_track' });
    expect(first.evaluation.planning.kind === 'allocated'
      && first.evaluation.planning.plan.currentHourClaim).toBe('claimed');
    const eventsBefore = scenario.revisionEvents().length;
    const cycle: { control: TaskDeliveryControl; kw: number }[] = [
      { control: { kind: 'restricted', cause: 'capacity_limited' }, kw: 0 },
      { control: { kind: 'pending' }, kw: 0 },
      { control: { kind: 'restricted', cause: 'budget_limited' }, kw: 0 },
      { control: { kind: 'restricted', cause: 'priority_limited' }, kw: 0 },
      { control: { kind: 'failed' }, kw: 0 },
      { control: { kind: 'permitted' }, kw: 2 },
    ];
    // Stays inside the hour: the :58 settle is the plan's own chance to re-plan.
    for (let step = 1; step <= 24; step += 1) {
      const atMs = START_MS + step * 2 * MIN_MS;
      const decision = cycle[step % cycle.length];
      if (!decision) throw new Error('Missing cycle step');
      const { control, kw } = decision;
      scenario.setPlanDecision(control);
      const diagnostic = task(scenario.tick(atMs, observed(atMs, kw)), HIGH_ID);
      expect(diagnostic.trajectory).toEqual({ kind: 'resolved', status: 'on_track' });
      expect(scenario.activePlan().diagnosticReasonCode).toBeUndefined();
      expect(effectivePlanStatusOf(scenario.activePlan())).toBe('on_track');
    }
    // No status change reaches the "Smart task status changed" Flow trigger.
    expect(scenario.revisionEvents().slice(eventsBefore).filter((event) => event.eventType === 'revision_written'
      && event.effectivePlanStatus !== undefined && event.effectivePlanStatus !== event.previousPlanStatus)).toEqual([]);
    // The holds still count as delivery evidence for the past-task explanation.
    expect(scenario.evidence().explanation).toMatchObject({
      kind: 'recorded', contributors: expect.arrayContaining(['capacity_limited', 'control_pending']),
    });
  });

  it('keeps a device that stopped taking power at risk through PELS\'s own holds, with one status event', () => {
    // A charger below its limit that stops drawing is confirmed after 15 minutes
    // of permitted delivery. A shed or settle tick afterwards is PELS's own
    // decision and no evidence the device would draw: the status must not flip
    // back to on track and fire the status Flow again each time.
    const scenario = createScenario(claimedEnergySettings());
    const observed = (atMs: number, kw: number) => [charger(60, 80, kw, atMs)];
    scenario.tick(START_MS, observed(START_MS, 2));
    const eventsBefore = scenario.revisionEvents().length;
    scenario.setPlanDecision({ kind: 'permitted' });
    for (let minutes = 2; minutes <= 18; minutes += 1) {
      scenario.tick(START_MS + minutes * MIN_MS, observed(START_MS + minutes * MIN_MS, 0));
    }
    expect(scenario.evidence().nonDelivery.kind).toBe('confirmed');
    expect(scenario.activePlan().diagnosticReasonCode).toBe('objective_not_accepting_energy');
    expect(scenario.reservationSuppressed()).toBe(true);

    const holds: TaskDeliveryControl[] = [
      { kind: 'restricted', cause: 'capacity_limited' }, { kind: 'pending' },
      { kind: 'restricted', cause: 'budget_limited' }, { kind: 'permitted' },
    ];
    for (let step = 1; step <= 12; step += 1) {
      const atMs = START_MS + (18 + step * 2) * MIN_MS;
      const control = holds[step % holds.length];
      if (!control) throw new Error('Missing hold step');
      scenario.setPlanDecision(control);
      scenario.tick(atMs, observed(atMs, 0));
      expect(scenario.activePlan().diagnosticReasonCode).toBe('objective_not_accepting_energy');
      expect(effectivePlanStatusOf(scenario.activePlan())).toBe('at_risk');
      // A hold keeps the stop for the status but holds the room again; the next
      // permitted window re-tests the device before freeing it.
      expect(['stopped', 'rechecking']).toContain(scenario.evidence().nonDelivery.kind);
      expect(scenario.reservationSuppressed()).toBe(false);
    }
    const flips = () => scenario.revisionEvents().slice(eventsBefore).flatMap((event) => (
      event.eventType === 'revision_written' && event.effectivePlanStatus !== null
        && event.effectivePlanStatus !== event.previousPlanStatus ? [event.effectivePlanStatus] : []
    ));
    expect(flips()).toEqual(['at_risk']);

    // A full permitted window re-confirms the stop and frees the room again,
    // with no second status event.
    scenario.setPlanDecision({ kind: 'permitted' });
    for (let minutes = 43; minutes <= 60; minutes += 1) {
      const atMs = START_MS + minutes * MIN_MS;
      scenario.tick(atMs, observed(atMs, 0));
    }
    expect(scenario.evidence().nonDelivery.kind).toBe('confirmed');
    expect(flips()).toEqual(['at_risk']);
    expect(scenario.reservationSuppressed()).toBe(true);

    // Drawing again ends the stop on the same tick, and the Flow hears it.
    const resumedAt = START_MS + 62 * MIN_MS;
    scenario.setPlanDecision({ kind: 'permitted' });
    scenario.tick(resumedAt, observed(resumedAt, 2));
    expect(scenario.evidence().nonDelivery.kind).toBe('none');
    expect(scenario.reservationSuppressed()).toBe(false);
    expect(scenario.activePlan().diagnosticReasonCode).toBeUndefined();
    expect(effectivePlanStatusOf(scenario.activePlan())).toBe('on_track');
    expect(flips()).toEqual(['at_risk', 'on_track']);
  });

  it('keeps a stop across a restart and re-tests before freeing the room', () => {
    const scenario = createScenario(claimedEnergySettings());
    const observed = (atMs: number, kw: number) => [charger(60, 80, kw, atMs)];
    scenario.tick(START_MS, observed(START_MS, 2));
    for (let minutes = 2; minutes <= 18; minutes += 1) {
      scenario.tick(START_MS + minutes * MIN_MS, observed(START_MS + minutes * MIN_MS, 0));
    }
    scenario.setPlanDecision({ kind: 'restricted', cause: 'capacity_limited' });
    scenario.tick(START_MS + 20 * MIN_MS, observed(START_MS + 20 * MIN_MS, 0));
    expect(scenario.evidence().nonDelivery.kind).toBe('stopped');
    expect(scenario.checkpoint(HIGH_ID)?.evidence.nonDelivery.kind).toBe('stopped');

    scenario.restart();
    expect(scenario.evidence().nonDelivery.kind).toBe('stopped');
    scenario.setPlanDecision({ kind: 'permitted' });
    const restoredAt = START_MS + 25 * MIN_MS;
    scenario.tick(restoredAt, observed(restoredAt, 0));
    expect(scenario.evidence().nonDelivery.kind).toBe('rechecking');
    expect(scenario.activePlan().diagnosticReasonCode).toBe('objective_not_accepting_energy');
  });

  it.each([
    ['observed up to the deadline', 'device_idle', DEADLINE_MS],
    ['last observed an hour before the deadline', 'missed', DEADLINE_MS - HOUR_MS],
  ] as const)('archives a relay that stopped taking power and was %s as %s', (_label, outcome, lastTickBeforeMs) => {
    const scenario = createScenario(energySettings());
    const sample = (atMs: number, drawKw: number) => scenario.tick(atMs, [relay(HIGH_ID, drawKw, atMs)]);
    for (let minute = 0; START_MS + minute * MIN_MS < lastTickBeforeMs; minute += 1) {
      sample(START_MS + minute * MIN_MS, minute < 10 ? 2 : 0);
    }
    expect(scenario.evidence().energyIdle).toEqual({ kind: 'accepted' });
    sample(DEADLINE_MS, 0);
    expect(scenario.archive().entries.find((entry) => entry.deviceId === HIGH_ID)?.outcome).toBe(outcome);
  });

  it('persists a stop on an unsized relay across restart and misses without inventing capacity pressure', () => {
    const scenario = createScenario(energySettings(3));
    // A relay with no measured peak or configured rating still uses the default 1 kW estimate.
    // Its zero draw is evidence of a stop, but cannot establish a normal idle cycle.
    const observed = (atMs: number): Device[] => [
      { ...relay(HIGH_ID, 0, atMs), expectedPowerKw: 1, expectedPowerSource: 'default' },
      relay(LOW_ID, 0, atMs),
    ];
    for (let minutes = 0; minutes <= 20; minutes += 1) {
      const atMs = START_MS + minutes * MIN_MS;
      scenario.tick(atMs, observed(atMs));
    }
    expect(scenario.evidence().nonDelivery.kind).toBe('confirmed');
    expect(scenario.persisted().meteredDeliveryStates.find((row) => row.deviceId === HIGH_ID)?.deliveryEvidence.explanation)
      .toMatchObject({ kind: 'recorded', primary: { kind: 'blocked', cause: 'device_not_accepting' } });
    scenario.restart();
    // The stop survives for the status; its room is held again until re-tested.
    expect(scenario.evidence().nonDelivery.kind).toBe('stopped');
    const restoredAt = START_MS + 25 * MIN_MS;
    scenario.tick(restoredAt, observed(restoredAt));
    // Restart resumes fresh observation instead of billing or counting its gap.
    expect(scenario.delivered()).toBe(0);
    expect(scenario.evidence().nonDelivery.kind).toBe('rechecking');
    for (let atMs = restoredAt + MIN_MS; atMs < DEADLINE_MS; atMs += MIN_MS) {
      scenario.tick(atMs, observed(atMs));
    }
    scenario.tick(DEADLINE_MS, observed(DEADLINE_MS));
    const archived = scenario.archive().entries.find((entry) => entry.deviceId === HIGH_ID);
    expect(archived?.outcome).toBe('missed');
    expect(archived?.deliveryExplanation).toMatchObject({
      kind: 'recorded', primary: { kind: 'blocked', cause: 'device_not_accepting' },
    });
    expect(JSON.stringify(archived?.deliveryExplanation)).not.toContain('capacity_limited');
    expect(archived && resolveDeferredPlanHistoryMissAttribution(archived)?.cause).toBe('device_not_accepting');
  });

  it('stops the 80% task at the car’s 70% limit without meeting it, and reopens it when the limit is raised', () => {
    const scenario = createScenario(evSettings());
    scenario.tick(START_MS, [charger(60, 70, 2, START_MS)]);
    const stoppedAt = START_MS + 30 * MIN_MS;
    const stopped = task(scenario.tick(stoppedAt, [charger(70, 70, 0, stoppedAt)]), HIGH_ID);
    expect(stopped.targetValue).toBe(80);
    expect(stopped.reachableTargetValue).toBe(70);
    expect(stopped.evaluation.completion).toEqual({ kind: 'device_stopped', stop: { kind: 'reported_limit', limit: 70 } });
    expect(scenario.activePlan().liveCompletion).toEqual({ kind: 'device_idle' });
    expect(stopped.reasonCode).not.toBe('objective_device_limit');
    expect(JSON.stringify(scenario.evidence().explanation)).not.toContain('device_limit');
    const resumedAt = stoppedAt + 20 * MIN_MS;
    const resumed = task(scenario.tick(resumedAt, [charger(71, 80, 2, resumedAt)]), HIGH_ID);
    expect(resumed.trajectory).not.toEqual({ kind: 'resolved', status: 'satisfied' });
    const doneAt = START_MS + 2 * HOUR_MS;
    const done = task(scenario.tick(doneAt, [charger(80, 80, 0, doneAt)]), HIGH_ID);
    expect(done.trajectory).toEqual({ kind: 'resolved', status: 'satisfied' });
    scenario.tick(DEADLINE_MS, [charger(80, 80, 0, DEADLINE_MS)]);
    const archived = scenario.archive().entries.find((entry) => entry.deviceId === HIGH_ID);
    expect(archived).toMatchObject({ outcome: 'met', targetValue: 80, finalProgressValue: 80 });
    expect(archived?.metReason ?? null).toBeNull();
  });

  // A limit the car does not report: the car link sees the car stop below the
  // target. The task reads Device idle without rescue grants, keeps its work so
  // the charger stays offered, and ends device idle naming the car's limit.
  it('keeps a car stopped at a limit it does not report trying, and ends the run device idle', () => {
    const scenario = createScenario(evSettings());
    scenario.tick(START_MS, [charger(60, 100, 2, START_MS)]);
    scenario.setDeviceConstraint({ kind: 'limit_reached' });
    const stoppedAt = START_MS + 30 * MIN_MS;
    const stopped = task(scenario.tick(stoppedAt, [charger(65, 100, 0, stoppedAt)]), HIGH_ID);
    expect(stopped.evaluation.completion).toEqual({ kind: 'device_stopped', stop: { kind: 'limit_reached' } });
    expect(stopped.evaluation.permissions).toEqual(NO_TASK_PERMISSIONS);
    expect(stopped.evaluation.planning.kind).toBe('allocated');
    expect(stopped.reasonCode).toBe('objective_device_limit');
    expect(scenario.activePlan().liveCompletion).toEqual({ kind: 'device_idle' });
    expect(scenario.activePlan().diagnosticReasonCode).toBe('objective_device_limit');
    expect(effectivePlanStatusOf(scenario.activePlan())).toBe('device_idle');
    expect(applyDeferredObjectiveAdmission([stopped.evaluation], []).get(HIGH_ID)?.kind)
      .not.toBe('hold_charge_target');
    for (let atMs = stoppedAt + 5 * MIN_MS; atMs <= DEADLINE_MS; atMs += 5 * MIN_MS) {
      const reported = scenario.tick(atMs, [charger(65, 100, 0, atMs)]);
      // Delivery evidence confirms no other cause over it: the car keeps its own line.
      if (atMs === stoppedAt + 20 * MIN_MS) expect(task(reported, HIGH_ID).reasonCode).toBe('objective_device_limit');
    }
    const archived = scenario.archive().entries.find((entry) => entry.deviceId === HIGH_ID);
    expect(archived).toMatchObject({ outcome: 'device_idle', metAtMs: null, targetValue: 80, finalProgressValue: 65 });
    expect(archived && formatDeviceIdleHistoryReason({ ...archived, objectiveKind: 'ev_soc' })).toBe(
      'The car stopped at its own charge limit, below this smart task’s target.'
        + ' Raise the car’s charge limit to reach the target next time.',
    );
  });

  // The car leaves after the stop: a restart has no reading to learn the stop
  // from again, so the saved stop carries the run to its device idle end.
  it('keeps a car’s stop at its own limit across a restart with no reading after it', () => {
    const scenario = createScenario(evSettings());
    scenario.tick(START_MS, [charger(65, 100, 2, START_MS)]);
    scenario.tick(START_MS + 10 * MIN_MS, [charger(65, 100, 0, START_MS + 10 * MIN_MS)]);
    scenario.setDeviceConstraint({ kind: 'limit_reached' });
    scenario.tick(START_MS + 15 * MIN_MS, [charger(65, 100, 0, START_MS + 15 * MIN_MS)]);
    expect(scenario.persisted().meteredDeliveryStates.find((row) => row.deviceId === HIGH_ID)?.deviceStopped).toBe(true);

    scenario.restart();
    scenario.setDeviceConstraint(null);
    const unplugged = (atMs: number): Device => ({ ...relay(HIGH_ID, 0, atMs), isEvCharger: true });
    for (let atMs = START_MS + 20 * MIN_MS; atMs <= DEADLINE_MS; atMs += 5 * MIN_MS) {
      scenario.tick(atMs, [unplugged(atMs)]);
    }
    const archived = scenario.archive().entries.find((entry) => entry.deviceId === HIGH_ID);
    expect(archived).toMatchObject({ outcome: 'device_idle', metAtMs: null, finalProgressValue: 65 });
  });

  // A car stop below any limit (not accepting charge, its own schedule) leaves
  // the task unmet with its grants; delivery evidence names the stop in a
  // booked hour.
  it.each(['device_not_accepting', 'device_schedule'] as const)(
    'keeps a car stopped on its own (%s) unmet, with its grants, and never device idle',
    (cause) => {
      const REASON_BY_CAUSE = {
        device_not_accepting: 'objective_not_accepting_energy', device_schedule: 'objective_device_schedule',
      } as const;
      const scenario = createScenario(evSettings(ALWAYS_RESCUE));
      scenario.tick(START_MS, [charger(60, 100, 2, START_MS)]);
      scenario.setDeviceConstraint({ kind: 'self_stopped', cause });
      for (let atMs = START_MS + 5 * MIN_MS; atMs < DEADLINE_MS; atMs += 5 * MIN_MS) {
        const reported = task(scenario.tick(atMs, [charger(60, 100, 0, atMs)]), HIGH_ID);
        expect(reported.evaluation.completion).toEqual({ kind: 'unmet' });
        expect(reported.evaluation.permissions).not.toEqual(NO_TASK_PERMISSIONS);
        expect(effectivePlanStatusOf(scenario.activePlan())).not.toBe('device_idle');
        const { planning } = reported.evaluation;
        if (planning.kind === 'allocated' && planning.plan.currentHourClaim === 'claimed' && atMs >= START_MS + HOUR_MS) {
          expect(scenario.activePlan().diagnosticReasonCode).toBe(REASON_BY_CAUSE[cause]);
        }
      }
    },
  );

  // An installation member whose car stopped at the limit it reports has no
  // work left, so it is held, and gives up its share, as one at its target.
  it.each([true, false])('holds an installation member at its car’s reported limit (prices %s)', (price) => {
    const member = (percent: number, limit: number, atMs: number): Device => ({
      ...charger(percent, limit, 0, atMs),
      controlAdapter: {
        activationEnabled: false,
        chargingInstallation: { id: 'installation', role: 'secondary', mainId: LOW_ID, memberIds: [LOW_ID, HIGH_ID] },
      },
    });
    const admit = (percent: number, limit: number) => {
      const scenario = createScenario(evSettings());
      scenario.tick(START_MS, [charger(60, limit, 2, START_MS)]);
      const atMs = START_MS + 30 * MIN_MS;
      const devices = [member(percent, limit, atMs)];
      scenario.tick(atMs, devices);
      const decisions = applyDeferredObjectiveAdmission(
        scenario.build(atMs, price).map((diagnostic) => diagnostic.evaluation), devices,
      );
      const applied = applyDeferredAdmissionToInput(devices, decisions);
      return {
        decision: decisions.get(HIGH_ID),
        decoration: applied.decisionsByDeviceId.get(HIGH_ID),
        hold: applied.admittedDevices[0]?.chargeTargetHold,
        deferredHold: applied.admittedDevices[0]?.deferredHold,
      };
    };
    const atLimit = admit(70, 70);
    // It names the car's limit, never a finished task, with and without prices.
    const hold = { kind: 'car_limit_reached', limitPercent: 70, targetPercent: 80 };
    expect(atLimit.decision).toEqual({ kind: 'hold_charge_target', hold, budgetExempt: false });
    expect(atLimit.hold).toEqual(hold);
    expect(atLimit.decoration).toMatchObject({ control: 'charge_target' });
    expect(admit(80, 100).decision).toEqual(price
      ? { kind: 'hold_charge_target', hold: { kind: 'target_reached', targetPercent: 80 }, budgetExempt: false }
      : { kind: 'idle', budgetExempt: false, holdCause: 'task_done', releaseIntent: 'binary_release' });
  });

  it('archives a run stopped at the car’s lower limit as device idle, keeping the requested target', () => {
    const scenario = createScenario(evSettings());
    scenario.tick(START_MS, [charger(60, 70, 2, START_MS)]);
    for (let atMs = START_MS + 30 * MIN_MS; atMs < DEADLINE_MS; atMs += 5 * MIN_MS) {
      scenario.tick(atMs, [charger(70, 70, 0, atMs)]);
    }
    scenario.tick(DEADLINE_MS, [charger(70, 70, 0, DEADLINE_MS)]);
    const archived = scenario.archive().entries.find((entry) => entry.deviceId === HIGH_ID);
    expect(archived).toMatchObject({
      outcome: 'device_idle', metAtMs: null, targetValue: 80, finalProgressValue: 70,
    });
    expect(archived?.metReason).toBeUndefined();
    expect(JSON.stringify(archived?.deliveryExplanation ?? null)).not.toContain('capacity_limited');
  });

});
