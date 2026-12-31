import { allocatedTaskPlan, type TaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { readDiagnosticPlan } from '../helpers/taskDiagnosticFixture';
import { narrowedTaskBookings, reservationTask } from '../helpers/reservationTask';
import { collectBudgetOverlays } from '../../lib/objectives/deferredObjectives/taskBudgetOverlay';
import { DeferredObjectiveActivePlanRecorder } from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import { TaskPlanningTurns } from '../../lib/objectives/deferredObjectives/taskPlanningTurns';
import { type TaskEvaluationLane } from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import { buildFixtureDiagnostics, SERVING_LANE, type TaskEvaluationFixture } from '../helpers/taskEvaluationFixture';
import { noDeviceExclusion, noReservationSuppression } from '../helpers/deferredObjectiveWiringFixtures';
import { inertPlanHistoryDeps } from '../helpers/deferredObjectiveWiringFixtures';
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import {
  resolvedTrajectoryStatus,
  type DeferredObjectiveDiagnostic,
} from '../../lib/objectives/deferredObjectives/diagnosticTypes';
import { stateOfChargeFixture } from '../utils/stateOfChargeFixture';
import {
  buildDeferredObjectiveDiagnostics as buildDeferredObjectiveDiagnosticsRaw,
  ELIGIBILITY_ABANDON_GRACE_MS,
  TaskAllocationRoster,
  resolveDeferredObjectiveDeadline,
} from '../../lib/objectives/deferredObjectives';
import { objectiveRosterFor } from '../utils/objectiveRoster';
import { reportTaskCompletionDiagnostic } from '../../lib/objectives/deferredObjectives/completionDiagnostic';
import { priceHorizonFromStore } from '../helpers/priceHorizonFromStore';
import type { CombinedPriceEntry, CombinedPricesV2 } from '../../lib/price/priceTypes';
import {
  buildDeferredObjectivePolicyHorizon as buildDeferredObjectivePolicyHorizonRaw,
} from '../../lib/objectives/deferredObjectives/policyHorizon';
import type {
  DeferredObjectivePlannedBucket,
} from '../../lib/objectives/deferredObjectives';
import { buildDeferredObjectiveDebugPayload } from '../../lib/objectives/deferredObjectives/diagnosticDebugPayload';
import {
  emitDeferredObjectiveDiagnostics,
  type DeferredObjectiveAnnounce,
} from '../../lib/objectives/deferredObjectives/diagnosticAnnounce';
import { DeferredObjectivePlanHistoryRecorder } from '../../lib/objectives/deferredObjectives/planHistory';
import type { DailyBudgetDayPayload, DailyBudgetUiPayload } from '../../lib/dailyBudget/dailyBudgetTypes';
import type { PowerTrackerState } from '../../lib/power/tracker';
import { resolveObjectiveDeviceInputs } from '../../lib/objectives/types';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';
import type { ThermalDirection } from '../../packages/contracts/src/types';
import {
  type MeteredDiscriminantProbe,
  type MeteredPlanInputDevice,
  type PlanInputDevice,
  type TemperatureDiscriminantProbe,
  withBinaryDiscriminant,
  withTemperatureDiscriminant,
} from '../../lib/plan/planTypes';
import {
  fixtureControlPosture,
  fixtureCurrentDrawKw,
  type FixtureBoostFields,
  withFixtureResidualKw,
  withMaterializedEvPlugState,
} from '../utils/planTestUtils';
import type { DeferredObjectiveActivePlansV2 } from '../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectivePlanHistoryV7 } from '../../packages/contracts/src/deferredObjectivePlanHistory';
import { buildObjectiveSignature } from '../../lib/objectives/deferredObjectives/activePlanSignature';
import { actionHours, bindDeviceAuthority, planningGoalKey } from '../../lib/objectives/deferredObjectives/deviceCommitment';
import { readDeviceAuthority } from '../../lib/objectives/deferredObjectives/activePlanAuthority';
import { withTaskAllocationContexts } from '../../lib/objectives/deferredObjectives/priorityAllocation';
import { applyDeferredObjectiveAdmission } from '../helpers/taskAdmission';
import { buildHoursFromHorizonPlan } from '../../lib/objectives/deferredObjectives/activePlanSchedule';
import { capacityOnlyPowerLimits, powerLimits } from '../helpers/powerLimitSettings';
// Deliberately non-binding: a rate no plan in these cases can reach, so the
// reserved-headroom forecast never selects a lower rung than the case intends.
// (Omission was NOT equivalent — an absent forecast pins `resolveStepForBucket`
// to the FLOOR rung, so a high rate is what preserves these cases' behaviour.)
const TEST_PLANNING_CEILING_KW = 100;

const HOUR_MS = 60 * 60 * 1000;
const NOW_MS = Date.UTC(2026, 0, 1, 17, 0, 0);

// Materialize the flat EV plug-state sub-fields from the readable
// `evChargingState` (mirroring the production producer `toPlanDevice`) so these
// objective-diagnostics fixtures exercise the materialized path the planner
// actually consumes, not the raw snapshot-fallback arm of the dual-read.
type ObjectivePlanDeviceFixture = MeteredPlanInputDevice
  & Pick<ObjectiveDeviceInput, 'thermalDirection' | 'energyIdleCapable'>;

const buildDevice = (
  overrides: Partial<PlanInputDevice> & MeteredDiscriminantProbe & FixtureBoostFields & {
    evChargingState?: string;
    thermalDirection?: ThermalDirection;
    // Fixture shorthands for the control posture, resolved by the shared
    // resolver exactly as `toPlanDevice` does.
    controllable?: boolean; managed?: boolean; commandAuthority?: boolean;
  } = {},
): ObjectivePlanDeviceFixture => withMaterializedEvPlugState(withFixtureResidualKw({
  id: 'ev-1',
  expectedPowerKw: 1,
  name: 'Driveway EV',
  targets: [],
  binaryControl: { on: false },
  isEvCharger: true,
  isBatteryOrSolar: false,
  deviceType: 'onoff' as const,
  controlCapabilityId: 'evcharger_charging',
  evChargingState: 'plugged_in_paused',
  stateOfCharge: stateOfChargeFixture({ percent: 40, observedAtMs: NOW_MS }),
  steppedLoadProfile: {
    steps: [
      { id: 'off', planningPowerW: 0 },
      { id: 'low', planningPowerW: 1000 },
      { id: 'high', planningPowerW: 2000 },
    ],
  },
  ...overrides,
  thermalDirection: overrides.thermalDirection ?? 'heating',
  energyIdleCapable: false,
  // The power axis: every fixture here has a reading, resolved the way the
  // shared builders resolve it when the spec does not spell one.
  currentDrawKw: fixtureCurrentDrawKw(overrides),
  control: fixtureControlPosture(overrides),
  available: overrides.available ?? true,
})) as ObjectivePlanDeviceFixture;

const buildTemperatureDevice = (
  overrides: Partial<PlanInputDevice> & TemperatureDiscriminantProbe & MeteredDiscriminantProbe & {
    thermalDirection?: ThermalDirection;
    // Fixture shorthands for the control posture, resolved by the shared
    // resolver exactly as `toPlanDevice` does.
    controllable?: boolean; managed?: boolean; commandAuthority?: boolean;
  } = {},
): ObjectivePlanDeviceFixture => withTemperatureDiscriminant(withBinaryDiscriminant(withFixtureResidualKw({
  id: 'heater-1',
  expectedPowerKw: 1,
  name: 'Connected 300',
  targets: [{ id: 'target_temperature', value: 55, unit: 'C', min: 0, max: 95, step: 0.5 }],
  binaryControl: { on: false },
  isEvCharger: false,
  isBatteryOrSolar: false,
  deviceType: 'temperature' as const,
  controlModel: 'stepped_load' as const,
  controlCapabilityId: 'onoff' as const,
  currentTemperature: 55,
  steppedLoadProfile: {
    steps: [
      { id: 'off', planningPowerW: 0 },
      { id: 'heat', planningPowerW: 3000 },
    ],
  },
  ...overrides,
  thermalDirection: overrides.thermalDirection ?? 'heating',
  energyIdleCapable: false,
  currentDrawKw: fixtureCurrentDrawKw(overrides),
  control: fixtureControlPosture(overrides),
  available: overrides.available ?? true,
}))) as ObjectivePlanDeviceFixture;

const resolveDeadlineAtMsFor = (deadlineLocalTime: string, nowMs: number = NOW_MS): number => {
  const resolution = resolveDeferredObjectiveDeadline(nowMs, 'UTC', deadlineLocalTime);
  if (resolution.deadlineAtMs === null) throw new Error('Failed to resolve test deadline');
  return resolution.deadlineAtMs;
};

const buildSettings = (overrides: Record<string, unknown> = {}) => {
  const { deadlineLocalTime, ...rest } = overrides as { deadlineLocalTime?: string };
  const deadlineAtMs = resolveDeadlineAtMsFor(deadlineLocalTime ?? '21:00');
  return {
    objectivesByDeviceId: {
      'ev-1': {
        enabled: true,
        kind: 'ev_soc',
        enforcement: 'soft',
        targetPercent: 60,
        deadlineAtMs,
        ...rest,
      },
    },
  };
};

const buildTemperatureSettings = (overrides: Record<string, unknown> = {}) => {
  const { deadlineLocalTime, ...rest } = overrides as { deadlineLocalTime?: string };
  const deadlineAtMs = resolveDeadlineAtMsFor(deadlineLocalTime ?? '21:00');
  return {
    objectivesByDeviceId: {
      'heater-1': {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 65,
        deadlineAtMs,
        ...rest,
      },
    },
  };
};

const buildPowerTracker = (overrides: Partial<PowerTrackerState> = {}): PowerTrackerState => ({
  objectiveProfiles: {
    'ev-1': {
      updatedAtMs: NOW_MS,
      lastSample: { observedAtMs: NOW_MS, value: 40 },
      kwhPerUnit: {
        sampleCount: 4,
        mean: 0.2,
        m2: 0,
        min: 0.2,
        max: 0.2,
        confidence: 'medium',
        lastUpdatedMs: NOW_MS,
      },
      acceptedSamples: 4,
      rejectedSamples: 0,
    },
  },
  ...overrides,
});

const buildHistoryRecorder = (): {
  recorder: DeferredObjectivePlanHistoryRecorder;
  saved: () => DeferredObjectivePlanHistoryV7 | null;
} => {
  let saved: DeferredObjectivePlanHistoryV7 | null = null;
  return {
    recorder: new DeferredObjectivePlanHistoryRecorder({
      ...inertPlanHistoryDeps(),
      load: () => ({ snapshot: { version: 7, entries: [] }, persistenceSafe: true, meteredDeliveryStates: [] }),
      save: (next) => { saved = next; return true; },
    }),
    saved: () => saved,
  };
};

const buildTemperaturePowerTracker = (overrides: Partial<PowerTrackerState> = {}): PowerTrackerState => ({
  objectiveProfiles: {
    'heater-1': {
      updatedAtMs: NOW_MS,
      lastSample: { observedAtMs: NOW_MS, value: 55 },
      kwhPerUnit: {
        sampleCount: 6,
        mean: 0.8,
        m2: 0,
        min: 0.7,
        max: 0.9,
        confidence: 'high',
        lastUpdatedMs: NOW_MS,
      },
      acceptedSamples: 6,
      rejectedSamples: 0,
    },
  },
  ...overrides,
});

const buildSnapshot = (params: {
  nowMs?: number;
  includeTomorrow?: boolean;
  includePriceFactor?: boolean;
  prices?: number[];
  plannedUncontrolledKWh?: number[];
  plannedGrossUncontrolledKWh?: number[];
  plannedControlledKWh?: number[];
  allowedCumKWh?: number[];
} = {}): DailyBudgetUiPayload => {
  const nowMs = params.nowMs ?? NOW_MS;
  const today = buildDay({
    dateKey: '2026-01-01',
    startMs: Date.UTC(2026, 0, 1, 0),
    currentBucketIndex: new Date(nowMs).getUTCHours(),
    includePriceFactor: params.includePriceFactor,
    prices: params.prices,
    plannedUncontrolledKWh: params.plannedUncontrolledKWh,
    plannedGrossUncontrolledKWh: params.plannedGrossUncontrolledKWh,
    plannedControlledKWh: params.plannedControlledKWh,
    allowedCumKWh: params.allowedCumKWh,
  });
  const days: DailyBudgetUiPayload['days'] = { [today.dateKey]: today };
  if (params.includeTomorrow) {
    const tomorrow = buildDay({
      dateKey: '2026-01-02',
      startMs: Date.UTC(2026, 0, 2, 0),
      currentBucketIndex: 0,
      includePriceFactor: params.includePriceFactor,
      prices: params.prices,
      plannedUncontrolledKWh: params.plannedUncontrolledKWh,
      plannedGrossUncontrolledKWh: params.plannedGrossUncontrolledKWh,
      plannedControlledKWh: params.plannedControlledKWh,
      allowedCumKWh: params.allowedCumKWh,
    });
    days[tomorrow.dateKey] = tomorrow;
  }
  return {
    days,
    todayKey: today.dateKey,
    tomorrowKey: params.includeTomorrow ? '2026-01-02' : null,
  };
};

const buildDay = (params: {
  dateKey: string;
  startMs: number;
  currentBucketIndex: number;
  includePriceFactor?: boolean;
  prices?: number[];
  plannedUncontrolledKWh?: number[];
  plannedGrossUncontrolledKWh?: number[];
  plannedControlledKWh?: number[];
  allowedCumKWh?: number[];
}): DailyBudgetDayPayload => {
  const startUtc = Array.from({ length: 24 }, (_, index) => new Date(params.startMs + index * HOUR_MS).toISOString());
  const prices = params.prices ?? Array.from({ length: 24 }, (_, index) => index);
  return {
    dateKey: params.dateKey,
    timeZone: 'UTC',
    nowUtc: new Date(NOW_MS).toISOString(),
    dayStartUtc: new Date(params.startMs).toISOString(),
    currentBucketIndex: params.currentBucketIndex,
    budget: {
      enabled: true,
      dailyBudgetKWh: 20,
      priceShapingEnabled: true,
    },
    state: {
      usedNowKWh: 0,
      allowedNowKWh: 0,
      remainingKWh: 20,
      deviationKWh: 0,
      exceeded: false,
      frozen: false,
      confidence: 1,
      priceShapingActive: true,
    },
    // `plannedControlledKWh` and `plannedUncontrolledKWh` stay CONDITIONAL. The
    // policy horizon reads the hour's own controlled share for the daily-budget
    // cap and the uncontrolled forecast for physical headroom, keying both off
    // field presence — so the legacy-snapshot fixtures (which omit them) must NOT
    // carry a fabricated zero array; that would introduce caps the legacy path
    // never had. The current contract marks the fields required, so cast the
    // literal at this fixture boundary.
    buckets: {
      startUtc,
      startLocalLabels: startUtc.map((_, index) => `${String(index).padStart(2, '0')}:00`),
      plannedWeight: Array.from({ length: 24 }, () => 1 / 24),
      plannedKWh: Array.from({ length: 24 }, () => 1),
      actualKWh: Array.from({ length: 24 }, () => 0),
      actualControlledKWh: Array.from({ length: 24 }, () => 0),
      actualUncontrolledKWh: Array.from({ length: 24 }, () => 0),
      allowedCumKWh: params.allowedCumKWh ?? Array.from({ length: 24 }, (_, index) => index + 1),
      price: prices,
      ...(params.plannedControlledKWh ? { plannedControlledKWh: params.plannedControlledKWh } : {}),
      ...(params.plannedUncontrolledKWh ? { plannedUncontrolledKWh: params.plannedUncontrolledKWh } : {}),
      ...(params.plannedGrossUncontrolledKWh
        ? { plannedGrossUncontrolledKWh: params.plannedGrossUncontrolledKWh }
        : {}),
      ...(params.includePriceFactor === false
        ? {}
        : { priceFactor: prices.map((price) => (price <= 10 ? 1.2 : 0.8)) }),
    } as DailyBudgetDayPayload['buckets'],
  };
};

// Derive a price-layer `CombinedPricesV2` from a daily-budget snapshot so the
// allocation horizon (which now reads the price layer directly) sees EXACTLY the
// same per-hour prices the snapshot carries. For these UTC (whole-hour-offset)
// fixtures each snapshot day-bucket `startUtc` is already hour-aligned, so the
// derived combined-prices hours map one-to-one onto the snapshot's price buckets.
const combinedFromSnapshot = (snapshot: DailyBudgetUiPayload | null): CombinedPricesV2 | null => {
  if (!snapshot) return null;
  const days: CombinedPricesV2['days'] = {};
  for (const [dateKey, day] of Object.entries(snapshot.days)) {
    const hours: CombinedPriceEntry[] = day.buckets.startUtc.map((startsAt, index) => ({
      startsAt,
      // `buildDay` always populates a numeric `price` array (optional on the type).
      total: day.buckets.price![index]!,
      isCheap: false,
      isExpensive: false,
    }));
    days[dateKey] = { hours };
  }
  return {
    version: 2,
    days,
    avgPrice: 0,
    lowThreshold: 0,
    highThreshold: 0,
    priceScheme: 'norway',
    priceUnit: 'øre/kWh',
  };
};

// Compare the two allocations after the higher task has had its own turn.
// Both turns use the same observation so time does not change the available room.
const planTaskPair = (fixture: TaskEvaluationFixture) => {
  const recorder = new DeferredObjectiveActivePlanRecorder({ load: () => fixture.activePlans, save: () => undefined });
  const lane = { kind: 'scheduled' as const, turns: new TaskPlanningTurns() };
  recorder.observe(buildFixtureDiagnostics(fixture, lane), fixture.nowMs);
  return buildFixtureDiagnostics({ ...fixture, activePlans: recorder.getPlanningSnapshot() }, lane);
};

// Each case supplies only what differs from a fresh EV task at NOW_MS. Keep the
// snapshot's legacy field presence intact, and derive prices from that same
// snapshot so the budget and price layers see identical per-hour values.
type DiagnosticOverrides = Partial<Omit<TaskEvaluationFixture, 'buildPriceHorizon'>>;
const diagnosticsFixture = (overrides: DiagnosticOverrides): TaskEvaluationFixture => {
  const params = {
    hasSolarProduction: false,
    powerLimits: capacityOnlyPowerLimits(TEST_PLANNING_CEILING_KW),
    nowMs: NOW_MS,
    timeZone: 'UTC',
    devices: [buildDevice()],
    settings: objectiveRosterFor(buildSettings()),
    powerTracker: buildPowerTracker(),
    dailyBudgetSnapshot: buildSnapshot(),
    priceOptimizationEnabled: true,
    ...overrides,
  };
  const combined = combinedFromSnapshot(params.dailyBudgetSnapshot);
  return {
    ...params,
    activePlans: params.activePlans ?? createEmptyActivePlans(),
    resolveDeviceExclusion: params.resolveDeviceExclusion ?? (() => null),
    getStallClassification: params.getStallClassification ?? (() => undefined),
    hasObservedTask: params.hasObservedTask ?? (() => false),
    isReservationSuppressed: params.isReservationSuppressed ?? noReservationSuppression,
    getDeliveredEnergyKWh: params.getDeliveredEnergyKWh ?? (() => 0),
    getPrioritiesForDevices: params.getPrioritiesForDevices ?? createFixturePriorityQuery(params.devices),
    buildPriceHorizon: (nowMs, deadlineAtMs) => priceHorizonFromStore(combined, nowMs, deadlineAtMs),
  };
};

const buildDeferredObjectiveDiagnostics = (overrides: DiagnosticOverrides = {}, lane?: TaskEvaluationLane) => (
  buildFixtureDiagnostics(diagnosticsFixture(overrides), lane)
);

// Synthetic settled bookings for tests that exercise the serving lane without first
// running an allocation. Supply the actual rung explicitly and validate the saved row.
const settledFixture = (
  plans: DeferredObjectiveActivePlansV2,
  settings: TaskEvaluationFixture['settings'],
  powerLimits = capacityOnlyPowerLimits(TEST_PLANNING_CEILING_KW),
) => {
  const [plan] = Object.values(plans.plansByDeviceId);
  if (!plan?.latest) throw new Error('Expected a settled revision');
  const { deviceId } = plan;
  const objective = settings.objectivesByDeviceId[deviceId]!;
  const [task] = withTaskAllocationContexts([{
    deviceId, objective, goals: [objective], priority: 1, reservationEligible: true,
    device: objective.kind === 'temperature' ? buildTemperatureDevice() : buildDevice({ id: deviceId }),
    higherRankedDeviceIds: [], lowerRankedDeviceIds: [],
  }], plans, 0, undefined, powerLimits);
  const context = task!.allocationContext;
  const actions = plan.latest.hours.map(({ startsAtMs, endsAtMs, plannedKWh, plannedAdmissionPowerKw }) => {
    const power = plannedAdmissionPowerKw ?? (objective.kind === 'temperature' ? 3 : 1);
    const evStepId = power === 2 ? 'high' : 'low';
    return {
      startMs: startsAtMs, endMs: endsAtMs, plannedKWh, sourceBucketId: new Date(startsAtMs).toISOString(),
      stepId: objective.kind === 'temperature' ? 'heat' : evStepId,
      plannedAdmissionPowerKw: power, sponsor: 0,
    };
  });
  const allocation = { context, goals: [planningGoalKey(objective)], actions };
  const latest = {
    ...plan.latest, allocationContext: context,
    hours: actionHours(allocation),
  };
  const authority = readDeviceAuthority(bindDeviceAuthority(deviceId, latest, allocation), { ...plan, latest });
  if (!authority) throw new Error('Invalid settled booking fixture');
  return { version: 2 as const, plansByDeviceId: { [deviceId]: { ...plan, latest, authority } } };
};

const buildPairDiagnostics = (overrides: DiagnosticOverrides) => planTaskPair(diagnosticsFixture(overrides));

// The lifecycle lane: the batch build, then the stall status rewrite it alone
// applies over the result.
const buildReportedDiagnostics = (
  params: Partial<Omit<TaskEvaluationFixture, 'buildPriceHorizon'>>,
): ReturnType<typeof buildDeferredObjectiveDiagnosticsRaw> => buildDeferredObjectiveDiagnostics(params)
  .map(reportTaskCompletionDiagnostic);

// Wrapper: inject the `priceHorizon` derived from the same snapshot the test
// supplies, sourced through the production builder so the horizon entries match
// what the live cycle would derive from the price layer.
const buildDeferredObjectivePolicyHorizon = (
  overrides: Partial<Omit<Parameters<typeof buildDeferredObjectivePolicyHorizonRaw>[0], 'priceHorizon' | 'budgetOverlays'>
    & { dailyBudgetSnapshot: DailyBudgetUiPayload | null }> = {},
): ReturnType<typeof buildDeferredObjectivePolicyHorizonRaw> => {
  const params = {
    hasSolarProduction: false,
    powerLimits: capacityOnlyPowerLimits(TEST_PLANNING_CEILING_KW),
    nowMs: NOW_MS,
    deadlineAtMs: NOW_MS + 4 * HOUR_MS,
    priceOptimizationEnabled: true,
    dailyBudgetSnapshot: buildSnapshot(),
    exemptFromBudget: false,
    higherPriorityUnbookedPower: () => 0,
    higherPriorityReservations: [],
    ...overrides,
  };
  const { dailyBudgetSnapshot, ...policy } = params;
  return buildDeferredObjectivePolicyHorizonRaw({
    ...policy,
    budgetOverlays: collectBudgetOverlays(dailyBudgetSnapshot),
    priceHorizon: priceHorizonFromStore(
      combinedFromSnapshot(dailyBudgetSnapshot),
      params.nowMs,
      params.deadlineAtMs,
    ),
  });
};

const sumReserveAllocation = (plannedBuckets: readonly DeferredObjectivePlannedBucket[]): number => (
  plannedBuckets.reduce((sum, bucket) => sum + (bucket.reserve ? bucket.plannedUsefulEnergyKWh : 0), 0)
);

const plannedBySourceBucket = (
  plannedBuckets: readonly DeferredObjectivePlannedBucket[],
  sourceBucketId: string,
): number => (
  plannedBuckets
    .filter((bucket) => bucket.sourceBucketId === sourceBucketId)
    .reduce((sum, bucket) => sum + bucket.plannedUsefulEnergyKWh, 0)
);

describe('deferred objective roster read', () => {
  const evDeadlineAtMs = resolveDeadlineAtMsFor('07:30');
  const tempDeadlineAtMs = resolveDeadlineAtMsFor('08:00');

  it('keeps valid enabled EV SoC objectives and drops invalid entries', () => {
    expect(objectiveRosterFor({
      objectivesByDeviceId: {
        'ev-1': {
          enabled: true,
          kind: 'ev_soc',
          enforcement: 'hard',
          targetPercent: 80,
          deadlineAtMs: evDeadlineAtMs,
        },
        bad: {
          enabled: true,
          kind: 'ev_soc',
          enforcement: 'hard',
          targetPercent: 120,
          deadlineAtMs: evDeadlineAtMs,
        },
      },
    })).toEqual({
      objectivesByDeviceId: {
        'ev-1': {
          enabled: true,
          kind: 'ev_soc',
          enforcement: 'hard',
          targetPercent: 80,
          deadlineAtMs: evDeadlineAtMs,
        },
      },
    });
  });

  it('keeps valid temperature objectives', () => {
    expect(objectiveRosterFor({
      objectivesByDeviceId: {
        'heater-1': {
          enabled: true,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: 65,
          deadlineAtMs: tempDeadlineAtMs,
        },
      },
    })).toEqual({
      objectivesByDeviceId: {
        'heater-1': {
          enabled: true,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: 65,
          deadlineAtMs: tempDeadlineAtMs,
        },
      },
    });
  });

  it('drops hard temperature objectives until hard thermal semantics exist', () => {
    expect(objectiveRosterFor(buildTemperatureSettings({ enforcement: 'hard' }))).toEqual({
      objectivesByDeviceId: {},
    });
  });

});

describe('resolveDeferredObjectiveDeadline', () => {
  it('chooses the next repeated local time during DST fall-back', () => {
    const deadline = resolveDeferredObjectiveDeadline(Date.UTC(2026, 10, 1, 6, 15, 0), 'America/New_York', '01:30');

    expect(deadline).toEqual({
      deadlineAtMs: Date.UTC(2026, 10, 1, 6, 30, 0),
      localDateKey: '2026-11-01',
      rollsToNextDay: false,
    });
  });

  it('selects the earliest valid UTC candidate for an ambiguous fall-back hour', () => {
    // Europe/Oslo fall-back: last Sunday of October 2026 = 2026-10-25. At local
    // 03:00 CEST the wall clock jumps back to 02:00 CET, so local 02:30 occurs
    // twice on that day:
    //   - First  02:30 CEST (UTC+2) = 2026-10-25 00:30 UTC
    //   - Second 02:30 CET  (UTC+1) = 2026-10-25 01:30 UTC
    // We pick nowMs = 2026-10-24 23:00 UTC, which is Oslo-local 2026-10-25
    // 01:00 CEST (still on the fall-back day, before either candidate). With
    // both 02:30 candidates strictly in the future, the contract this test
    // pins is: resolveDeferredObjectiveDeadline returns the EARLIEST valid
    // UTC candidate (00:30Z), not the later one (01:30Z). If this assertion
    // ever flips to the later candidate, the production fall-back policy has
    // changed and the change should be intentional — not an accidental
    // sort/filter regression in resolveAllLocalDateTimeMs.
    const deadline = resolveDeferredObjectiveDeadline(Date.UTC(2026, 9, 24, 23, 0, 0), 'Europe/Oslo', '02:30');

    expect(deadline).toEqual({
      deadlineAtMs: Date.UTC(2026, 9, 25, 0, 30, 0),
      localDateKey: '2026-10-25',
      rollsToNextDay: false,
    });
  });
});

describe('buildDeferredObjectivePolicyHorizon', () => {
  it('carries the raw per-bucket price through to the horizon buckets', () => {
    const result = buildDeferredObjectivePolicyHorizon({
      dailyBudgetSnapshot: buildSnapshot({
        prices: Array.from({ length: 24 }, (_, index) => (index === 18 ? 100 : 10)),
      }),
    });

    expect(result.reasonCode).toBeNull();
    // The raw price is the sole price signal the allocator orders on; the
    // expensive hour carries its dear price unchanged, the rest the cheap one.
    const prices = result.buckets.map((bucket) => bucket.price);
    expect(prices).toContain(100);
    expect(prices).toContain(10);
  });

  it("sets per-bucket maxUsefulEnergyKWh from the hour's own controlled share", () => {
    const result = buildDeferredObjectivePolicyHorizon({
      dailyBudgetSnapshot: buildSnapshot({
        plannedControlledKWh: Array.from({ length: 24 }, () => 2.5),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0.5),
      }),
    });
    expect(result.reasonCode).toBeNull();
    for (const bucket of result.buckets) {
      expect(bucket.maxUsefulEnergyKWh).toBeCloseTo(2.5);
    }
  });

  it('caps a bucket at its own share even when the cumulative allowance has plateaued', () => {
    // The regression this whole change exists for. `allowedCumKWh` plateaus at the
    // 20 kWh day total from index 9 on — the soft budget's ordinary shape once a
    // day has run hot, because an hour's overspend must not claw back later hours.
    // Every bucket in the horizon still holds a real 0.75 kWh share, and each must
    // be offered it. Differencing the plateaued cumulative used to return 0 here
    // and silently unbook the entire tail of the day.
    const result = buildDeferredObjectivePolicyHorizon({
      dailyBudgetSnapshot: buildSnapshot({
        allowedCumKWh: Array.from({ length: 24 }, (_, index) => Math.min((index + 1) * 2, 20)),
        plannedControlledKWh: Array.from({ length: 24 }, () => 0.75),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0.25),
      }),
    });
    expect(result.reasonCode).toBeNull();
    expect(result.buckets.length).toBeGreaterThan(0);
    for (const bucket of result.buckets) {
      expect(bucket.maxUsefulEnergyKWh).toBeCloseTo(0.75);
    }
  });

  it("caps at zero when the hour's controlled share is zero (background swamps the slice)", () => {
    // The producer already floors the share at zero (`buildPlanBreakdown`), so a
    // background-swamped hour arrives as a plain 0 rather than a negative to clamp.
    const result = buildDeferredObjectivePolicyHorizon({
      dailyBudgetSnapshot: buildSnapshot({
        plannedControlledKWh: Array.from({ length: 24 }, () => 0),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 5),
      }),
    });
    expect(result.reasonCode).toBeNull();
    for (const bucket of result.buckets) {
      expect(bucket.maxUsefulEnergyKWh).toBe(0);
    }
  });

  it('treats a NEGATIVE controlled share as unavailable, not as a zero cap', () => {
    // Negative energy is malformed, not a valid "no room this hour" answer.
    // Reading it as a 0 cap would make the hour unbookable on junk data — the
    // same silent unbooking this whole change fixes, arriving from the other
    // direction. Resolve to "no daily-budget cap" and let the hard cap bind.
    const result = buildDeferredObjectivePolicyHorizon({
      dailyBudgetSnapshot: buildSnapshot({
        plannedControlledKWh: Array.from({ length: 24 }, () => -1),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0.5),
      }),
    });
    expect(result.reasonCode).toBeNull();
    expect(result.buckets.length).toBeGreaterThan(0);
    for (const bucket of result.buckets) {
      expect(bucket.maxUsefulEnergyKWh).toBeUndefined();
    }
  });

  it('omits the per-bucket cap when the controlled share is missing (legacy snapshot)', () => {
    const result = buildDeferredObjectivePolicyHorizon();
    expect(result.reasonCode).toBeNull();
    for (const bucket of result.buckets) {
      expect(bucket.maxUsefulEnergyKWh).toBeUndefined();
    }
  });

  it('lifts the per-bucket cap entirely when exempt from budget, even on an exhausted budget', () => {
    // Same budget-exhausted plateau as the exhaustion test (caps collapse to 0), but with
    // exemptFromBudget the daily-budget per-bucket cap is removed so the device can plan
    // against step capacity. The physical hard cap stays enforced downstream.
    const snapshot = {
      plannedControlledKWh: Array.from({ length: 24 }, () => 0),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
    };
    const capped = buildDeferredObjectivePolicyHorizon({
      dailyBudgetSnapshot: buildSnapshot(snapshot),
    });
    const exempt = buildDeferredObjectivePolicyHorizon({
      dailyBudgetSnapshot: buildSnapshot(snapshot),
      exemptFromBudget: true,
    });
    expect(capped.buckets.length).toBeGreaterThan(0);
    expect(capped.buckets.every((bucket) => bucket.maxUsefulEnergyKWh === 0)).toBe(true);
    // Exempt: the per-bucket cap is omitted entirely (allocation falls back to step capacity).
    expect(exempt.buckets.every((bucket) => bucket.maxUsefulEnergyKWh === undefined)).toBe(true);
  });

  it('deducts higher-priority physical and energy reservations from the matching hour', () => {
    const result = buildDeferredObjectivePolicyHorizon({
      dailyBudgetSnapshot: buildSnapshot({
        plannedControlledKWh: Array.from({ length: 24 }, () => 3.5),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0.5),
      }),
      powerLimits: capacityOnlyPowerLimits(10),
      higherPriorityReservations: [{
        deviceId: 'higher-device',
        topologyKey: 'hour-0',
        startsAtMs: NOW_MS,
        admissionPowerKw: 3,
        plannedKWh: 2,
        exemptFromBudget: false,
        energySegments: [{ startMs: NOW_MS, endMs: NOW_MS + HOUR_MS, plannedKWh: 2 }],
      }],
    });
    expect(result.reasonCode).toBeNull();
    expect(result.buckets[0]?.room).toEqual({ kind: 'forecast', kw: expect.closeTo(6.5) });
    // Base hourly budget stays unmodified; the allocator subtracts the exact
    // overlapping 2 kWh segment after any current/deadline proration.
    expect(result.buckets[0]?.maxUsefulEnergyKWh).toBeCloseTo(3.5);
    expect(result.buckets[0]?.higherPriorityEnergyReservations).toHaveLength(1);
    expect(result.buckets[1]?.room).toEqual({ kind: 'forecast', kw: expect.closeTo(9.5) });
    expect(result.buckets[1]?.maxUsefulEnergyKWh).toBeCloseTo(3.5);
  });

  it('adds an unbooked higher device maximum to timed higher-task bookings', () => {
    const result = buildDeferredObjectivePolicyHorizon({
      deadlineAtMs: NOW_MS + 2 * HOUR_MS,
      dailyBudgetSnapshot: buildSnapshot({
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0.5),
      }),
      powerLimits: capacityOnlyPowerLimits(10),
      higherPriorityUnbookedPower: () => 2,
      higherPriorityReservations: [{
        deviceId: 'task-above', topologyKey: 'hour-0', startsAtMs: NOW_MS,
        admissionPowerKw: 3, plannedKWh: 1, exemptFromBudget: true,
        energySegments: [{ startMs: NOW_MS, endMs: NOW_MS + HOUR_MS, plannedKWh: 1 }],
      }],
      exemptFromBudget: true,
    });
    expect(result.reasonCode).toBeNull();
    expect(result.buckets[0]?.higherPriorityAdmissionPowerKw).toBe(5);
    expect(result.buckets[0]?.room).toEqual({ kind: 'forecast', kw: expect.closeTo(4.5) });
    expect(result.buckets[1]?.higherPriorityAdmissionPowerKw).toBe(2);
    expect(result.buckets[1]?.room).toEqual({ kind: 'forecast', kw: expect.closeTo(7.5) });
  });

  it('keeps different higher-priority physical steps exact within one source hour', () => {
    const splitMs = NOW_MS + HOUR_MS / 2;
    const result = buildDeferredObjectivePolicyHorizon({
      deadlineAtMs: NOW_MS + 2 * HOUR_MS,
      dailyBudgetSnapshot: buildSnapshot({
        allowedCumKWh: Array.from({ length: 24 }, (_, index) => (index + 1) * 10),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
      }),
      powerLimits: capacityOnlyPowerLimits(10),
      higherPriorityReservations: [
        {
          deviceId: 'higher-device',
          topologyKey: 'first-half',
          startsAtMs: NOW_MS,
          admissionPowerKw: 3,
          plannedKWh: 1.5,
          exemptFromBudget: false,
          energySegments: [{ startMs: NOW_MS, endMs: splitMs, plannedKWh: 1.5 }],
        },
        {
          deviceId: 'higher-device',
          topologyKey: 'second-half',
          startsAtMs: NOW_MS,
          admissionPowerKw: 1,
          plannedKWh: 0.5,
          exemptFromBudget: false,
          energySegments: [{ startMs: splitMs, endMs: NOW_MS + HOUR_MS, plannedKWh: 0.5 }],
        },
      ],
    });

    expect(result.reasonCode).toBeNull();
    expect(result.horizonBucketCount).toBe(2);
    expect(result.buckets.slice(0, 2).map((bucket) => ({
      startMs: bucket.startMs,
      endMs: bucket.endMs,
      sourceBucketId: bucket.sourceBucketId,
      room: bucket.room,
    }))).toEqual([
      {
        startMs: NOW_MS,
        endMs: splitMs,
        sourceBucketId: new Date(NOW_MS).toISOString(),
        room: { kind: 'forecast', kw: 7 },
      },
      {
        startMs: splitMs,
        endMs: NOW_MS + HOUR_MS,
        sourceBucketId: new Date(NOW_MS).toISOString(),
        room: { kind: 'forecast', kw: 9 },
      },
    ]);
  });

  it('matches higher reservations to fractional-offset source buckets by overlap', () => {
    const sourceStartMs = NOW_MS - 30 * 60 * 1000;
    const nowMs = NOW_MS + 5 * 60 * 1000;
    const result = buildDeferredObjectivePolicyHorizonRaw({
      hasSolarProduction: false,
      nowMs,
      deadlineAtMs: sourceStartMs + 2 * HOUR_MS,
      priceOptimizationEnabled: true,
      exemptFromBudget: false,
      priceHorizon: [
        { startMs: sourceStartMs, endMs: (sourceStartMs) + 3_600_000, moneyPrice: 5, price: 5 },
        { startMs: sourceStartMs + HOUR_MS, endMs: (sourceStartMs + HOUR_MS) + 3_600_000, moneyPrice: 5, price: 5 },
      ],
      budgetOverlays: [],
      powerLimits: capacityOnlyPowerLimits(10),
      higherPriorityUnbookedPower: () => 0,
      higherPriorityReservations: [{
        deviceId: 'higher-device',
        topologyKey: 'fractional-hour-0',
        startsAtMs: NOW_MS,
        admissionPowerKw: 3,
        plannedKWh: 1,
        exemptFromBudget: false,
        energySegments: [{
          startMs: nowMs,
          endMs: sourceStartMs + HOUR_MS,
          plannedKWh: 1,
        }],
      }],
    });

    // No snapshot means no house-load forecast: the ceiling still bounds each
    // bucket's room, but no forecast room certifies a step promotion.
    expect(result.reasonCode).toBeNull();
    expect(result.buckets[0]).toMatchObject({
      startMs: sourceStartMs,
      endMs: nowMs,
      room: { kind: 'capacity', kw: 10 },
    });
    expect(result.buckets[0]?.higherPriorityEnergyReservations).toBeUndefined();
    expect(result.buckets[1]).toMatchObject({
      startMs: nowMs,
      endMs: sourceStartMs + HOUR_MS,
      room: { kind: 'capacity', kw: 7 },
    });
    expect(result.buckets[1]?.higherPriorityEnergyReservations).toHaveLength(1);
    expect(result.buckets[2]?.room).toEqual({ kind: 'capacity', kw: 10 });
    expect(result.buckets[2]?.higherPriorityEnergyReservations).toBeUndefined();
  });

  it("uses gross background for forecast room and the hour's share for the daily-budget cap", () => {
    const result = buildDeferredObjectivePolicyHorizon({
      dailyBudgetSnapshot: buildSnapshot({
        plannedControlledKWh: Array.from({ length: 24 }, () => 1.5),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0.5),
        plannedGrossUncontrolledKWh: Array.from({ length: 24 }, () => 2.5),
      }),
      powerLimits: capacityOnlyPowerLimits(5),
    });

    expect(result.reasonCode).toBeNull();
    for (const bucket of result.buckets) {
      expect(bucket.maxUsefulEnergyKWh).toBeCloseTo(1.5);
      expect(bucket.room).toEqual({ kind: 'forecast', kw: expect.closeTo(2.5) });
    }
  });

  it('does not let negative net-background fallback raise forecast room above the hard cap', () => {
    const result = buildDeferredObjectivePolicyHorizon({
      dailyBudgetSnapshot: buildSnapshot({
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => -1),
      }),
      powerLimits: capacityOnlyPowerLimits(5),
    });

    expect(result.reasonCode).toBeNull();
    for (const bucket of result.buckets) {
      expect(bucket.room).toEqual({ kind: 'forecast', kw: expect.closeTo(5) });
    }
  });

  it('reserves no headroom under a ceiling when no power limit is enabled', () => {
    // No ceiling is genuine absence, not a large rate: every bucket omits the
    // forecast, which the allocator reads as "no headroom cap" and the rate test
    // against a higher-priority claim never applies.
    const result = buildDeferredObjectivePolicyHorizon({
      dailyBudgetSnapshot: buildSnapshot({
        plannedGrossUncontrolledKWh: Array.from({ length: 24 }, () => 2.5),
      }),
      powerLimits: powerLimits({ enabled: false, limitKw: 10, marginKw: 0 }, null),
      higherPriorityReservations: [{
        deviceId: 'higher-device',
        topologyKey: 'hour-0',
        startsAtMs: NOW_MS,
        admissionPowerKw: 3,
        plannedKWh: 2,
        exemptFromBudget: false,
        energySegments: [{ startMs: NOW_MS, endMs: NOW_MS + HOUR_MS, plannedKWh: 2 }],
      }],
    });

    expect(result.reasonCode).toBeNull();
    expect(result.buckets.length).toBeGreaterThan(0);
    for (const bucket of result.buckets) {
      expect(bucket.room.kind).toBe('unbounded');
    }
  });

});

describe('TaskAllocationRoster', () => {
  it('keeps a missing device reservation-eligible during the SDK grace window', () => {
    const tracker = new TaskAllocationRoster(() => new Date(NOW_MS));
    const high = buildDevice({ id: 'high', priority: 1 });
    const low = buildDevice({ id: 'low', priority: 2 });
    tracker.observe([high, low], NOW_MS, () => false);

    tracker.observe([low], NOW_MS + 30_000, () => false);
    expect(tracker.read(NOW_MS + 30_000).shouldReserveMissingDevice('high', false)).toBe(true);

    tracker.observe([low], NOW_MS + ELIGIBILITY_ABANDON_GRACE_MS, () => false);
    expect(tracker.read(NOW_MS + ELIGIBILITY_ABANDON_GRACE_MS).shouldReserveMissingDevice('high', false)).toBe(false);
  });

  it('drops a relocated device IMMEDIATELY — membership is authoritative, no abandon grace', () => {
    // Sub-home membership is user-configured state (a pin / zone assignment),
    // not a flaky SDK read, so the grace window above must NOT apply to it: a
    // task whose device moved to a separate-meter sub-home has to stop holding
    // a share of MAIN's headroom on the very next cycle, not up to an hour
    // later. Pins the difference between the two reasons a device can vanish
    // from `params.devices`.
    const tracker = new TaskAllocationRoster(() => new Date(NOW_MS));
    const relocated = buildDevice({ id: 'relocated', priority: 1 });
    const stays = buildDevice({ id: 'stays', priority: 1 });
    tracker.observe([relocated, stays], NOW_MS, () => false);

    // Seconds later the device is pinned into a sub-home. It leaves
    // `params.devices` for the same reason an SDK miss would, but must be
    // treated differently.
    tracker.observe([stays], NOW_MS + 30_000, (deviceId) => deviceId === 'relocated');

    expect(tracker.read(NOW_MS + 30_000).shouldReserveMissingDevice('relocated', false)).toBe(false);
    // A device that merely went missing in the same cycle still gets its grace.
    tracker.observe([], NOW_MS + 60_000, () => false);
    expect(tracker.read(NOW_MS + 60_000).shouldReserveMissingDevice('stays', false)).toBe(true);
  });
});

describe('buildDeferredObjectiveDiagnostics', () => {
  it('reserves the opted-in charging bridge before allocating a lower-priority task', () => {
    const quarterMs = HOUR_MS / 4;
    const deadlineAtMs = NOW_MS + 2 * HOUR_MS;
    const profile = { steps: [{ id: 'off', planningPowerW: 0 }, { id: 'run', planningPowerW: 2000 }] };
    const devices = [
      buildDevice({ id: 'ev-1', priority: 1, steppedLoadProfile: profile, expectedPowerKw: 2 }),
      buildDevice({ id: 'ev-2', priority: 2, steppedLoadProfile: profile, expectedPowerKw: 2 }),
    ];
    const objective = { enabled: true, kind: 'energy' as const, enforcement: 'soft' as const,
      targetEnergyKWh: 1, deadlineAtMs };
    const diagnostics = planTaskPair({
      nowMs: NOW_MS, timeZone: 'UTC', devices,
      settings: objectiveRosterFor({ objectivesByDeviceId: { 'ev-1': objective, 'ev-2': objective } }),
      powerTracker: {}, dailyBudgetSnapshot: null, activePlans: createEmptyActivePlans(),
      priceOptimizationEnabled: true, powerLimits: capacityOnlyPowerLimits(2), hasSolarProduction: false,
      prefersContinuousCharging: (deviceId) => deviceId === 'ev-1',
      getPrioritiesForDevices: createFixturePriorityQuery(devices),
      resolveDeviceExclusion: noDeviceExclusion, getStallClassification: () => undefined,
      hasObservedTask: () => false, isReservationSuppressed: noReservationSuppression,
      getDeliveredEnergyKWh: () => 0,
      buildPriceHorizon: () => Array.from({ length: 8 }, (_, index) => {
        const price = [1, 1.08, 1, 1.08][index] ?? 100;
        return { startMs: NOW_MS + index * quarterMs, endMs: NOW_MS + (index + 1) * quarterMs,
          price, moneyPrice: price };
      }),
    });
    const allocations = diagnostics.map((diagnostic) => readDiagnosticPlan(diagnostic)?.plannedBuckets
      .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
      .map((bucket) => (bucket.startMs - NOW_MS) / quarterMs));
    expect(allocations).toEqual([[0, 1], [2, 3]]);
    expect(readDiagnosticPlan(diagnostics[0])?.plannedBuckets[1]).toMatchObject({
      keepCharging: true, plannedAdmissionPowerKw: 2, plannedUsefulEnergyKWh: 0.5,
    });
  });

  it('allocates smart tasks in priority order and marks residual contention as at risk', () => {
    const deadlineAtMs = NOW_MS + 5 * HOUR_MS;
    const settings = objectiveRosterFor({
      objectivesByDeviceId: {
        'ev-1': { ...buildSettings().objectivesByDeviceId['ev-1'], deadlineAtMs },
        'ev-2': { ...buildSettings().objectivesByDeviceId['ev-1'], deadlineAtMs },
      },
    });
    const profile = buildPowerTracker().objectiveProfiles?.['ev-1'];
    const diagnostics = buildPairDiagnostics({
      devices: [buildDevice({ priority: 1 }), buildDevice({ id: 'ev-2', name: 'Second EV', priority: 2 })],
      settings,
      powerTracker: buildPowerTracker({ objectiveProfiles: { 'ev-1': profile!, 'ev-2': profile! } }),
      dailyBudgetSnapshot: buildSnapshot({
        prices: Array.from({ length: 24 }, () => 5),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
        allowedCumKWh: Array.from({ length: 24 }, (_, index) => (
          index < 17 ? 0 : (index - 16) * 2
        )),
      }),
      powerLimits: capacityOnlyPowerLimits(1.5),
    });
    const high = diagnostics.find((diagnostic) => diagnostic.deviceId === 'ev-1');
    const low = diagnostics.find((diagnostic) => diagnostic.deviceId === 'ev-2');
    const highHours = new Set(
      readDiagnosticPlan(high)?.plannedBuckets
        .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
        .map((bucket) => Math.floor(bucket.startMs / HOUR_MS) * HOUR_MS),
    );
    const lowHours = readDiagnosticPlan(low)?.plannedBuckets
      .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
      .map((bucket) => Math.floor(bucket.startMs / HOUR_MS) * HOUR_MS) ?? [];

    expect(high && resolvedTrajectoryStatus(high)).toBe('on_track');
    expect(low).toMatchObject({
      trajectory: { kind: 'resolved', status: 'at_risk' },
      reasonCode: 'limited_by_higher_priority_task',
      replaceCommitment: true,
    });
    expect(lowHours.every((hour) => !highHours.has(hour))).toBe(true);

    expect(readDiagnosticPlan(low)).toMatchObject({
      floorShortfallCause: 'higher_priority_load', currentHourClaim: 'claimed',
    });
  });

  it('allows lower-priority tasks to share hours when both admission powers fit', () => {
    const deadlineAtMs = NOW_MS + 5 * HOUR_MS;
    const settings = objectiveRosterFor({
      objectivesByDeviceId: {
        'ev-1': { ...buildSettings().objectivesByDeviceId['ev-1'], deadlineAtMs },
        'ev-2': { ...buildSettings().objectivesByDeviceId['ev-1'], deadlineAtMs },
      },
    });
    const profile = buildPowerTracker().objectiveProfiles?.['ev-1'];
    const diagnostics = buildPairDiagnostics({
      devices: [buildDevice({ priority: 1 }), buildDevice({ id: 'ev-2', name: 'Second EV', priority: 2 })],
      settings,
      powerTracker: buildPowerTracker({ objectiveProfiles: { 'ev-1': profile!, 'ev-2': profile! } }),
      dailyBudgetSnapshot: buildSnapshot({
        prices: Array.from({ length: 24 }, () => 5),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
        allowedCumKWh: Array.from({ length: 24 }, (_, index) => (
          index < 17 ? 0 : (index - 16) * 2
        )),
      }),
      powerLimits: capacityOnlyPowerLimits(2.1),
    });
    const low = diagnostics.find((diagnostic) => diagnostic.deviceId === 'ev-2');
    expect(low && resolvedTrajectoryStatus(low)).toBe('on_track');
    expect(readDiagnosticPlan(low)?.plannedUsefulEnergyKWh).toBeCloseTo(4);
  });

  it('coordinates a settled lower task when a pending higher task bootstraps its first claim', () => {
    const deadlineAtMs = NOW_MS + 5 * HOUR_MS;
    const objective = { ...buildSettings().objectivesByDeviceId['ev-1'], deadlineAtMs };
    const settings = objectiveRosterFor({
      objectivesByDeviceId: { 'ev-1': objective, 'ev-2': objective },
    });
    const highPending = buildDevice({ priority: 1, evChargingState: 'plugged_out' });
    const highReady = buildDevice({ priority: 1 });
    const lowDevice = buildDevice({ id: 'ev-2', name: 'Second EV', priority: 2 });
    const profile = buildPowerTracker().objectiveProfiles?.['ev-1'];
    const common = {
      nowMs: NOW_MS,
      timeZone: 'UTC',
      settings,
      powerTracker: buildPowerTracker({ objectiveProfiles: { 'ev-1': profile!, 'ev-2': profile! } }),
      dailyBudgetSnapshot: buildSnapshot({
        prices: Array.from({ length: 24 }, () => 5),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
      }),
      priceOptimizationEnabled: true,
      powerLimits: capacityOnlyPowerLimits(1.5),
    };
    const first = buildPairDiagnostics({ ...common, devices: [highPending, lowDevice] });
    const firstLow = first.find((diagnostic) => diagnostic.deviceId === 'ev-2')!;
    const firstLowHours = buildHoursFromHorizonPlan(firstLow.evaluation)!;
    const lowLatest = {
      revision: 1,
      revisedAtMs: NOW_MS,
      computedFromPricesUpTo: deadlineAtMs,
      reason: 'flow_card' as const,
      hours: firstLowHours,
      energyNeededKWh: readDiagnosticPlan(firstLow)!.energyNeededKWh,
      planStatus: resolvedTrajectoryStatus(firstLow) ?? 'on_track' as const,
      allocationContext: firstLow.allocationContext,
    };
    const activePlans: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        'ev-2': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'ev-2',
          deviceName: 'Second EV',
          objectiveKind: 'ev_soc',
          targetValue: objective.targetPercent,
          deadlineAtMs,
          startedAtMs: NOW_MS,
          pending: false,
          objectiveSignature: buildObjectiveSignature({
            objectiveKind: 'ev_soc',
            targetValue: objective.targetPercent,
            deadlineAtMs,
            enforcement: 'soft',
    progressDirection: 'increasing',
          }),
          commitment: { committedAtMs: NOW_MS, hours: firstLowHours },
          original: lowLatest,
          latest: lowLatest,
        },
      },
    };

    const coordinated = buildPairDiagnostics({
      ...common,
      nowMs: NOW_MS + 30 * 60 * 1000,
      devices: [highReady, lowDevice],
      activePlans,
    });
    const coordinatedHigh = coordinated.find((diagnostic) => diagnostic.deviceId === 'ev-1');
    const coordinatedLow = coordinated.find((diagnostic) => diagnostic.deviceId === 'ev-2');
    // The higher task draws for as long as its booked energy takes at its 1 kW
    // `low` rung, from the start of each booked bucket; the lower task may book
    // only outside those windows, since both rungs together exceed the 1.5 kW rate.
    const highRungKw = 1;
    const highDrawWindows = readDiagnosticPlan(coordinatedHigh)?.plannedBuckets
      .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
      .map((bucket) => ({
        startMs: bucket.startMs,
        endMs: bucket.startMs + (bucket.plannedUsefulEnergyKWh / highRungKw) * HOUR_MS,
      })) ?? [];
    const lowBooked = readDiagnosticPlan(coordinatedLow)?.plannedBuckets
      .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0) ?? [];
    expect(readDiagnosticPlan(first.find((diagnostic) => diagnostic.deviceId === 'ev-1'))).toBeUndefined();
    expect(coordinatedLow?.allocationContext).not.toEqual(firstLow.allocationContext);
    expect(readDiagnosticPlan(coordinatedLow)?.frozenRead).not.toBe(true);
    expect(coordinatedLow?.replaceCommitment).toBe(true);
    expect(lowBooked.length).toBeGreaterThan(0);
    expect(lowBooked.every((bucket) => highDrawWindows.every((window) => (
      bucket.endMs <= window.startMs || bucket.startMs >= window.endMs
    )))).toBe(true);
  });

  it('replans a legacy lower commitment without an allocation signature on its turn', () => {
    const deadlineAtMs = NOW_MS + 5 * HOUR_MS;
    const objective = { ...buildSettings().objectivesByDeviceId['ev-1'], deadlineAtMs };
    const settings = objectiveRosterFor({
      objectivesByDeviceId: { 'ev-1': objective, 'ev-2': objective },
    });
    const hours = [{ startsAtMs: NOW_MS + HOUR_MS, endsAtMs: (NOW_MS + HOUR_MS) + 3_600_000, plannedKWh: 1, plannedAdmissionPowerKw: 1 }];
    const latest = {
      revision: 1,
      revisedAtMs: NOW_MS,
      computedFromPricesUpTo: deadlineAtMs,
      reason: 'flow_card' as const,
      hours,
      energyNeededKWh: 1,
      planStatus: 'on_track' as const,
    };
    const buildPlan = (deviceId: string, deviceName: string) => ({
      liveCompletion: { kind: 'unavailable' as const },
      deviceId,
      deviceName,
      objectiveKind: 'ev_soc' as const,
      targetValue: objective.targetPercent,
      deadlineAtMs,
      startedAtMs: NOW_MS,
      pending: false,
      objectiveSignature: buildObjectiveSignature({
        objectiveKind: 'ev_soc',
        targetValue: objective.targetPercent,
        deadlineAtMs,
        enforcement: 'soft',
    progressDirection: 'increasing',
      }),
      commitment: { committedAtMs: NOW_MS, hours },
      original: latest,
      latest,
    });
    const profile = buildPowerTracker().objectiveProfiles?.['ev-1'];
    const diagnostics = buildPairDiagnostics({
      nowMs: NOW_MS + 30 * 60 * 1000,
      devices: [buildDevice({ priority: 1 }), buildDevice({ id: 'ev-2', name: 'Second EV', priority: 2 })],
      settings,
      powerTracker: buildPowerTracker({ objectiveProfiles: { 'ev-1': profile!, 'ev-2': profile! } }),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
      powerLimits: capacityOnlyPowerLimits(1.5),
      activePlans: {
        version: 2,
        plansByDeviceId: {
          'ev-1': buildPlan('ev-1', 'Driveway EV'),
          'ev-2': buildPlan('ev-2', 'Second EV'),
        },
      },
    });
    const low = diagnostics.find((diagnostic) => diagnostic.deviceId === 'ev-2');
    expect(readDiagnosticPlan(low)?.frozenRead).not.toBe(true);
    expect(low?.replaceCommitment).toBe(true);
  });

  it('re-ranks a transiently missing higher task before a compacted lower task, then releases it', () => {
    const deadlineAtMs = NOW_MS + 5 * HOUR_MS;
    const objective = {
      ...buildSettings({ targetPercent: 50 }).objectivesByDeviceId['ev-1'],
      deadlineAtMs,
    };
    const settings = objectiveRosterFor({
      objectivesByDeviceId: { 'z-high': objective, 'a-low': objective },
    });
    const committedHours = [
      { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1, plannedAdmissionPowerKw: 1 },
      { startsAtMs: NOW_MS + 2 * HOUR_MS, endsAtMs: (NOW_MS + 2 * HOUR_MS) + 3_600_000, plannedKWh: 1, plannedAdmissionPowerKw: 1 },
    ];
    const latest = {
      revision: 1,
      revisedAtMs: NOW_MS - HOUR_MS,
      computedFromPricesUpTo: deadlineAtMs,
      reason: 'flow_card' as const,
      hours: committedHours,
      energyNeededKWh: 2,
      planStatus: 'on_track' as const,
    };
    const activePlans: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        'z-high': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'z-high',
          deviceName: 'Higher EV',
          objectiveKind: 'ev_soc',
          targetValue: 50,
          deadlineAtMs,
          startedAtMs: NOW_MS - HOUR_MS,
          pending: false,
          objectiveSignature: buildObjectiveSignature({
            objectiveKind: 'ev_soc',
            targetValue: 50,
            deadlineAtMs,
            enforcement: 'soft',
    progressDirection: 'increasing',
          }),
          commitment: { committedAtMs: NOW_MS - HOUR_MS, hours: committedHours },
          original: latest,
          latest,
        },
      },
    };
    const high = buildDevice({ id: 'z-high', name: 'Higher EV', priority: 1 });
    // The visible-home producer has compacted the survivor to 1. The allocation
    // roster must still put the grace-retained higher task first, despite the
    // lower device id sorting lexically before it.
    const low = buildDevice({ id: 'a-low', name: 'Lower EV', priority: 1 });
    const tracker = new TaskAllocationRoster(() => new Date(NOW_MS));
    tracker.observe([high, { ...low, priority: 2 }], NOW_MS - 30_000, () => false);
    const profile = buildPowerTracker().objectiveProfiles?.['ev-1'];
    const diagnostics = buildDeferredObjectiveDiagnostics({
      devices: [low],
      settings,
      powerTracker: buildPowerTracker({ objectiveProfiles: { 'z-high': profile!, 'a-low': profile! } }),
      dailyBudgetSnapshot: buildSnapshot({
        prices: Array.from({ length: 24 }, () => 5),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
      }),
      activePlans: settledFixture(activePlans, settings, capacityOnlyPowerLimits(1.5)),
      powerLimits: capacityOnlyPowerLimits(1.5),
      allocationRosterOwner: tracker,
      getPrioritiesForDevices: createFixturePriorityQuery([
        { id: 'z-high', priority: 1 }, { id: 'a-low', priority: 2 },
      ]),
    });
    const lowDiagnostic = diagnostics.find((diagnostic) => diagnostic.deviceId === 'a-low');
    const lowHours = readDiagnosticPlan(lowDiagnostic)?.plannedBuckets
      .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
      .map((bucket) => Math.floor(bucket.startMs / HOUR_MS) * HOUR_MS) ?? [];

    expect(diagnostics[0]).toMatchObject({
      deviceId: 'z-high',
      reasonCode: 'objective_missing_device',
    });
    expect(lowHours).not.toContain(NOW_MS);
    expect(lowHours).not.toContain(NOW_MS + 2 * HOUR_MS);

    const afterGrace = buildDeferredObjectiveDiagnostics({
      nowMs: NOW_MS + ELIGIBILITY_ABANDON_GRACE_MS + 1,
      devices: [low],
      settings,
      powerTracker: buildPowerTracker({ objectiveProfiles: { 'z-high': profile!, 'a-low': profile! } }),
      dailyBudgetSnapshot: buildSnapshot({
        prices: Array.from({ length: 24 }, () => 5),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
      }),
      activePlans: settledFixture(activePlans, settings, capacityOnlyPowerLimits(1.5)),
      powerLimits: capacityOnlyPowerLimits(1.5),
      allocationRosterOwner: tracker,
      getPrioritiesForDevices: createFixturePriorityQuery([
        { id: 'z-high', priority: 1 }, { id: 'a-low', priority: 2 },
      ]),
    });
    const releasedLow = afterGrace.find((diagnostic) => diagnostic.deviceId === 'a-low');
    const releasedLowHours = readDiagnosticPlan(releasedLow)?.plannedBuckets
      .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
      .map((bucket) => Math.floor(bucket.startMs / HOUR_MS) * HOUR_MS) ?? [];

    expect(afterGrace.find((diagnostic) => diagnostic.deviceId === 'z-high')).toMatchObject({
      deviceId: 'z-high',
      reasonCode: 'objective_missing_device',
    });
    expect(releasedLowHours).toContain(NOW_MS + 2 * HOUR_MS);
  });

  it('keeps a signed lower commitment frozen while a higher device is transiently missing', () => {
    const deadlineAtMs = NOW_MS + 5 * HOUR_MS;
    const objective = {
      ...buildSettings({ targetPercent: 50 }).objectivesByDeviceId['ev-1'],
      deadlineAtMs,
    };
    const settings = objectiveRosterFor({
      objectivesByDeviceId: { 'ev-1': objective, 'ev-2': objective },
    });
    const high = buildDevice({ priority: 1 });
    const low = buildDevice({ id: 'ev-2', name: 'Second EV', priority: 2 });
    const profile = buildPowerTracker().objectiveProfiles?.['ev-1'];
    const common = {
      settings,
      powerTracker: buildPowerTracker({ objectiveProfiles: { 'ev-1': profile!, 'ev-2': profile! } }),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
      powerLimits: capacityOnlyPowerLimits(1.5),
      allocationRosterOwner: new TaskAllocationRoster(() => new Date(NOW_MS)),
      getPrioritiesForDevices: createFixturePriorityQuery([high, low]),
    };
    const recorder = new DeferredObjectiveActivePlanRecorder({ load: createEmptyActivePlans, save: () => undefined });
    const lane = { kind: 'scheduled' as const, turns: new TaskPlanningTurns() };
    for (const nowMs of [NOW_MS, NOW_MS + 30_000]) {
      recorder.observe(buildDeferredObjectiveDiagnostics({
        ...common, devices: [high, low], nowMs, activePlans: recorder.getPlanningSnapshot(),
      }, lane), nowMs);
    }
    const activePlans = recorder.getPlanningSnapshot();
    expect(activePlans.plansByDeviceId['ev-2']?.latest?.allocationContext).toBeDefined();
    const diagnostics = buildDeferredObjectiveDiagnostics({
      ...common, nowMs: NOW_MS + 30 * 60 * 1000, devices: [low], activePlans,
    }, SERVING_LANE);
    const missingHigh = diagnostics.find((diagnostic) => diagnostic.deviceId === 'ev-1');
    const signedLow = diagnostics.find((diagnostic) => diagnostic.deviceId === 'ev-2');

    expect(readDiagnosticPlan(missingHigh)).toBeUndefined();
    expect(readDiagnosticPlan(signedLow)?.frozenRead).toBe(true);
    expect(signedLow?.replaceCommitment).toBeUndefined();
  });

  it('does not infer admission power from a partial legacy hour', () => {
    const deadlineAtMs = NOW_MS + 30 * 60 * 1000;
    const rawObjective = {
      ...buildSettings({ targetPercent: 45 }).objectivesByDeviceId['ev-1'],
      deadlineAtMs,
    };
    const settings = objectiveRosterFor({
      objectivesByDeviceId: { 'ev-1': rawObjective },
    });
    const objective = settings.objectivesByDeviceId['ev-1']!;
    const hours = [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 }];
    const latest = {
      revision: 1,
      revisedAtMs: NOW_MS - HOUR_MS,
      computedFromPricesUpTo: deadlineAtMs,
      reason: 'flow_card' as const,
      hours,
      energyNeededKWh: 1,
      planStatus: 'on_track' as const,
    };
    const activePlans: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        'ev-1': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'ev-1',
          deviceName: 'Driveway EV',
          objectiveKind: 'ev_soc',
          targetValue: 45,
          deadlineAtMs,
          startedAtMs: NOW_MS - HOUR_MS,
          pending: false,
          objectiveSignature: buildObjectiveSignature({
            objectiveKind: 'ev_soc',
            targetValue: 45,
            deadlineAtMs,
            enforcement: 'soft',
    progressDirection: 'increasing',
          }),
          commitment: { committedAtMs: NOW_MS - HOUR_MS, hours },
          original: latest,
          latest,
        },
      },
    };
    const device = buildDevice({ priority: 1 });
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [device],
      settings,
      priceOptimizationEnabled: false,
      activePlans,
      powerLimits: capacityOnlyPowerLimits(10),
    });
    const limits = capacityOnlyPowerLimits(10);
    const [task] = withTaskAllocationContexts([{
      deviceId: 'ev-1', objective, goals: [objective], device, priority: 1, reservationEligible: true,
      higherRankedDeviceIds: [], lowerRankedDeviceIds: [],
    }], activePlans, 0, undefined, limits);
    expect(task!.commitment.kind).toBe('waiting');
    const [reservation] = narrowedTaskBookings(diagnostic!.evaluation, task!, NOW_MS, null);
    expect(reservation).toBeUndefined();
  });

  // Regression, prod 2026-10-06: a water heater booked 0.56 kWh in an hour at
  // ~3 kW and the EV task below it was handed nothing for that whole hour.
  it('holds a booking only for as long as its energy takes at the booked rung', () => {
    const deadlineAtMs = NOW_MS + 4 * HOUR_MS;
    const settings = objectiveRosterFor({
      objectivesByDeviceId: { 'ev-1': { ...buildSettings().objectivesByDeviceId['ev-1'], deadlineAtMs } },
    });
    const objective = settings.objectivesByDeviceId['ev-1']!;
    const targetPercent = objective.kind === 'ev_soc' ? objective.targetPercent : 0;
    const hours = [
      { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 0.25, plannedAdmissionPowerKw: 1 },
      { startsAtMs: NOW_MS + HOUR_MS, endsAtMs: (NOW_MS + HOUR_MS) + 3_600_000, plannedKWh: 0.5, plannedAdmissionPowerKw: 1 },
      {
        startsAtMs: NOW_MS + 2 * HOUR_MS, endsAtMs: (NOW_MS + 2 * HOUR_MS) + 3_600_000, plannedKWh: 1.5,
        plannedAdmissionPowerKw: 2,
      },
    ];
    const latest = {
      revision: 1,
      revisedAtMs: NOW_MS,
      computedFromPricesUpTo: deadlineAtMs,
      reason: 'flow_card' as const,
      hours,
      energyNeededKWh: 2.25,
      planStatus: 'on_track' as const,
    };
    const recorded: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        'ev-1': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'ev-1',
          deviceName: 'Driveway EV',
          objectiveKind: 'ev_soc',
          targetValue: targetPercent,
          deadlineAtMs,
          startedAtMs: NOW_MS,
          pending: false,
          objectiveSignature: buildObjectiveSignature({
            objectiveKind: 'ev_soc',
            targetValue: targetPercent,
            deadlineAtMs,
            enforcement: 'soft',
            progressDirection: 'increasing',
          }),
          commitment: { committedAtMs: NOW_MS, hours },
          original: latest,
          latest,
        },
      },
    };
    const device = buildDevice({ priority: 1 });
    // 20 minutes into the first booked hour.
    const nowMs = NOW_MS + 20 * 60 * 1000;
    const activePlans = settledFixture(recorded, settings, capacityOnlyPowerLimits(10));
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      nowMs,
      devices: [device],
      settings,
      priceOptimizationEnabled: false,
      activePlans,
      powerLimits: capacityOnlyPowerLimits(10),
    });
    const reserve = (reservationDevice: typeof device | undefined) => narrowedTaskBookings(
      diagnostic!.evaluation,
      reservationTask('ev-1', objective, reservationDevice, activePlans.plansByDeviceId['ev-1']),
      nowMs, null,
    ).flatMap((reservation) => reservation.energySegments);
    const minutes = (ms: number) => ms / (60 * 1000);

    expect(reserve(device).map((segment) => [minutes(segment.startMs - NOW_MS), minutes(segment.endMs - NOW_MS)]))
      .toEqual([
        // Begun: the energy may still be undelivered, so it is held from now.
        [20, 35],
        // 0.5 kWh at the 1 kW `low` rung, then 1.5 kWh at the 2 kW `high` rung.
        [60, 90],
        [120, 165],
      ]);
    // Without the device's ladder the booked rung is unknown: hold the whole bucket.
    expect(reserve(undefined).map((segment) => [minutes(segment.startMs - NOW_MS), minutes(segment.endMs - NOW_MS)]))
      .toEqual([[0, 60], [60, 120], [120, 180]]);
  });

  it('plans a persisted EV SoC objective through price-shaped horizon buckets', () => {
    // 4 kWh need at 1 kW low step needs 4 hours; the 1-hour deadline reserve
    // adds one more hour, so deadline at 22:00 (5 hours after NOW_MS=17:00)
    // keeps the plan on_track with the reserve untouched.
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({ deadlineLocalTime: '22:00' })),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic).toMatchObject({
      trajectory: { kind: 'resolved', status: 'on_track' },
      reasonCode: 'planned_with_margin',
      currentValue: 40,
      targetValue: 60,
      energyNeededKWh: 4,
      kWhPerUnitBanded: 0.2,
      evaluation: { planning: { kind: 'allocated', plan: { currentBucket: { expectedStepId: 'low' } } } },
      horizonBucketCount: 5,
    });
    expect(readDiagnosticPlan(diagnostic)?.plannedBuckets.every((bucket) => bucket.price === 5)).toBe(true);
  });

  it('drops the budget attribution for an exempt-from-budget task on a spent budget', () => {
    // Every hour's controlled share is 0 — the budget has nothing left to give.
    const exhausted = {
      plannedControlledKWh: Array.from({ length: 24 }, () => 0),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
    };
    const baseSettings = objectiveRosterFor(buildSettings({ deadlineLocalTime: '22:00' }));
    const exemptSettings = {
      ...baseSettings,
      objectivesByDeviceId: {
        'ev-1': { ...baseSettings.objectivesByDeviceId['ev-1']!, rescue: { exemptFromBudget: 'always' as const } },
      },
    };
    const run = (settings: typeof baseSettings) => buildDeferredObjectiveDiagnostics({
      settings,
      dailyBudgetSnapshot: buildSnapshot(exhausted),
    })[0];

    // Control: without rescue the spent budget collapses the per-bucket caps to zero
    // and the plan is attributed to the daily budget.
    expect(run(baseSettings)?.reasonCode).toBe('limited_by_daily_budget');
    // Exempt-always lifts the caps, so the plan must NOT be attributed to the daily
    // budget — otherwise a capacity/time-limited miss is misattributed to a budget
    // this task is exempt from.
    expect(run(exemptSettings)?.reasonCode).not.toBe('limited_by_daily_budget');
  });

  it('re-solves a committed schedule when budget rescue is enabled after the first plan', () => {
    const settings = objectiveRosterFor(buildSettings({
      deadlineLocalTime: '20:00',
      targetPercent: 50,
      rescue: { exemptFromBudget: 'always' },
    }));
    const deadlineAtMs = settings.objectivesByDeviceId['ev-1']!.deadlineAtMs;
    const oldCommitment = [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 }];
    const activePlans: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        'ev-1': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'ev-1',
          deviceName: 'Driveway EV',
          objectiveKind: 'ev_soc',
          targetValue: 50,
          deadlineAtMs,
          startedAtMs: NOW_MS - HOUR_MS,
          pending: false,
          objectiveSignature: JSON.stringify(['ev_soc', null, 50, deadlineAtMs, 'soft']),
          commitment: {
            committedAtMs: NOW_MS - HOUR_MS,
            hours: oldCommitment,
          },
          original: {
            revision: 1,
            revisedAtMs: NOW_MS - HOUR_MS,
            computedFromPricesUpTo: NOW_MS + HOUR_MS,
            reason: 'flow_card',
            hours: oldCommitment,
            energyNeededKWh: 2,
            planStatus: 'cannot_meet',
          },
          latest: {
            revision: 1,
            revisedAtMs: NOW_MS - HOUR_MS,
            computedFromPricesUpTo: NOW_MS + HOUR_MS,
            reason: 'flow_card',
            hours: oldCommitment,
            energyNeededKWh: 2,
            planStatus: 'cannot_meet',
          },
        },
      },
    };
    const exhausted = {
      allowedCumKWh: Array.from({ length: 24 }, (_, index) => Math.min((index + 1) * 2, 20)),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
    };
    const prices = Array.from({ length: 24 }, () => 30);
    prices[new Date(NOW_MS + HOUR_MS).getUTCHours()] = 5;

    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings,
      dailyBudgetSnapshot: buildSnapshot({ ...exhausted, prices }),
      activePlans,
    });

    // With the budget lifted and nothing else contending, the cheap hour plans the
    // high step and carries the whole need.
    const plannedBuckets = readDiagnosticPlan(diagnostic)?.plannedBuckets ?? [];
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).not.toBe('cannot_meet');
    expect(plannedBySourceBucket(plannedBuckets, new Date(NOW_MS + HOUR_MS).toISOString())).toBeCloseTo(2);
    expect(readDiagnosticPlan(diagnostic)?.plannedUsefulEnergyKWh).toBeCloseTo(2);
  });

  it('uses a committed active-plan schedule instead of moving to newly preferred hours', () => {
    const settings = objectiveRosterFor(buildSettings({
      deadlineLocalTime: '20:00',
      targetPercent: 50,
    }));
    const deadlineAtMs = settings.objectivesByDeviceId['ev-1']!.deadlineAtMs;
    const activePlans: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        'ev-1': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'ev-1',
          deviceName: 'Driveway EV',
          objectiveKind: 'ev_soc',
          targetValue: 50,
          deadlineAtMs,
          startedAtMs: NOW_MS - HOUR_MS,
          pending: false,
          objectiveSignature: JSON.stringify(['ev_soc', null, 50, deadlineAtMs, 'soft']),
          commitment: {
            committedAtMs: NOW_MS - HOUR_MS,
            hours: [
              { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 },
              { startsAtMs: NOW_MS + 2 * HOUR_MS, endsAtMs: (NOW_MS + 2 * HOUR_MS) + 3_600_000, plannedKWh: 1 },
            ],
          },
          original: {
            revision: 1,
            revisedAtMs: NOW_MS - HOUR_MS,
            computedFromPricesUpTo: NOW_MS + 2 * HOUR_MS,
            reason: 'flow_card',
            hours: [
              { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 },
              { startsAtMs: NOW_MS + 2 * HOUR_MS, endsAtMs: (NOW_MS + 2 * HOUR_MS) + 3_600_000, plannedKWh: 1 },
            ],
            energyNeededKWh: 2,
            planStatus: 'on_track',
          },
          latest: {
            revision: 1,
            revisedAtMs: NOW_MS - HOUR_MS,
            computedFromPricesUpTo: NOW_MS + 2 * HOUR_MS,
            reason: 'flow_card',
            hours: [
              { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 },
              { startsAtMs: NOW_MS + 2 * HOUR_MS, endsAtMs: (NOW_MS + 2 * HOUR_MS) + 3_600_000, plannedKWh: 1 },
            ],
            energyNeededKWh: 2,
            planStatus: 'on_track',
          },
        },
      },
    };
    const prices = Array.from({ length: 24 }, () => 30);
    prices[new Date(NOW_MS + HOUR_MS).getUTCHours()] = 5;

    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings,
      dailyBudgetSnapshot: buildSnapshot({ prices }),
      activePlans: settledFixture(activePlans, settings),
    }, SERVING_LANE);

    const plannedBuckets = readDiagnosticPlan(diagnostic)?.plannedBuckets ?? [];
    expect(readDiagnosticPlan(diagnostic)?.currentBucket?.expectedStepId).toBe('low');
    expect(plannedBySourceBucket(plannedBuckets, new Date(NOW_MS).toISOString())).toBeCloseTo(1);
    expect(plannedBySourceBucket(plannedBuckets, new Date(NOW_MS + HOUR_MS).toISOString())).toBe(0);
    expect(plannedBySourceBucket(plannedBuckets, new Date(NOW_MS + 2 * HOUR_MS).toISOString())).toBeCloseTo(1);
  });

  // Per-cycle commitment collapse: mid-hour the build serves a frozen read (no
  // allocator); only the `:58` settle window / bootstrap re-allocates. The frozen
  // assembler stamps `frozen-` bucket ids, which the allocator never produces — a
  // reliable marker for "which path ran" without mocking the allocator.
  const buildCommittedEvPlans = (
    deadlineAtMs: number,
    latestOverrides: Record<string, unknown> = {},
    hourOverrides: Array<{ startsAtMs: number; endsAtMs: number; plannedKWh: number }> | null = null,
  ): DeferredObjectiveActivePlansV2 => {
    const hours = hourOverrides ?? [
      { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 },
      { startsAtMs: NOW_MS + 2 * HOUR_MS, endsAtMs: (NOW_MS + 2 * HOUR_MS) + 3_600_000, plannedKWh: 1 },
    ];
    const latest = {
      revision: 1,
      revisedAtMs: NOW_MS - HOUR_MS,
      computedFromPricesUpTo: NOW_MS + 2 * HOUR_MS,
      reason: 'flow_card' as const,
      hours,
      energyNeededKWh: 2,
      planStatus: 'on_track' as const,
      ...latestOverrides,
    };
    return {
      version: 2,
      plansByDeviceId: {
        'ev-1': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'ev-1',
          deviceName: 'Driveway EV',
          objectiveKind: 'ev_soc',
          targetValue: 50,
          deadlineAtMs,
          startedAtMs: NOW_MS - HOUR_MS,
          pending: false,
          objectiveSignature: JSON.stringify(['ev_soc', null, 50, deadlineAtMs, 'soft']),
          commitment: { committedAtMs: NOW_MS - HOUR_MS, hours },
          original: latest,
          latest,
        },
      },
    };
  };

  it('serves a frozen read mid-hour (no allocator) and re-allocates in the :58 settle window', () => {
    const settings = objectiveRosterFor(buildSettings({ deadlineLocalTime: '20:00', targetPercent: 50 }));
    const deadlineAtMs = settings.objectivesByDeviceId['ev-1']!.deadlineAtMs;
    const activePlans = buildCommittedEvPlans(deadlineAtMs);
    const run = (nowMs: number, lane?: TaskEvaluationLane) => buildDeferredObjectiveDiagnostics({
      nowMs,
      settings,
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 30) }),
      activePlans: settledFixture(activePlans, settings),
    }, lane)[0];

    // Mid-hour (NOW_MS is :00) ⇒ frozen read: every planned bucket carries a
    // `frozen-` id, i.e. the allocator did NOT run.
    const midHour = run(NOW_MS, SERVING_LANE);
    const midBuckets = readDiagnosticPlan(midHour)?.plannedBuckets ?? [];
    expect(midBuckets.length).toBeGreaterThan(0);
    expect(midBuckets.every((b) => b.id.startsWith('frozen-'))).toBe(true);

    // :58 settle window ⇒ allocator re-runs: no `frozen-` ids.
    const settle = run(NOW_MS + 58 * 60 * 1000);
    const settleBuckets = readDiagnosticPlan(settle)?.plannedBuckets ?? [];
    expect(settleBuckets.some((b) => b.id.startsWith('frozen-'))).toBe(false);
  });

  // The frozen read replays the settle's persisted `floorShortfallCause` into a
  // control decision, and `isOptionalFloorShortfallCause` (`activePlanSettings.ts`)
  // admits ANY string so a cause from a newer build survives rehydration. These pin
  // the cause -> claim contract end to end through the real bridge, including that an
  // unrecognised string can only ever read as the release posture — never as a claim
  // on the hour.
  const frozenClaimForCause = (cause: unknown): string | undefined => {
    const settings = objectiveRosterFor(buildSettings({ deadlineLocalTime: '20:00', targetPercent: 50 }));
    const deadlineAtMs = settings.objectivesByDeviceId['ev-1']!.deadlineAtMs;
    // Commit only a LATER hour, so the current hour is one the commitment skipped —
    // the case where the cause decides between `claimed` and `released`.
    const activePlans = buildCommittedEvPlans(
      deadlineAtMs,
      { floorShortfallCause: cause },
      [{ startsAtMs: NOW_MS + 2 * HOUR_MS, endsAtMs: (NOW_MS + 2 * HOUR_MS) + 3_600_000, plannedKWh: 1 }],
    );
    return readDiagnosticPlan(buildDeferredObjectiveDiagnostics({
      settings,
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 30) }),
      activePlans: settledFixture(activePlans, settings),
    }, SERVING_LANE)[0])?.currentHourClaim;
  };

  it('claims an unbooked frozen hour for a cause that needs every hour', () => {
    expect(frozenClaimForCause('budget')).toBe('claimed');
    expect(frozenClaimForCause('time_capacity')).toBe('claimed');
    expect(frozenClaimForCause('higher_priority_load')).toBe('claimed');
  });

  it('releases an unbooked frozen hour for a cause the task can finish without', () => {
    expect(frozenClaimForCause('step_power')).toBe('released');
    expect(frozenClaimForCause('none')).toBe('released');
    expect(frozenClaimForCause(undefined)).toBe('released');
  });

  it('degrades an unrecognised persisted cause to the release posture, not a claim', () => {
    // A forward-compat string from a newer build, and outright garbage that slipped
    // the permissive validator. Neither may invent a claim on the hour.
    expect(frozenClaimForCause('some_future_cause')).toBe('released');
    expect(frozenClaimForCause('')).toBe('released');
  });

  it('discards an expired frozen commitment at the exact deadline boundary', () => {
    const deadlineAtMs = NOW_MS;
    const settings = objectiveRosterFor(buildSettings({ deadlineAtMs, targetPercent: 50 }));
    const device = buildDevice({
      controllable: false,
      controlModel: 'binary_power',
      stateOfCharge: stateOfChargeFixture({ percent: 43, observedAtMs: NOW_MS }),
    });
    const expired = {
      devices: [device],
      settings,
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 30) }),
      activePlans: buildCommittedEvPlans(deadlineAtMs),
    };
    // Expired tasks receive no planning turn. A direct preview still reaches
    // the allocator's deadline check without borrowing the saved commitment.
    expect(readDiagnosticPlan(buildDeferredObjectiveDiagnostics(expired)[0])).toBeUndefined();
    const [diagnostic] = buildDeferredObjectiveDiagnostics(expired, { kind: 'preview', candidateDeviceId: 'ev-1' });

    const buckets = readDiagnosticPlan(diagnostic)?.plannedBuckets ?? [];
    expect(buckets.some((b) => b.id.startsWith('frozen-'))).toBe(false);
    expect(readDiagnosticPlan(diagnostic)?.currentBucket ?? null).toBeNull();
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBe('cannot_meet');
    expect(diagnostic?.reasonCode).toBe('deadline_passed');
  });

  it('runs the allocator at bootstrap when no commitment covers the active hour', () => {
    // No activePlans ⇒ readMatchingBooking undefined ⇒ fresh allocation even mid-hour.
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({ deadlineLocalTime: '20:00', targetPercent: 50 })),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 30) }),
      activePlans: createEmptyActivePlans(),
    });
    const buckets = readDiagnosticPlan(diagnostic)?.plannedBuckets ?? [];
    expect(buckets.length).toBeGreaterThan(0);
    expect(buckets.some((b) => b.id.startsWith('frozen-'))).toBe(false);
  });

  it('goes inactive (not frozen) when price optimization is OFF, even with a commitment', () => {
    const settings = objectiveRosterFor(buildSettings({ deadlineLocalTime: '20:00', targetPercent: 50 }));
    const deadlineAtMs = settings.objectivesByDeviceId['ev-1']!.deadlineAtMs;
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings,
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 30) }),
      priceOptimizationEnabled: false, // deliberate config off — NOT a transient gap
      activePlans: buildCommittedEvPlans(deadlineAtMs),
    });
    // Price-dependent objective with the feature off ⇒ inactive (device returns to
    // normal control), NOT a frozen read of the stale price-optimized plan.
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBeUndefined();
    expect(diagnostic?.reasonCode).toBe('objective_price_feature_disabled');
    expect(readDiagnosticPlan(diagnostic)).toBeUndefined();
  });

  it('frozen read uses the settled latest.hours kWh, not the stale commitment floor', () => {
    const settings = objectiveRosterFor(buildSettings({ deadlineLocalTime: '20:00', targetPercent: 50 }));
    const deadlineAtMs = settings.objectivesByDeviceId['ev-1']!.deadlineAtMs;
    // A :58 kWh refinement (e.g. measured_deviation) on the SAME hour set updates
    // `latest` but not `commitment` (the merge only re-commits on a schedule change).
    const commitmentHours = [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 }];
    const latestHours = [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 0.75 }]; // refined down
    const recorded: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        'ev-1': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'ev-1',
          deviceName: 'Driveway EV',
          objectiveKind: 'ev_soc',
          targetValue: 50,
          deadlineAtMs,
          startedAtMs: NOW_MS - HOUR_MS,
          pending: false,
          objectiveSignature: buildObjectiveSignature({
            objectiveKind: 'ev_soc', targetValue: 50, deadlineAtMs, enforcement: 'soft',
    progressDirection: 'increasing',
          }),
          commitment: { committedAtMs: NOW_MS - HOUR_MS, hours: commitmentHours },
          original: {
            revision: 1, revisedAtMs: NOW_MS - HOUR_MS, computedFromPricesUpTo: NOW_MS,
            reason: 'flow_card', hours: commitmentHours, energyNeededKWh: 1, planStatus: 'on_track',
          },
          latest: {
            revision: 2, revisedAtMs: NOW_MS, computedFromPricesUpTo: NOW_MS,
            reason: 'measured_deviation', hours: latestHours, energyNeededKWh: 0.75, planStatus: 'on_track',
          },
        },
      },
    };
    const activePlans = settledFixture(recorded, settings);
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings,
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 30) }),
      activePlans,
    }, SERVING_LANE);
    // Frozen read mid-hour ⇒ current bucket reflects the settled 0.75 kWh, not the stale 1.
    expect(readDiagnosticPlan(diagnostic)?.plannedBuckets.every((b) => b.id.startsWith('frozen-'))).toBe(true);
    expect(readDiagnosticPlan(diagnostic)?.currentBucket?.plannedUsefulEnergyKWh).toBe(0.75);
    const [reservation] = narrowedTaskBookings(
      diagnostic!.evaluation,
      reservationTask('ev-1', settings.objectivesByDeviceId['ev-1']!, buildDevice(), activePlans.plansByDeviceId['ev-1']),
      NOW_MS, null,
    );
    expect(reservation?.plannedKWh).toBe(0.75);
  });

  it('does not serve a frozen read from a committed plan with no latest revision', () => {
    const settings = objectiveRosterFor(buildSettings({ deadlineLocalTime: '20:00', targetPercent: 50 }));
    const deadlineAtMs = settings.objectivesByDeviceId['ev-1']!.deadlineAtMs;
    const hours = [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 }];
    const activePlans: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        'ev-1': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'ev-1',
          deviceName: 'Driveway EV',
          objectiveKind: 'ev_soc',
          targetValue: 50,
          deadlineAtMs,
          startedAtMs: NOW_MS - HOUR_MS,
          pending: false,
          objectiveSignature: buildObjectiveSignature({
            objectiveKind: 'ev_soc', targetValue: 50, deadlineAtMs, enforcement: 'soft',
    progressDirection: 'increasing',
          }),
          commitment: { committedAtMs: NOW_MS - HOUR_MS, hours },
          original: null,
          latest: null,
        },
      },
    };

    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings,
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 30) }),
      activePlans,
    });
    const buckets = readDiagnosticPlan(diagnostic)?.plannedBuckets ?? [];
    expect(buckets.length).toBeGreaterThan(0);
    expect(buckets.some((b) => b.id.startsWith('frozen-'))).toBe(false);
  });

  it('the frozen current-period check uses latest.hours, not stale commitment.hours', () => {
    const settings = objectiveRosterFor(buildSettings({ deadlineLocalTime: '20:00', targetPercent: 50 }));
    const deadlineAtMs = settings.objectivesByDeviceId['ev-1']!.deadlineAtMs;
    const commitmentHours = [
      { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 },
      { startsAtMs: NOW_MS + HOUR_MS, endsAtMs: (NOW_MS + HOUR_MS) + 3_600_000, plannedKWh: 1 },
    ];
    const latestHours = [
      { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 },
      { startsAtMs: NOW_MS + HOUR_MS, endsAtMs: (NOW_MS + HOUR_MS) + 3_600_000, plannedKWh: 1 },
    ];
    const activePlans: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        'ev-1': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'ev-1',
          deviceName: 'Driveway EV',
          objectiveKind: 'ev_soc',
          targetValue: 50,
          deadlineAtMs,
          startedAtMs: NOW_MS - HOUR_MS,
          pending: false,
          objectiveSignature: buildObjectiveSignature({
            objectiveKind: 'ev_soc', targetValue: 50, deadlineAtMs, enforcement: 'soft',
    progressDirection: 'increasing',
          }),
          commitment: { committedAtMs: NOW_MS - HOUR_MS, hours: commitmentHours },
          original: {
            revision: 1, revisedAtMs: NOW_MS - HOUR_MS, computedFromPricesUpTo: NOW_MS,
            reason: 'flow_card', hours: commitmentHours, energyNeededKWh: 2, planStatus: 'on_track',
          },
          latest: {
            revision: 2, revisedAtMs: NOW_MS, computedFromPricesUpTo: NOW_MS,
            reason: 'measured_deviation', hours: latestHours, energyNeededKWh: 2, planStatus: 'on_track',
          },
        },
      },
    };

    const prices = Array.from({ length: 24 }, () => 30);
    prices[new Date(NOW_MS + HOUR_MS).getUTCHours()] = 5;

    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [buildDevice({ stateOfCharge: stateOfChargeFixture({ percent: 43, observedAtMs: NOW_MS }) })],
      settings,
      dailyBudgetSnapshot: buildSnapshot({ prices }),
      activePlans: settledFixture(activePlans, settings),
    }, SERVING_LANE);

    expect(readDiagnosticPlan(diagnostic)?.plannedBuckets.every((b) => b.id.startsWith('frozen-'))).toBe(true);
    // The rest fits the cheaper next hour: a stepped charger drops to its lowest rung instead of being released.
    expect(readDiagnosticPlan(diagnostic)).toMatchObject({ currentHourClaim: 'claimed', maximumStepId: 'low' });
  });

  it('the settle current-period check uses latest.hours, not stale commitment.hours', () => {
    const settleNowMs = NOW_MS + 58 * 60 * 1000;
    const settings = objectiveRosterFor(buildSettings({ deadlineLocalTime: '20:00', targetPercent: 50 }));
    const deadlineAtMs = settings.objectivesByDeviceId['ev-1']!.deadlineAtMs;
    const commitmentHours = [
      { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 },
      { startsAtMs: NOW_MS + HOUR_MS, endsAtMs: (NOW_MS + HOUR_MS) + 3_600_000, plannedKWh: 1 },
    ];
    const latestHours = [
      { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 },
      { startsAtMs: NOW_MS + HOUR_MS, endsAtMs: (NOW_MS + HOUR_MS) + 3_600_000, plannedKWh: 1 },
    ];
    const activePlans: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        'ev-1': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'ev-1',
          deviceName: 'Driveway EV',
          objectiveKind: 'ev_soc',
          targetValue: 50,
          deadlineAtMs,
          startedAtMs: NOW_MS - HOUR_MS,
          pending: false,
          objectiveSignature: buildObjectiveSignature({
            objectiveKind: 'ev_soc', targetValue: 50, deadlineAtMs, enforcement: 'soft',
    progressDirection: 'increasing',
          }),
          commitment: { committedAtMs: NOW_MS - HOUR_MS, hours: commitmentHours },
          original: {
            revision: 1, revisedAtMs: NOW_MS - HOUR_MS, computedFromPricesUpTo: NOW_MS,
            reason: 'flow_card', hours: commitmentHours, energyNeededKWh: 2, planStatus: 'on_track',
          },
          latest: {
            revision: 2, revisedAtMs: NOW_MS, computedFromPricesUpTo: NOW_MS,
            reason: 'measured_deviation', hours: latestHours, energyNeededKWh: 2, planStatus: 'on_track',
          },
        },
      },
    };
    const prices = Array.from({ length: 24 }, () => 30);
    prices[new Date(NOW_MS + HOUR_MS).getUTCHours()] = 5;

    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      nowMs: settleNowMs,
      devices: [buildDevice({ stateOfCharge: stateOfChargeFixture({ percent: 43, observedAtMs: settleNowMs }) })],
      settings,
      powerTracker: buildPowerTracker({
        objectiveProfiles: {
          'ev-1': {
            updatedAtMs: settleNowMs,
            lastSample: { observedAtMs: settleNowMs, value: 43 },
            kwhPerUnit: {
              sampleCount: 4,
              mean: 0.2,
              m2: 0,
              min: 0.2,
              max: 0.2,
              confidence: 'medium',
              lastUpdatedMs: settleNowMs,
            },
            acceptedSamples: 4,
            rejectedSamples: 0,
          },
        },
      }),
      dailyBudgetSnapshot: buildSnapshot({ nowMs: settleNowMs, prices }),
      activePlans,
    });

    const buckets = readDiagnosticPlan(diagnostic)?.plannedBuckets ?? [];
    expect(buckets.length).toBeGreaterThan(0);
    expect(buckets.some((b) => b.id.startsWith('frozen-'))).toBe(false);
    // Yielded from a booked hour, not from the unbooked-hour path. A stepped
    // charger keeps charging at its lowest rung instead of being released.
    expect(readDiagnosticPlan(diagnostic)?.currentBucket?.plannedUsefulEnergyKWh ?? 0).toBeGreaterThan(0);
    expect(readDiagnosticPlan(diagnostic)).toMatchObject({ currentHourClaim: 'claimed', maximumStepId: 'low' });
  });

  it('runs the allocator mid-hour when the commitment has no current-or-future hour (all elapsed)', () => {
    const settings = objectiveRosterFor(buildSettings({ deadlineLocalTime: '20:00', targetPercent: 50 }));
    const deadlineAtMs = settings.objectivesByDeviceId['ev-1']!.deadlineAtMs;
    const elapsedHours = [
      { startsAtMs: NOW_MS - 2 * HOUR_MS, endsAtMs: (NOW_MS - 2 * HOUR_MS) + 3_600_000, plannedKWh: 1 },
      { startsAtMs: NOW_MS - HOUR_MS, endsAtMs: (NOW_MS - HOUR_MS) + 3_600_000, plannedKWh: 1 },
    ];
    const latest = {
      revision: 1,
      revisedAtMs: NOW_MS - 3 * HOUR_MS,
      computedFromPricesUpTo: NOW_MS,
      reason: 'flow_card' as const,
      hours: elapsedHours,
      energyNeededKWh: 2,
      planStatus: 'on_track' as const,
    };
    const activePlans: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        'ev-1': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'ev-1',
          deviceName: 'Driveway EV',
          objectiveKind: 'ev_soc',
          targetValue: 50,
          deadlineAtMs,
          startedAtMs: NOW_MS - 3 * HOUR_MS,
          pending: false,
          objectiveSignature: buildObjectiveSignature({
            objectiveKind: 'ev_soc', targetValue: 50, deadlineAtMs, enforcement: 'soft',
    progressDirection: 'increasing',
          }),
          commitment: { committedAtMs: NOW_MS - 3 * HOUR_MS, hours: elapsedHours },
          original: latest,
          latest,
        },
      },
    };
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings,
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 30) }),
      activePlans,
    });
    const buckets = readDiagnosticPlan(diagnostic)?.plannedBuckets ?? [];
    // All committed hours elapsed + a positive need ⇒ NOT frozen; the fresh allocator
    // (phase-2 expansion) books the now-needed hours rather than idling until :58.
    expect(buckets.length).toBeGreaterThan(0);
    expect(buckets.some((b) => b.id.startsWith('frozen-'))).toBe(false);
  });

  it('serves a behind-temperature committed device frozen mid-hour (no cold-start routing)', () => {
    const settings = objectiveRosterFor(buildTemperatureSettings());
    const deadlineAtMs = settings.objectivesByDeviceId['heater-1']!.deadlineAtMs;
    const buildTempPlans = (currentHourBooked: boolean): DeferredObjectiveActivePlansV2 => {
      const hours = [
        ...(currentHourBooked ? [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 2 }] : []),
        { startsAtMs: NOW_MS + 2 * HOUR_MS, endsAtMs: (NOW_MS + 2 * HOUR_MS) + 3_600_000, plannedKWh: 2 },
      ];
      const latest = {
        revision: 1,
        revisedAtMs: NOW_MS - HOUR_MS,
        computedFromPricesUpTo: NOW_MS + 2 * HOUR_MS,
        reason: 'flow_card' as const,
        hours,
        energyNeededKWh: 8,
        planStatus: 'on_track' as const,
      };
      return {
        version: 2,
        plansByDeviceId: {
          'heater-1': {
            liveCompletion: { kind: 'unavailable' as const },
            deviceId: 'heater-1',
            deviceName: 'Connected 300',
            objectiveKind: 'temperature',
            targetValue: 65,
            deadlineAtMs,
            startedAtMs: NOW_MS - HOUR_MS,
            pending: false,
            objectiveSignature: buildObjectiveSignature({
              objectiveKind: 'temperature', targetValue: 65, deadlineAtMs, enforcement: 'soft',
    progressDirection: 'increasing',
            }),
            commitment: { committedAtMs: NOW_MS - HOUR_MS, hours },
            original: latest,
            latest,
          },
        },
      };
    };
    const run = (plans: DeferredObjectiveActivePlansV2) => buildDeferredObjectiveDiagnostics({
      devices: [buildTemperatureDevice()],
      settings,
      powerTracker: buildTemperaturePowerTracker(),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 30) }),
      activePlans: settledFixture(plans, settings),
    }, SERVING_LANE)[0];

    // Behind (55 °C vs 65 °C target) + current hour booked: NO cold-start routing —
    // the device is served frozen and delivers up to the committed hour's milestone.
    // Whether the current hour should have been booked at all is the allocator's
    // `:58` decision, read off the commitment; mid-hour does no future-fit proof.
    const booked = run(buildTempPlans(true));
    const bookedBuckets = readDiagnosticPlan(booked)?.plannedBuckets ?? [];
    expect(bookedBuckets.length).toBeGreaterThan(0);
    expect(bookedBuckets.every((b) => b.id.startsWith('frozen-'))).toBe(true);
    // Current hour not booked (future-only) ⇒ also frozen; current bucket carries no
    // energy so admission idles it this hour.
    const deferred = run(buildTempPlans(false));
    const deferredBuckets = readDiagnosticPlan(deferred)?.plannedBuckets ?? [];
    expect(deferredBuckets.length).toBeGreaterThan(0);
    expect(deferredBuckets.every((b) => b.id.startsWith('frozen-'))).toBe(true);
    expect(readDiagnosticPlan(deferred)?.currentBucket).toBeNull();
  });

  it('plans a persisted temperature objective from learned kWh per degree', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [buildTemperatureDevice()],
      settings: objectiveRosterFor(buildTemperatureSettings()),
      powerTracker: buildTemperaturePowerTracker(),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic).toMatchObject({
      objectiveKind: 'temperature',
      trajectory: { kind: 'resolved', status: 'on_track' },
      reasonCode: 'planned_with_margin',
      currentValue: 55,
      targetValue: 65,
      energyNeededKWh: 8,
      kWhPerUnitBanded: 0.8,
      evaluation: { planning: { kind: 'allocated', plan: { currentBucket: { expectedStepId: 'heat' } } } },
      horizonBucketCount: 4,
    });
  });

  it('plans cooling progress toward a lower temperature target', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: resolveObjectiveDeviceInputs(
        [buildTemperatureDevice({ currentTemperature: 26 })],
        () => 'cooling',
      ),
      settings: objectiveRosterFor(buildTemperatureSettings({ targetTemperatureC: 22 })),
      powerTracker: {
        objectiveProfiles: {
          'heater-1': {
            updatedAtMs: NOW_MS,
            lastSample: { observedAtMs: NOW_MS, value: 26 },
            kwhPerUnit: {
              sampleCount: 8,
              mean: 0.8,
              m2: 0,
              min: 0.8,
              max: 0.8,
              confidence: 'high',
              lastUpdatedMs: NOW_MS,
            },
            acceptedSamples: 8,
            rejectedSamples: 0,
            samples: Array.from({ length: 8 }, (_, index) => ({
              observedAtMs: NOW_MS - index * HOUR_MS,
              inputValue: 20 + index,
              kwhPerUnit: 0.8,
              progressDirection: 'decreasing' as const,
            })),
          },
        },
      },
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic).toMatchObject({
      objectiveKind: 'temperature',
      progressDirection: 'decreasing',
      trajectory: { kind: 'resolved', status: 'on_track' },
      currentValue: 26,
      targetValue: 22,
      energyNeededKWh: 3.2,
      evaluation: { planning: { kind: 'allocated', plan: { currentBucket: { expectedStepId: 'heat' } } } },
    });
    expect(readDiagnosticPlan(diagnostic)?.plannedBuckets.length).toBeGreaterThan(0);
  });

  it('books the soft variance buffer (mean + k·SE) for a temperature objective while the displayed rate stays at the mean', () => {
    // Same heater as the on_track baseline above (mean 0.8 kWh/°C, 55→65 = 10°C
    // → expected 8 kWh), now with real per-sample variance. Temperature
    // objectives are always soft (k = 1). σ = sqrt(m2/(n-1)) = sqrt(0.48/3) =
    // 0.4, n = 4 → standard error SE = 0.4/√4 = 0.2, so the planner books
    // 10 × (0.8 + 1·0.2) = 10 kWh. Guards the producer → diagnostic → planner
    // coupling.
    const buildVarianceTracker = (m2: number): PowerTrackerState => buildTemperaturePowerTracker({
      objectiveProfiles: {
        'heater-1': {
          updatedAtMs: NOW_MS,
          lastSample: { observedAtMs: NOW_MS, value: 55 },
          kwhPerUnit: {
            sampleCount: 4, mean: 0.8, m2, min: 0.4, max: 1.2, confidence: 'low', lastUpdatedMs: NOW_MS,
          },
          acceptedSamples: 4,
          rejectedSamples: 0,
        },
      },
    });
    const run = (m2: number) => buildDeferredObjectiveDiagnostics({
      devices: [buildTemperatureDevice()],
      settings: objectiveRosterFor(buildTemperatureSettings()),
      powerTracker: buildVarianceTracker(m2),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    })[0];

    const buffered = run(0.48); // σ = 0.4
    expect(buffered?.energyNeededKWh).toBeCloseTo(10); // 10 × (0.8 + 1·0.2)
    // Displayed learned rate is the measured mean, NOT the buffered rate.
    expect(buffered?.kWhPerUnitBanded).toBeCloseTo(0.8);

    // Zero variance reproduces the un-buffered baseline (8 kWh).
    expect(run(0)?.energyNeededKWh).toBeCloseTo(8);
  });

  it('books the larger hard buffer (k = 2) for a hard EV deadline', () => {
    // EV objectives can be hard (k = 2); temperature objectives are always
    // soft. SoC 40 → target 60 = 20%, mean 0.2 kWh/%, σ = sqrt(0.03/3) = 0.1,
    // n = 4 → SE = 0.1/√4 = 0.05 → 20 × (0.2 + 2·0.05) = 6 kWh (expected 4).
    // Confirms enforcement raises k end-to-end versus the soft buffer above.
    const tracker = buildPowerTracker({
      objectiveProfiles: {
        'ev-1': {
          updatedAtMs: NOW_MS,
          lastSample: { observedAtMs: NOW_MS, value: 40 },
          kwhPerUnit: {
            sampleCount: 4, mean: 0.2, m2: 0.03, min: 0.1, max: 0.3, confidence: 'low', lastUpdatedMs: NOW_MS,
          },
          acceptedSamples: 4,
          rejectedSamples: 0,
        },
      },
    });
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({ enforcement: 'hard' })),
      powerTracker: tracker,
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });
    expect(diagnostic?.energyNeededKWh).toBeCloseTo(6);
    expect(diagnostic?.kWhPerUnitBanded).toBeCloseTo(0.2);
  });

  it('refuses to promise more energy than the per-bucket budget headroom allows', () => {
    // Reproduces the case behind the planning-input card: a heater claiming
    // 31 kWh of need against a horizon whose per-bucket headroom is small
    // enough that the lowest non-zero step can never deliver it. The planner
    // must surface `cannot_meet`, not silently accept the inflated rate.
    const deadlineAtMs = resolveDeadlineAtMsFor('21:00'); // 4 hours after NOW_MS
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [buildTemperatureDevice({
        currentTemperature: 20,
        steppedLoadProfile: {
          steps: [
            { id: 'off', planningPowerW: 0 },
            { id: 'heat', planningPowerW: 2000 },
          ],
        },
      })],
      settings: objectiveRosterFor(buildTemperatureSettings({ deadlineAtMs })),
      powerTracker: buildTemperaturePowerTracker({
        objectiveProfiles: {
          'heater-1': {
            updatedAtMs: NOW_MS,
            lastSample: { observedAtMs: NOW_MS, value: 20 },
            kwhPerUnit: {
              sampleCount: 6,
              mean: 0.62,
              m2: 0,
              min: 0.62,
              max: 0.62,
              confidence: 'high',
              lastUpdatedMs: NOW_MS,
            },
            acceptedSamples: 6,
            rejectedSamples: 0,
          },
        },
      }),
      dailyBudgetSnapshot: buildSnapshot({
        prices: Array.from({ length: 24 }, () => 5),
        allowedCumKWh: Array.from({ length: 24 }, (_, index) => (index + 1) * 2),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 1),
      }),
    });

    // 45 °C × 0.62 kWh/°C = 27.9 kWh of need, but each bucket caps at min(2 kW × 1h, 2 − 1) = 1 kWh.
    expect(diagnostic?.energyNeededKWh).toBeCloseTo(27.9);
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBe('cannot_meet');
    expect(readDiagnosticPlan(diagnostic)?.unplannedUsefulEnergyKWh).toBeGreaterThan(0);
  });

  it('attributes a budget-bound at_risk plan to the daily budget so the UI can explain it', () => {
    // Every horizon bucket (17-20 with the default 21:00 deadline) has a zero
    // controlled share: the budget has nothing left for managed load. The
    // diagnostic must carry that so the UI can tell the user the budget — not the
    // device or the schedule — is the constraint.
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      dailyBudgetSnapshot: buildSnapshot({
        prices: Array.from({ length: 24 }, () => 5),
        plannedControlledKWh: Array.from({ length: 24 }, () => 0),
        plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
      }),
    });

    // Budget-bound (uncapped it would fit), so the verdict is
    // at_risk/limited_by_daily_budget rather than a physical cannot_meet.
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBe('at_risk');
    expect(diagnostic?.reasonCode).toBe('limited_by_daily_budget');
  });

  it('is on track and unattributed to the budget when the budget still has room', () => {
    // Use a 22:00 deadline so the 4 kWh need at 1 kW fits inside the primary
    // window without dipping into the 1-hour deadline reserve.
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({ deadlineLocalTime: '22:00' })),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBe('on_track');
    expect(diagnostic?.reasonCode).not.toBe('limited_by_daily_budget');
  });

  it('plans a temperature objective from a quiescent thermostat whose last observation has aged out', () => {
    // Many Homey thermostat drivers only push capability updates on value
    // change, so a perfectly working device steady at setpoint can sit
    // aged-out for hours. Smart-task planning must still credit the last-seen
    // temperature, and there is no stamp on this input to gate it by: the
    // resolver asks a value question only. See `lib/observer/AGENTS.md` for the
    // doctrine and `diagnosticProgress.ts` for the gate.
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [buildTemperatureDevice()],
      settings: objectiveRosterFor(buildTemperatureSettings()),
      powerTracker: buildTemperaturePowerTracker(),
    });

    expect(diagnostic?.objectiveKind).toBe('temperature');
    expect(diagnostic?.reasonCode).not.toBe('objective_progress_stale');
    expect(diagnostic?.currentValue).toBe(55);
    expect(diagnostic?.energyNeededKWh).not.toBeNull();
  });

  it('does not plan a temperature objective for a device that has never reported a value', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [buildTemperatureDevice({ currentTemperature: undefined })],
      settings: objectiveRosterFor(buildTemperatureSettings()),
      powerTracker: buildTemperaturePowerTracker(),
    });

    expect(diagnostic).toMatchObject({
      objectiveKind: 'temperature',
      trajectory: { kind: 'unavailable', reasonCode: 'objective_missing_temperature' },
      reasonCode: 'objective_missing_temperature',
      currentValue: null,
      energyNeededKWh: null,
    });
  });

  it('plans a temperature objective from the reading alone', () => {
    // The "ever observed" proof is the temperature itself: the producer emits
    // `currentTemperature` only for a device carrying the observed temperature
    // facet. The resolver used to also demand a positive `lastFreshDataMs`; that
    // field is gone from `ObjectiveDeviceInput` entirely, so there is no stamp
    // left here to refuse a reading over.
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [buildTemperatureDevice({ currentTemperature: 55 })],
      settings: objectiveRosterFor(buildTemperatureSettings()),
      powerTracker: buildTemperaturePowerTracker(),
    });

    expect(diagnostic?.objectiveKind).toBe('temperature');
    expect(diagnostic?.reasonCode).not.toBe('objective_progress_stale');
    expect(diagnostic?.currentValue).toBe(55);
  });

  it('plans for a bare-connected charger (plugged_in) instead of refusing to', () => {
    // `plugged_in` is commandable — PELS starts a charger in this state (prod
    // 2026-07-26, Easee "Awaiting Authentication"). Blocking here did not merely
    // annotate: it returned `remainingUnits: 0` with a reason code, so the bridge
    // could not reach the satisfied path and the energy resolver computed zero
    // need — the task planned no hours and never admitted the charger.
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [buildDevice({ evChargingState: 'plugged_in' })],
    });

    expect(diagnostic).toMatchObject({ objectiveKind: 'ev_soc' });
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBeDefined();
  });

  it('rolls a past local deadline to tomorrow and allocates the known prices', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({ deadlineLocalTime: '16:00' })),
      dailyBudgetSnapshot: buildSnapshot({ includeTomorrow: false }),
    });

    expect(diagnostic).toMatchObject({
      trajectory: { kind: 'resolved', status: 'on_track' },
      evaluation: {
        deadlineAtMs: Date.UTC(2026, 0, 2, 16, 0, 0),
        planning: { kind: 'allocated', plan: { partialPriceSchedule: { fallbackWindows: [] } } },
      },
      currentValue: 40,
      energyNeededKWh: 4,
      kWhPerUnitBanded: 0.2,
    });
  });

  it('plans a next-day objective once tomorrow price horizon is available', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({ deadlineLocalTime: '16:00' })),
      dailyBudgetSnapshot: buildSnapshot({ includeTomorrow: true }),
    });

    expect(diagnostic).toMatchObject({
      trajectory: { kind: 'resolved', status: 'on_track' },
      horizonBucketCount: 23,
    });
  });

  it('does not plan when the price feature is disabled', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      priceOptimizationEnabled: false,
    });

    expect(diagnostic).toMatchObject({
      trajectory: { kind: 'unavailable', reasonCode: 'objective_price_feature_disabled' },
      reasonCode: 'objective_price_feature_disabled',
      currentValue: 40,
      targetValue: 60,
      energyNeededKWh: null,
    });
  });

  it('leaves a satisfied task governing nothing while the price feature is disabled', () => {
    // A satisfied task holds its device until the deadline only while it can
    // plan; with price optimization off it is inactive, like an unmet task.
    const params = {
      devices: [buildDevice({ stateOfCharge: stateOfChargeFixture({ percent: 60, observedAtMs: NOW_MS }) })],
    };
    const [enabled] = buildDeferredObjectiveDiagnostics(params);
    const [disabled] = buildDeferredObjectiveDiagnostics({ ...params, priceOptimizationEnabled: false });

    expect(enabled?.evaluation.completion.kind).toBe('target_reached');
    expect(applyDeferredObjectiveAdmission([enabled!.evaluation], []).get(enabled!.deviceId)).toMatchObject({
      kind: 'hold_charge_target', hold: { kind: 'target_reached', targetPercent: 60 },
    });
    expect(disabled?.evaluation.completion.kind).toBe('target_reached');
    expect(disabled && resolvedTrajectoryStatus(disabled)).toBe('satisfied');
    expect(applyDeferredObjectiveAdmission([disabled!.evaluation], []).get(disabled!.deviceId))
      .toEqual({ kind: 'inactive', budgetExempt: false });
  });

  it('does not surface stale EV progress when the price feature is disabled', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [buildDevice({
        stateOfCharge: stateOfChargeFixture({ percent: 40, observedAtMs: NOW_MS - HOUR_MS, unavailable: 'not_reported' }),
      })],
      priceOptimizationEnabled: false,
    });

    expect(diagnostic).toMatchObject({
      trajectory: { kind: 'unavailable', reasonCode: 'objective_price_feature_disabled' },
      reasonCode: 'objective_price_feature_disabled',
      currentValue: null,
      targetValue: 60,
      energyNeededKWh: null,
    });
  });

  it('does not clear a satisfied run from stale EV progress while price planning is disabled', () => {
    const deadlineAtMs = resolveDeadlineAtMsFor('21:00');
    const { recorder, saved } = buildHistoryRecorder();
    const [satisfied] = buildDeferredObjectiveDiagnostics({
      devices: [buildDevice({
        stateOfCharge: stateOfChargeFixture({ percent: 70, observedAtMs: NOW_MS }),
      })],
      settings: objectiveRosterFor(buildSettings({ deadlineAtMs })),
      priceOptimizationEnabled: false,
    });
    const [staleBelowTarget] = buildDeferredObjectiveDiagnostics({
      nowMs: NOW_MS + HOUR_MS,
      devices: [buildDevice({
        stateOfCharge: stateOfChargeFixture({ percent: 40, observedAtMs: NOW_MS, unavailable: 'not_reported' }),
      })],
      settings: objectiveRosterFor(buildSettings({ deadlineAtMs })),
      priceOptimizationEnabled: false,
    });

    recorder.observe([satisfied!], NOW_MS, createEmptyActivePlans(), new Map());
    recorder.observe([staleBelowTarget!], NOW_MS + HOUR_MS, createEmptyActivePlans(), new Map());
    recorder.observe([], deadlineAtMs, createEmptyActivePlans(), new Map());
    recorder.flushIfDirty();

    const entry = saved()!.entries[0]!;
    expect(staleBelowTarget).toMatchObject({
      trajectory: { kind: 'unavailable', reasonCode: 'objective_price_feature_disabled' },
      reasonCode: 'objective_price_feature_disabled',
      currentValue: null,
    });
    expect(entry.outcome).toBe('met');
    expect(entry.metAtMs).toBe(NOW_MS);
    expect(entry.finalProgressValue).toBe(70);
  });

  it('marks a met EV objective as satisfied even when price planning is disabled', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [buildDevice({
        stateOfCharge: stateOfChargeFixture({ percent: 70, observedAtMs: NOW_MS }),
      })],
      settings: objectiveRosterFor(buildSettings({ targetPercent: 60 })),
      powerTracker: {},
      priceOptimizationEnabled: false,
    });

    expect(diagnostic).toMatchObject({
      objectiveKind: 'ev_soc',
      trajectory: { kind: 'resolved', status: 'satisfied' },
      reasonCode: 'energy_already_met',
      currentValue: 70,
      targetValue: 60,
      energyNeededKWh: 0,
    });
    expect(buildDeferredObjectiveDebugPayload(diagnostic!).expectedStepId).toBeNull();
  });

  it('reports no rescue permission for a met task', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [buildDevice({
        stateOfCharge: stateOfChargeFixture({ percent: 70, observedAtMs: NOW_MS }),
      })],
      settings: objectiveRosterFor(buildSettings({
        targetPercent: 60,
        rescue: {
          exemptFromBudget: 'always',
          limitLowerPriorityDevices: 'always',
          pauseLowerPriorityDevices: 'always',
        },
      })),
      powerTracker: {},
    });

    expect(diagnostic?.evaluation.completion.kind).toBe('target_reached');
    expect(diagnostic?.evaluation.permissions)
      .toEqual({ budgetExempt: false, limitLowerPriority: false, pauseLowerPriority: false });
    expect(buildDeferredObjectiveDebugPayload(diagnostic!)).toMatchObject({
      budgetExemptApplied: false,
      limitLowerPriorityApplied: false,
      pauseLowerPriorityApplied: false,
    });
  });

  it('marks a met EV objective as satisfied on a bare-connected charger (plugged_in)', () => {
    // Regression: a connected charger whose fresh SoC already meets the target
    // needs no resume — it must reach the satisfied path rather than any paused
    // verdict. `plugged_in` is a creditable session (`isEvSessionInactive`
    // classifies only `plugged_out` / `plugged_in_discharging`), so nothing
    // upstream may divert it.
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [buildDevice({
        evChargingState: 'plugged_in',
        stateOfCharge: stateOfChargeFixture({ percent: 70, observedAtMs: NOW_MS }),
      })],
      settings: objectiveRosterFor(buildSettings({ targetPercent: 60 })),
      powerTracker: {},
    });

    expect(diagnostic).toMatchObject({
      objectiveKind: 'ev_soc',
      trajectory: { kind: 'resolved', status: 'satisfied' },
      reasonCode: 'energy_already_met',
      currentValue: 70,
      targetValue: 60,
    });
  });

  it('marks a met EV objective as satisfied while waiting for tomorrow prices', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [buildDevice({
        stateOfCharge: stateOfChargeFixture({ percent: 70, observedAtMs: NOW_MS }),
      })],
      settings: objectiveRosterFor(buildSettings({
        deadlineLocalTime: '16:00',
        targetPercent: 60,
      })),
      powerTracker: {},
      dailyBudgetSnapshot: buildSnapshot({ includeTomorrow: false }),
    });

    expect(diagnostic).toMatchObject({
      objectiveKind: 'ev_soc',
      trajectory: { kind: 'resolved', status: 'satisfied' },
      reasonCode: 'energy_already_met',
      currentValue: 70,
      targetValue: 60,
      energyNeededKWh: 0,
      evaluation: { deadlineAtMs: Date.UTC(2026, 0, 2, 16, 0, 0) },
    });
  });

  it('marks a met temperature objective as satisfied when price planning is unavailable', () => {
    for (const priceParams of [
      { priceOptimizationEnabled: false, dailyBudgetSnapshot: buildSnapshot() },
      { priceOptimizationEnabled: true, dailyBudgetSnapshot: buildSnapshot({ includeTomorrow: false }) },
    ]) {
      const [diagnostic] = buildDeferredObjectiveDiagnostics({
        devices: [buildTemperatureDevice({ currentTemperature: 66 })],
        settings: objectiveRosterFor(buildTemperatureSettings({
          deadlineLocalTime: '16:00',
          targetTemperatureC: 65,
        })),
        powerTracker: {},
        ...priceParams,
      });

      expect(diagnostic).toMatchObject({
        objectiveKind: 'temperature',
        trajectory: { kind: 'resolved', status: 'satisfied' },
        reasonCode: 'energy_already_met',
        currentValue: 66,
        targetValue: 65,
        energyNeededKWh: 0,
      });
      expect(readDiagnosticPlan(diagnostic)?.status).toBe('satisfied');
      expect(diagnostic?.evaluation.planning.kind).toBe(priceParams.priceOptimizationEnabled ? 'allocated' : 'inactive');
      expect(buildDeferredObjectiveDebugPayload(diagnostic!).expectedStepId).toBeNull();
    }
  });

  it('returns from satisfied to tracking when progress falls below target before the deadline', () => {
    // Deadline at 22:00 keeps the 4 kWh / 1 kW EV plan on_track when progress
    // drops back below target, with the 1-hour deadline reserve untouched.
    const trackingSettings = objectiveRosterFor(buildSettings({
      targetPercent: 60,
      deadlineLocalTime: '22:00',
    }));
    const satisfied = buildDeferredObjectiveDiagnostics({
      devices: [buildDevice({
        stateOfCharge: stateOfChargeFixture({ percent: 70, observedAtMs: NOW_MS }),
      })],
      settings: trackingSettings,
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    })[0];
    const tracking = buildDeferredObjectiveDiagnostics({
      devices: [buildDevice({
        stateOfCharge: stateOfChargeFixture({ percent: 40, observedAtMs: NOW_MS }),
      })],
      settings: trackingSettings,
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    })[0];

    expect(satisfied).toMatchObject({
      trajectory: { kind: 'resolved', status: 'satisfied' },
      reasonCode: 'energy_already_met',
      energyNeededKWh: 0,
    });
    expect(tracking).toMatchObject({
      trajectory: { kind: 'resolved', status: 'on_track' },
      reasonCode: 'planned_with_margin',
      currentValue: 40,
      energyNeededKWh: 4,
    });
  });

  it('falls back to the bootstrap kWh-per-percent for EV SoC when no learned profile exists', () => {
    // Target = current + 2% so a bootstrap of 1.0 kWh/% yields a feasible 2 kWh
    // within the ~4h horizon of the default test deadline.
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({ targetPercent: 42 })),
      powerTracker: {},
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic).toMatchObject({
      // 2% remaining × 1.0 kWh/% bootstrap = 2 kWh; planner can schedule that
      // within the horizon and reports on_track. The crucial assertion is that
      // status is no longer `unknown` and the source is `bootstrap`.
      trajectory: { kind: 'resolved', status: 'on_track' },
      energyNeededKWh: 2,
      kWhPerUnitBanded: 1,
      kwhPerUnitSource: 'bootstrap',
      evRateRung: 'bootstrap',
      rateConfidence: null,
    });
  });

  it('uses the learned profile (not bootstrap) when kWh-per-percent is known', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({ targetPercent: 60 })),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic).toMatchObject({
      kWhPerUnitBanded: 0.2,
      kwhPerUnitSource: 'learned',
      // The level arrived on the charger device, so no car is known.
      evRateRung: 'charger',
      rateConfidence: 'medium',
    });
  });

  it('logs band-aware displayConfidence and the mean-based energy at plan time', () => {
    // The Cause #1 Step 2/3 validation gate needs the band-aware confidence and
    // the variance margin (`energyNeededKWh − energyExpectedKWh`) captured at
    // plan time — neither was in the debug payload before. A learned profile
    // populates both on the diagnostic.
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({ targetPercent: 60 })),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    const payload = buildDeferredObjectiveDebugPayload(diagnostic);
    expect(payload.event).toBe('deferred_objective_horizon_planned');
    // Band-aware confidence is surfaced distinctly from the global rateConfidence.
    expect(payload).toHaveProperty('displayConfidence', diagnostic.displayConfidence);
    // Mean-based estimate present so the margin is derivable from the payload.
    expect(payload).toHaveProperty('energyExpectedKWh', diagnostic.energyExpectedKWh ?? null);
    expect(typeof payload.energyExpectedKWh === 'number' || payload.energyExpectedKWh === null).toBe(true);
    // Which profile-ladder rung sized the EV rate, beside `kWhPerPercent`.
    expect(payload).toHaveProperty('evRateRung', 'charger');
  });

  it('surfaces rescue-permission mode and applied flags in the debug payload', () => {
    // Without these, a budget-capped `cannot_meet` cannot be told apart from one
    // where exempt-from-budget was configured but never reached/lifted the plan.
    // The configured mode (`*Mode`) and whether the producer engaged it
    // (`*Applied`) must both be visible at plan time.
    const [withoutRescue] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({ targetPercent: 60 })),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });
    expect(buildDeferredObjectiveDebugPayload(withoutRescue)).toMatchObject({
      rescueExemptMode: 'off',
      rescueLimitMode: 'off',
      budgetExemptApplied: false,
      limitLowerPriorityApplied: false,
    });

    const [withRescue] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(
        buildSettings({ targetPercent: 60, rescue: { exemptFromBudget: 'always' } }),
      ),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });
    // The configured mode is surfaced verbatim even when the plan stays
    // budget-capped — that combination is exactly the diagnosis signal.
    expect(buildDeferredObjectiveDebugPayload(withRescue).rescueExemptMode).toBe('always');
  });

  it('heats toward the target while a temperature task has no learned profile (bootstrap is EV-only)', () => {
    const heaterDevice = buildTemperatureDevice({ currentTemperature: 40 });
    const deadlineAtMs = resolveDeadlineAtMsFor('21:00');
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [heaterDevice],
      settings: {
        objectivesByDeviceId: {
          'heater-1': {
            enabled: true,
            kind: 'temperature',
            enforcement: 'soft',
            targetTemperatureC: 55,
            deadlineAtMs,
          },
        },
      },
      powerTracker: {},
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic).toMatchObject({
      trajectory: { kind: 'unavailable', reasonCode: 'objective_missing_capacity' },
      reasonCode: 'objective_missing_capacity',
      kwhPerUnitSource: null,
    });
    // Holding the device at its mode target would keep it from ever running, and
    // so from ever learning the rate. The task heats toward its own target on
    // free capacity, claiming nothing a plan would have to back.
    expect(diagnostic.evaluation.planning).toEqual({ kind: 'learning' });
    expect(applyDeferredObjectiveAdmission([diagnostic.evaluation], []).get('heater-1')).toEqual({
      kind: 'planned',
      budgetExempt: false,
      engageBoost: false,
      reservesStartupPower: false,
      deadlineFloorTargetC: 55,
    });
  });

  it('starts no learning run for a committed temperature task whose rate is gone', () => {
    // The rate's samples age out of their buffer; the task still holds settled
    // bookings. A learning run would heat through an interval the task released.
    const heaterDevice = buildTemperatureDevice({ currentTemperature: 40 });
    const deadlineAtMs = resolveDeadlineAtMsFor('21:00');
    const objective = {
      enabled: true, kind: 'temperature' as const, enforcement: 'soft' as const, targetTemperatureC: 55, deadlineAtMs,
    };
    const committedHours = [
      { startsAtMs: NOW_MS + 2 * HOUR_MS, endsAtMs: NOW_MS + 3 * HOUR_MS, plannedKWh: 1, plannedAdmissionPowerKw: 1 },
    ];
    const latest = {
      revision: 1,
      revisedAtMs: NOW_MS - HOUR_MS,
      computedFromPricesUpTo: deadlineAtMs,
      reason: 'flow_card' as const,
      hours: committedHours,
      energyNeededKWh: 1,
      planStatus: 'on_track' as const,
    };
    const activePlans: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        'heater-1': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'heater-1',
          deviceName: heaterDevice.name,
          objectiveKind: 'temperature',
          targetValue: 55,
          deadlineAtMs,
          startedAtMs: NOW_MS - HOUR_MS,
          pending: false,
          objectiveSignature: buildObjectiveSignature({
            objectiveKind: 'temperature', targetValue: 55, deadlineAtMs, enforcement: 'soft',
            progressDirection: 'increasing',
          }),
          commitment: { committedAtMs: NOW_MS - HOUR_MS, hours: committedHours },
          original: latest,
          latest,
        },
      },
    };
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [heaterDevice],
      settings: { objectivesByDeviceId: { 'heater-1': objective } },
      powerTracker: {},
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
      activePlans,
    });

    expect(diagnostic.reasonCode).toBe('objective_missing_capacity');
    // Unknown frozen reads retain the policy source-piece count in diagnostics.
    expect(diagnostic.horizonBucketCount).toBe(4);
    expect(diagnostic.evaluation.planning).toEqual({ kind: 'inactive' });
  });

  it('plans a thermostat-class thermal device without stepped controls via measuredPowerKw fallback', () => {
    // Regression for the Mill-/Adax-/Glamox-shaped Norwegian panel heater
    // class (PELS v2.9.0, 2026-05-23): the device reports class `thermostat`,
    // `onoff` + `target_temperature` + `measure_power`, no stepped controls
    // and no calibrated `planningPowerKw`. With a converged learned profile
    // and live measure_power, `resolveObjectiveSteps` previously returned `[]`
    // (EV-charger branch was the only fallback), so the diagnostic emitted
    // `objective_missing_charge_rate` and `activePlanRecorder` collapsed it
    // to user-visible `pendingReason: 'missing_capacity'` forever. With the
    // thermal fallback (measured → expected → power), the planner builds a
    // horizon plan from the live draw and the smart task can progress.
    const heater = withTemperatureDiscriminant(withBinaryDiscriminant(withFixtureResidualKw({
      control: fixtureControlPosture({ controllable: true }), available: true,
      id: 'heater-1',
      expectedPowerKw: 1, expectedPowerSource: 'default',
      name: 'Mill v2 Panel Heater',
      commandableNow: true,
      objectiveSessionInactive: false, waitingForCarAssociation: false,
      boostSupported: false,
      boostRequested: false,
      hasStandingDemand: true,
      surplusTracking: false,
      confirmedNotDrawing: false,
      targets: [{ id: 'target_temperature', value: 22, unit: 'C', min: 5, max: 30, step: 0.5 }],
      binaryControl: { on: true },
      controlCapabilityId: 'onoff' as const,
      isEvCharger: false,
      isBatteryOrSolar: false,
      // Class `thermostat`, resolved by device configuration.
      deviceType: 'temperature' as const,
      thermalDirection: 'heating',
      currentTemperature: 19,
      currentDrawKw: 1.5,
      // No `steppedLoadProfile`, no `planningPowerKw` — this is what the bug
      // depends on.
    }))) as MeteredPlanInputDevice & Pick<ObjectiveDeviceInput, 'thermalDirection'>;
    const deadlineAtMs = resolveDeadlineAtMsFor('21:00');
    const powerTracker: PowerTrackerState = {
      objectiveProfiles: {
        'heater-1': {
          updatedAtMs: NOW_MS,
          lastSample: { observedAtMs: NOW_MS, value: 19 },
          // Four accepted samples yield a medium-confidence estimate.
          kwhPerUnit: {
            sampleCount: 4,
            mean: 0.3004,
            m2: 0,
            min: 0.3004,
            max: 0.3004,
            confidence: 'medium',
            lastUpdatedMs: NOW_MS,
          },
          acceptedSamples: 4,
          rejectedSamples: 0,
        },
      },
    };
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [heater],
      settings: {
        objectivesByDeviceId: {
          'heater-1': {
            enabled: true,
            kind: 'temperature',
            enforcement: 'soft',
            targetTemperatureC: 22,
            deadlineAtMs,
          },
        },
      },
      powerTracker,
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    // Pre-fix this would have been `trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' }`,
    // `reasonCode: 'objective_missing_charge_rate'`, `horizonPlan: undefined`.
    expect(diagnostic).toBeDefined();
    expect(diagnostic!.reasonCode).not.toBe('objective_missing_charge_rate');
    expect(diagnostic!.reasonCode).not.toBe('objective_missing_capacity');
    // Energy needed = 3 °C × 0.3004 kWh/°C ≈ 0.9012 kWh (no σ, no buffer
    // contribution).
    expect(diagnostic!.energyNeededKWh).toBeCloseTo(0.9012, 3);
    expect(diagnostic!.kWhPerUnitBanded).toBeCloseTo(0.3004, 3);
    // Horizon plan was built — the fallback step plumbed through to the
    // bucket allocator. `expectedStepId` is the synthetic `charge`
    // step the producer emitted; consumers that previously short-circuited
    // on a `null` minimum step now have an actionable plan to render.
    expect(readDiagnosticPlan(diagnostic!)).toBeDefined();
    expect(readDiagnosticPlan(diagnostic)?.currentBucket?.expectedStepId).toBe('charge');
    // The closing assertion: an active-plan recorder fed this diagnostic
    // would now write a non-pending revision (the schedule is non-empty),
    // so `pendingReason: 'missing_capacity'` no longer pins the hero.
    expect(readDiagnosticPlan(diagnostic!)!.plannedBuckets.some((bucket) => bucket.plannedUsefulEnergyKWh > 0)).toBe(true);
  });

  it('thermal fallback skips zero/negative measuredPowerKw and uses expectedPowerKw when device is idle', () => {
    // A heater between heating cycles reports `measuredPowerKw: 0`; without
    // the `firstPositiveFinite` filter the fallback would publish a useless
    // 0 kW step. The producer must walk down the candidate list to
    // `expectedPowerKw` (load-setting / Homey Energy approximation) so the
    // horizon plan still builds.
    const heater = withTemperatureDiscriminant(withBinaryDiscriminant(withFixtureResidualKw({
      control: fixtureControlPosture({ controllable: true }), available: true, currentDrawKw: 0,
      id: 'heater-1',
      name: 'Idle Panel Heater',
      commandableNow: true,
      objectiveSessionInactive: false, waitingForCarAssociation: false,
      boostSupported: false,
      boostRequested: false,
      hasStandingDemand: true,
      surplusTracking: false,
      confirmedNotDrawing: false,
      targets: [{ id: 'target_temperature', value: 22, unit: 'C', min: 5, max: 30, step: 0.5 }],
      binaryControl: { on: false },
      controlCapabilityId: 'onoff' as const,
      isEvCharger: false,
      isBatteryOrSolar: false,
      // Class `thermostat`, resolved by device configuration.
      deviceType: 'temperature' as const,
      thermalDirection: 'heating',
      currentTemperature: 19,
      // Heater is currently idle — measured draw is zero.
      measuredPowerKw: 0,
      expectedPowerKw: 2.0, expectedPowerSource: 'default',
    }))) as MeteredPlanInputDevice & Pick<ObjectiveDeviceInput, 'thermalDirection'>;
    const deadlineAtMs = resolveDeadlineAtMsFor('21:00');
    const powerTracker: PowerTrackerState = {
      objectiveProfiles: {
        'heater-1': {
          updatedAtMs: NOW_MS,
          lastSample: { observedAtMs: NOW_MS, value: 19 },
          kwhPerUnit: {
            sampleCount: 4, mean: 0.3, m2: 0, min: 0.3, max: 0.3, confidence: 'medium', lastUpdatedMs: NOW_MS,
          },
          acceptedSamples: 4,
          rejectedSamples: 0,
        },
      },
    };
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [heater],
      settings: {
        objectivesByDeviceId: {
          'heater-1': {
            enabled: true,
            kind: 'temperature',
            enforcement: 'soft',
            targetTemperatureC: 22,
            deadlineAtMs,
          },
        },
      },
      powerTracker,
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic!.reasonCode).not.toBe('objective_missing_charge_rate');
    expect(readDiagnosticPlan(diagnostic!)).toBeDefined();
    expect(readDiagnosticPlan(diagnostic)?.currentBucket?.expectedStepId).toBe('charge');
  });

  // `objective_missing_charge_rate` is no longer reachable for a plain thermostat.
  // The thermal fallback used to require a positive `measuredPowerKw` /
  // `expectedPowerKw` / `powerKw`, and a device nobody had described failed that
  // test; the producer now ends its ladder on a positive default, so such a
  // device plans against 1 kW instead of stalling. That is the outcome the open
  // water-heater P1 asked for.
  //
  // An incomplete stepped projection still reaches the defensive gap path.
  // Frozen-serving coverage lives in
  // `test/integration/deferredObjectiveProjectionGapCommitment.test.ts`; restart
  // profile retention is covered by the real owner join in
  // `test/integration/appInitToPlanDeviceSteppedLadderGap.test.ts`.
  it('plans a thermostat with no declared power instead of reporting missing_charge_rate', () => {
    const heater = withTemperatureDiscriminant(withBinaryDiscriminant(withFixtureResidualKw({
      control: fixtureControlPosture({ controllable: true }), available: true, currentDrawKw: 0,
      id: 'heater-1',
      expectedPowerKw: 1, expectedPowerSource: 'default',
      name: 'Powerless Thermostat',
      commandableNow: true,
      objectiveSessionInactive: false, waitingForCarAssociation: false,
      boostSupported: false,
      boostRequested: false,
      hasStandingDemand: true,
      surplusTracking: false,
      confirmedNotDrawing: false,
      targets: [{ id: 'target_temperature', value: 22, unit: 'C', min: 5, max: 30, step: 0.5 }],
      binaryControl: { on: false },
      controlCapabilityId: 'onoff' as const,
      isEvCharger: false,
      isBatteryOrSolar: false,
      // Class `thermostat`, resolved by device configuration.
      deviceType: 'temperature' as const,
      thermalDirection: 'heating',
      currentTemperature: 19,
      // No power fields populated at all.
    }))) as MeteredPlanInputDevice & Pick<ObjectiveDeviceInput, 'thermalDirection'>;
    const deadlineAtMs = resolveDeadlineAtMsFor('21:00');
    const powerTracker: PowerTrackerState = {
      objectiveProfiles: {
        'heater-1': {
          updatedAtMs: NOW_MS,
          lastSample: { observedAtMs: NOW_MS, value: 19 },
          kwhPerUnit: {
            sampleCount: 4, mean: 0.3, m2: 0, min: 0.3, max: 0.3, confidence: 'medium', lastUpdatedMs: NOW_MS,
          },
          acceptedSamples: 4,
          rejectedSamples: 0,
        },
      },
    };
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [heater],
      settings: {
        objectivesByDeviceId: {
          'heater-1': {
            enabled: true,
            kind: 'temperature',
            enforcement: 'soft',
            targetTemperatureC: 22,
            deadlineAtMs,
          },
        },
      },
      powerTracker,
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic!.reasonCode).not.toBe('objective_missing_charge_rate');
    expect(readDiagnosticPlan(diagnostic)?.currentBucket?.expectedStepId).toBe('charge');
  });

  it('reports the step-ladder gap for a stepped-configured device with no live profile', () => {
    // Keyed on the producer's resolved gap bit, not on the power figure and not
    // on the `controlModel` tag. The power figure was only ever a proxy and it
    // stopped working as one the moment `expectedPowerKw` became a guaranteed
    // positive number; the tag was a producer-side fact this layer reconstructed.
    // `controlModel` is deliberately ABSENT from this fixture so the case fails if
    // the consumer ever goes back to inferring the gap from it.
    const tank = withTemperatureDiscriminant(withBinaryDiscriminant(withFixtureResidualKw({
      control: fixtureControlPosture({ controllable: true }), available: true, currentDrawKw: 0,
      id: 'heater-1',
      expectedPowerKw: 1, expectedPowerSource: 'default',
      name: 'Water heater with no live ladder',
      commandableNow: true,
      objectiveSessionInactive: false, waitingForCarAssociation: false,
      boostSupported: false,
      boostRequested: false,
      hasStandingDemand: true,
      surplusTracking: false,
      confirmedNotDrawing: false,
      targets: [{ id: 'target_temperature', value: 22, unit: 'C', min: 5, max: 30, step: 0.5 }],
      binaryControl: { on: false },
      controlCapabilityId: 'onoff' as const,
      isEvCharger: false,
      isBatteryOrSolar: false,
      // Class `thermostat`, resolved by device configuration.
      deviceType: 'temperature' as const,
      thermalDirection: 'heating',
      steppedLadderMissing: true as const,
      currentTemperature: 19,
      // No `steppedLoadProfile`: configured stepped, but the ladder is missing —
      // which is what the producer stamped `steppedLadderMissing` for.
    }))) as MeteredPlanInputDevice & Pick<ObjectiveDeviceInput, 'thermalDirection'>;
    const deadlineAtMs = resolveDeadlineAtMsFor('21:00');
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [tank],
      settings: {
        objectivesByDeviceId: {
          'heater-1': {
            enabled: true,
            kind: 'temperature',
            enforcement: 'soft',
            targetTemperatureC: 22,
            deadlineAtMs,
          },
        },
      },
      powerTracker: {
        objectiveProfiles: {
          'heater-1': {
            updatedAtMs: NOW_MS,
            lastSample: { observedAtMs: NOW_MS, value: 19 },
            kwhPerUnit: {
              sampleCount: 4, mean: 0.3, m2: 0, min: 0.3, max: 0.3, confidence: 'medium', lastUpdatedMs: NOW_MS,
            },
            acceptedSamples: 4,
            rejectedSamples: 0,
          },
        },
      },
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic).toMatchObject({
      trajectory: { kind: 'unavailable', reasonCode: 'objective_missing_charge_rate' },
      reasonCode: 'objective_missing_charge_rate',
    });
  });

  it('marks a met objective as satisfied without requiring a charger rate', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      devices: [buildDevice({
        stateOfCharge: stateOfChargeFixture({ percent: 70, observedAtMs: NOW_MS }),
        steppedLoadProfile: undefined,
      })],
      settings: objectiveRosterFor(buildSettings({ targetPercent: 60 })),
      powerTracker: {},
    });

    expect(diagnostic).toMatchObject({
      trajectory: { kind: 'resolved', status: 'satisfied' },
      reasonCode: 'energy_already_met',
      energyNeededKWh: 0,
    });
    expect(buildDeferredObjectiveDebugPayload(diagnostic!).expectedStepId).toBeNull();
  });

  it('arms a 1-hour reserve and reports on_track when energy fits before it', () => {
    // 4 kWh needed at 1 kW = 4 charging hours; 5-hour horizon (17:00 → 22:00)
    // leaves the final hour (21:00 → 22:00) as reserve. The plan lands in
    // the four primary hours, so the reserve stays untouched.
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({ deadlineLocalTime: '22:00' })),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic).toMatchObject({
      trajectory: { kind: 'resolved', status: 'on_track' },
      reasonCode: 'planned_with_margin',
    });
    expect(readDiagnosticPlan(diagnostic)?.usesDeadlineReserve).toBe(false);
    expect(readDiagnosticPlan(diagnostic)?.deadlineMarginMs).toBe(HOUR_MS);
  });

  it('flips to at_risk when the plan has to allocate into the reserve hour', () => {
    // 4 kWh need at 1 kW with a 4-hour horizon (17:00 → 21:00): three primary
    // hours can carry 3 kWh, so the final hour (the reserve) must absorb the
    // remaining 1 kWh. That dip is exactly what at_risk should announce.
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({ deadlineLocalTime: '21:00' })),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic).toMatchObject({
      trajectory: { kind: 'resolved', status: 'at_risk' },
      reasonCode: 'planned_using_deadline_reserve',
    });
    expect(readDiagnosticPlan(diagnostic)?.usesDeadlineReserve).toBe(true);
    expect(readDiagnosticPlan(diagnostic)?.plannedUsefulEnergyKWh).toBeCloseTo(4);
    // Every earlier hour is fully booked at planning power: 3 hours × 1 kW.
    const reserveAllocated = sumReserveAllocation(readDiagnosticPlan(diagnostic)?.plannedBuckets ?? []);
    expect(reserveAllocated).toBeCloseTo(1);
  });

  it('reports at_risk (feasible_above_floor) when the floor misses but climbing fits', () => {
    // 4 kWh need with only a 3-hour horizon: at the guaranteed floor (low = 1 kW)
    // every hour — including the reserve hour at 19:00 → 20:00 — is fully booked
    // and 1 kWh stays unplanned. But this device can climb to high (2 kW), which
    // would fit the full 4 kWh, so the verdict is at_risk, not a flat cannot_meet
    // false negative. The floor commitment still leaves 1 kWh unplanned.
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({ deadlineLocalTime: '20:00' })),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic).toMatchObject({
      trajectory: { kind: 'resolved', status: 'at_risk' },
      reasonCode: 'feasible_above_floor',
    });
    expect(readDiagnosticPlan(diagnostic)?.unplannedUsefulEnergyKWh).toBeCloseTo(1);
  });

  it('treats deadlines closer than the reserve window as fully inside the reserve', () => {
    // 30-minute horizon: reserve (1 h) is longer than time-to-deadline, so
    // every available minute is reserve. Any allocation flips at_risk; the
    // planner does not degrade to on_track just because no primary window
    // exists. 0.2 kWh fits in 0.5 h of reserve at 1 kW.
    const deadlineAtMs = NOW_MS + HOUR_MS / 2;
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      settings: objectiveRosterFor(buildSettings({
        deadlineAtMs,
        targetPercent: 41,
      })),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });

    expect(diagnostic).toMatchObject({
      trajectory: { kind: 'resolved', status: 'at_risk' },
      reasonCode: 'planned_using_deadline_reserve',
    });
    expect(readDiagnosticPlan(diagnostic)?.usesDeadlineReserve).toBe(true);
  });

  // ---------- Concurrent fully-reserved task headroom split (Slice 2 sibling) ----------
  // Two priority-1 fully-reserved smart tasks must not both promote their
  // committed floor to the same reserved-headroom forecast — they would
  // double-book the reserved slot in diagnostic verdicts. The producer splits
  // the headroom equally across the eligible-task count so two competing tasks
  // each see their fair fraction. These tests pin the verdict, not the
  // physical power delivery (the capacity guard handles the hard cap).
  describe('concurrent fully-reserved tasks consume capacity in deterministic priority order', () => {
    // Reusable shape: two EV-style devices, each needing 6 kWh in 4h. The min
    // step is 1 kW (4 kWh max → 2 kWh short on the floor) and the climbed step
    // (high = 2 kW × 4h = 8 kWh) fits. With promotion to `high` (2 kW), the
    // full 6 kWh lands inside the primary window plus reserve so the verdict
    // is `on_track`. Without promotion the floor is short and the climbed-band
    // probe softens to `at_risk: feasible_above_floor`.
    //
    // The horizon spans 5 hours (one deadline-reserve hour included). hardCap
    // = 5 kW with zero uncontrolled background gives 5 kW of reserved
    // headroom; the two-step EV ladder tops out at 2 kW, so a single fully-
    // reserved task always promotes to `high`. Splitting that 5 kW between
    // two competing tasks (2.5 kW each) still fits `high` (2 kW), so to make
    // the split observable we use a three-step ladder with a `top = 3 kW`
    // entry: 5 kW solo → promotes to top (3 kW × 4 = 12 kWh fits), 2.5 kW
    // split → top (3 kW) doesn't fit, only `mid` (2 kW) does, which still
    // delivers 8 kWh ≥ 6 kWh need → on_track. We need the split to actually
    // *fail* to promote past the floor for the verdict to flip, so we shrink
    // the hardCap so the split share falls below even `mid`.
    //
    // Final math: hardCap = 3 kW. Solo: reserved = 3 kW → promotes to `top`
    // (3 kW × 4 = 12 kWh; need 6 kWh) → on_track. Split=2: reserved = 1.5 kW
    // each → neither `mid` (2 kW) nor `top` (3 kW) fits → stays at min (1 kW)
    // → floor places 4 kWh, 2 kWh short → climbed probe (top 3 kW × 4 =
    // 12 kWh) fits → at_risk: feasible_above_floor.
    const HARDCAP_KW = 3;
    const NEED_KWH_TO_REACH = 6;
    const buildPromotableDevice = (id: string): MeteredPlanInputDevice & Pick<ObjectiveDeviceInput, 'thermalDirection'> => withMaterializedEvPlugState(withFixtureResidualKw({ expectedPowerKw: 1, expectedPowerSource: 'default', currentDrawKw: 0,
      surplusTracking: false,
      id,
      name: id,
      targets: [],
      binaryControl: { on: false },
      isEvCharger: true,
      isBatteryOrSolar: false,
      deviceType: 'onoff' as const,
      controlCapabilityId: 'evcharger_charging',
      evChargingState: 'plugged_in_paused',
      priority: 1,
      stateOfCharge: stateOfChargeFixture({ percent: 40, observedAtMs: NOW_MS }),
      steppedLoadProfile: {
        steps: [
          { id: 'off', planningPowerW: 0, expectedPowerKw: 1 },
          { id: 'min', planningPowerW: 1000 },
          { id: 'mid', planningPowerW: 2000 },
          { id: 'top', planningPowerW: 3000 },
        ],
      },
      control: fixtureControlPosture({ controllable: true }),
      available: true,
      thermalDirection: 'heating',
    })) as MeteredPlanInputDevice & Pick<ObjectiveDeviceInput, 'thermalDirection'>;

    // Target = current + 30%, profile rate = 0.2 kWh/% → 30 × 0.2 = 6 kWh.
    const buildPromotableSettings = (
      deviceId: string,
      rescue?: Record<string, 'always' | 'at_risk'>,
    ) => ({
      [deviceId]: {
        enabled: true,
        kind: 'ev_soc' as const,
        enforcement: 'soft' as const,
        targetPercent: 40 + (NEED_KWH_TO_REACH / 0.2),
        deadlineAtMs: resolveDeadlineAtMsFor('22:00'), // NOW_MS = 17:00 → 5h horizon (4h primary + 1h reserve).
        ...(rescue ? { rescue } : {}),
      },
    });

    const buildPromotableTracker = (deviceIds: string[]): PowerTrackerState => ({
      objectiveProfiles: Object.fromEntries(deviceIds.map((id) => [id, {
        updatedAtMs: NOW_MS,
        lastSample: { observedAtMs: NOW_MS, value: 40 },
        kwhPerUnit: {
          sampleCount: 4,
          mean: 0.2,
          m2: 0,
          min: 0.2,
          max: 0.2,
          confidence: 'medium',
          lastUpdatedMs: NOW_MS,
        },
        acceptedSamples: 4,
        rejectedSamples: 0,
      }])),
    });

    const fullyReservedRescue = {
      exemptFromBudget: 'always' as const,
      limitLowerPriorityDevices: 'always' as const,
    };

    // The default `allowedCumKWh` ramps by 1 kWh per bucket, which caps the
    // non-exempt floor allocation at 1 kWh/h regardless of the step. To
    // observe the headroom-split effect on the climbed-band verdict for the
    // *no-rescue* control, the per-bucket budget must not be the binding
    // constraint. The exempt rebuild lifts caps for the rescued task; this
    // generous schedule keeps the no-rescue task's per-bucket cap large too.
    const generousAllowedCumKWh = Array.from({ length: 24 }, (_, index) => (index + 1) * 100);

    it('a single priority-1 fully-reserved task promotes to the top step using the full reserved headroom', () => {
      // Solo control: full 3 kW headroom available → promotes to `top` (3 kW)
      // → 3 kW × 4 h primary = 12 kWh fits 6 kWh need → on_track.
      const [diagnostic] = buildDeferredObjectiveDiagnostics({
        devices: [buildPromotableDevice('ev-1')],
        settings: objectiveRosterFor({
          objectivesByDeviceId: {
            ...buildPromotableSettings('ev-1', fullyReservedRescue),
          },
        }),
        powerTracker: buildPromotableTracker(['ev-1']),
        dailyBudgetSnapshot: buildSnapshot({
          prices: Array.from({ length: 24 }, () => 5),
          allowedCumKWh: generousAllowedCumKWh,
          plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
        }),
        powerLimits: capacityOnlyPowerLimits(HARDCAP_KW),
      });
      expect(diagnostic).toMatchObject({
        trajectory: { kind: 'resolved', status: 'on_track' },
      });
    });

    it('reserves a plain higher device at its maximum step and promotes into the residual', () => {
      // A 3 kW device above the task cannot be displaced. With a 5 kW
      // sustainable rate, the lower task can commit its 2 kW middle step, not
      // its 3 kW top step or the old 1 kW floor.
      const higherDevice = { ...buildPromotableDevice('higher-device'), priority: 1 };
      const belowTop = { ...buildPromotableDevice('ev-1'), priority: 2 };
      const [diagnostic] = buildDeferredObjectiveDiagnostics({
        devices: [higherDevice, belowTop],
        settings: objectiveRosterFor({
          objectivesByDeviceId: {
            ...buildPromotableSettings('ev-1', fullyReservedRescue),
          },
        }),
        powerTracker: buildPromotableTracker(['ev-1']),
        dailyBudgetSnapshot: buildSnapshot({
          prices: Array.from({ length: 24 }, () => 5),
          allowedCumKWh: generousAllowedCumKWh,
          plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
        }),
        powerLimits: capacityOnlyPowerLimits(5),
      });
      expect(diagnostic.evaluation.permissions.limitLowerPriority).toBe(true);
      expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBe('on_track');
      expect(readDiagnosticPlan(diagnostic)?.plannedBuckets
        .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
        .every((bucket) => bucket.plannedAdmissionPowerKw === 2)).toBe(true);
    });

    describe('a plain device above the task', () => {
      // A relay with no ladder. Its one rung plans at the live draw while it is
      // drawing, but it can still rise to its expected power.
      const buildPlainHigherDevice = (
        currentDrawKw: number,
        control: { controllable: boolean },
      ): MeteredPlanInputDevice & Pick<ObjectiveDeviceInput, 'thermalDirection'> => withBinaryDiscriminant(
        withFixtureResidualKw({
          id: 'higher-device', name: 'higher-device', available: true, priority: 1,
          currentDrawKw, expectedPowerKw: 3, expectedPowerSource: 'default',
          targets: [], binaryControl: { on: true }, binaryCapabilityId: 'onoff',
          isEvCharger: false, isBatteryOrSolar: false, surplusTracking: false,
          deviceType: 'onoff' as const,
          control: fixtureControlPosture(control),
          thermalDirection: 'heating',
        }),
      ) as unknown as MeteredPlanInputDevice & Pick<ObjectiveDeviceInput, 'thermalDirection'>;
      const lowerTaskAdmissionPowers = (higherDevice: ReturnType<typeof buildPlainHigherDevice>) => {
        const diagnostic = buildDeferredObjectiveDiagnostics({
          devices: [higherDevice, { ...buildPromotableDevice('ev-1'), priority: 2 }],
          settings: objectiveRosterFor({
            objectivesByDeviceId: { ...buildPromotableSettings('ev-1', fullyReservedRescue) },
          }),
          powerTracker: buildPromotableTracker(['ev-1']),
          dailyBudgetSnapshot: buildSnapshot({
            prices: Array.from({ length: 24 }, () => 5),
            allowedCumKWh: generousAllowedCumKWh,
            plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
          }),
          powerLimits: capacityOnlyPowerLimits(5),
        }).find((entry) => entry.deviceId === 'ev-1');
        return new Set(readDiagnosticPlan(diagnostic)?.plannedBuckets
          .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
          .map((bucket) => bucket.plannedAdmissionPowerKw));
      };

      it('reserves its expected power while it modulates below it', () => {
        // Drawing 0.5 kW of its 3 kW: the lower task keeps 2 kW, not 4.5 kW.
        expect(lowerTaskAdmissionPowers(buildPlainHigherDevice(0.5, { controllable: true }))).toEqual(new Set([2]));
      });

      it('reserves nothing for a device with Power limit off, whose draw is background', () => {
        // Drawing its full 3 kW, which the background forecast already holds.
        expect(lowerTaskAdmissionPowers(buildPlainHigherDevice(3, { controllable: false }))).toEqual(new Set([3]));
      });
    });

    it('reserves an inactive higher task at its maximum step, not also at its settled bookings', () => {
      // ev-1's car is unplugged, so its task no longer governs the charger, but
      // its settled 1 kW bookings survive. ev-2 holds 3 kW for the charger in
      // every hour, not 4 kW in the hours ev-1 booked.
      const deadlineAtMs = resolveDeadlineAtMsFor('22:00');
      const diagnostics = buildDeferredObjectiveDiagnostics({
        devices: [{ ...buildPromotableDevice('ev-1'), objectiveSessionInactive: true }, buildPromotableDevice('ev-2')],
        settings: objectiveRosterFor({
          objectivesByDeviceId: {
            ...buildPromotableSettings('ev-1', fullyReservedRescue),
            ...buildPromotableSettings('ev-2', fullyReservedRescue),
          },
        }),
        powerTracker: buildPromotableTracker(['ev-1', 'ev-2']),
        dailyBudgetSnapshot: buildSnapshot({
          prices: Array.from({ length: 24 }, () => 5),
          allowedCumKWh: generousAllowedCumKWh,
          plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
        }),
        powerLimits: capacityOnlyPowerLimits(5),
        activePlans: buildCommittedHigherTaskPlans(deadlineAtMs, 5),
      });
      const ev2 = diagnostics.find((diagnostic) => diagnostic.deviceId === 'ev-2');
      expect(new Set(readDiagnosticPlan(ev2)?.plannedBuckets
        .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
        .map((bucket) => bucket.plannedAdmissionPowerKw))).toEqual(new Set([2]));
    });

    // A task at its target still governs its device until the deadline and holds it
    // off in every hour it did not book, and it books none (owner ruling 2026-10-17).
    // Its device reaches the task below as those bookings: nothing.
    it('reserves nothing for a higher task that has reached its target', () => {
      const higher = buildTemperatureDevice({
        priority: 1,
        currentTemperature: 45,
        expectedPowerKw: 1,
        steppedLoadProfile: { steps: [
          { id: 'Low', planningPowerW: 1250 },
          { id: 'Medium', planningPowerW: 1750 },
          { id: 'Max', planningPowerW: 3000 },
        ] },
      });
      const lower = { ...buildPromotableDevice('ev-1'), priority: 2 };
      const diagnostics = buildPairDiagnostics({
        devices: [higher, lower],
        settings: objectiveRosterFor({
          objectivesByDeviceId: {
            'heater-1': {
              enabled: true, kind: 'temperature', enforcement: 'soft',
              targetTemperatureC: 45, deadlineAtMs: resolveDeadlineAtMsFor('22:00'),
            },
            ...buildPromotableSettings('ev-1', fullyReservedRescue),
          },
        }),
        powerTracker: buildPromotableTracker(['ev-1']),
        dailyBudgetSnapshot: buildSnapshot({
          prices: Array.from({ length: 24 }, () => 5),
          allowedCumKWh: generousAllowedCumKWh,
          plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
        }),
        powerLimits: capacityOnlyPowerLimits(5),
      });
      const lowerDiagnostic = diagnostics.find((diagnostic) => diagnostic.deviceId === 'ev-1');
      expect(lowerDiagnostic && resolvedTrajectoryStatus(lowerDiagnostic)).toBe('on_track');
      expect(new Set(readDiagnosticPlan(lowerDiagnostic)?.plannedBuckets
        .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
        .map((bucket) => bucket.plannedAdmissionPowerKw))).toEqual(new Set([3]));
    });

    it('normalizes equal base priorities by device id without double-booking an hour', () => {
      const diagnostics = buildPairDiagnostics({
        devices: [
          buildPromotableDevice('ev-1'),
          buildPromotableDevice('ev-2'),
        ],
        settings: objectiveRosterFor({
          objectivesByDeviceId: {
            ...buildPromotableSettings('ev-1', fullyReservedRescue),
            ...buildPromotableSettings('ev-2', fullyReservedRescue),
          },
        }),
        powerTracker: buildPromotableTracker(['ev-1', 'ev-2']),
        dailyBudgetSnapshot: buildSnapshot({
          prices: Array.from({ length: 24 }, () => 5),
          allowedCumKWh: generousAllowedCumKWh,
          plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
        }),
        powerLimits: capacityOnlyPowerLimits(HARDCAP_KW),
      });
      expect(diagnostics).toHaveLength(2);
      const byDevice = new Map(diagnostics.map((diagnostic) => [diagnostic.deviceId, diagnostic]));
      expect(resolvedTrajectoryStatus(byDevice.get('ev-1')!)).toBe('on_track');
      // ev-2 is promoted as well (its only higher rank, ev-1, is booked) and takes
      // the hours ev-1 left at the top rung.
      expect(byDevice.get('ev-2')).toMatchObject({
        trajectory: { kind: 'resolved', status: 'on_track' },
      });
      const firstHours = new Set(readDiagnosticPlan(byDevice.get('ev-1'))?.plannedBuckets
        .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
        .map((bucket) => Math.floor(bucket.startMs / HOUR_MS) * HOUR_MS));
      const secondHours = readDiagnosticPlan(byDevice.get('ev-2'))?.plannedBuckets
        .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
        .map((bucket) => Math.floor(bucket.startMs / HOUR_MS) * HOUR_MS) ?? [];
      expect(secondHours.every((hour) => !firstHours.has(hour))).toBe(true);
    });

    it('promotes a lowest-ranked task without rescue permissions within the room the higher task leaves', () => {
      // ev-1 holds both rescue permissions, so it promotes without reserving
      // room for ev-2 below it → on_track. ev-2 has no rescue permissions but
      // nothing ranks below it, so its lower-ranked load is known (none) and it
      // promotes within the room ev-1's booking leaves.
      const diagnostics = buildPairDiagnostics({
        devices: [
          buildPromotableDevice('ev-1'),
          buildPromotableDevice('ev-2'),
        ],
        settings: objectiveRosterFor({
          objectivesByDeviceId: {
            ...buildPromotableSettings('ev-1', fullyReservedRescue),
            ...buildPromotableSettings('ev-2'),
          },
        }),
        powerTracker: buildPromotableTracker(['ev-1', 'ev-2']),
        dailyBudgetSnapshot: buildSnapshot({
          prices: Array.from({ length: 24 }, () => 5),
          allowedCumKWh: generousAllowedCumKWh,
          plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
        }),
        powerLimits: capacityOnlyPowerLimits(HARDCAP_KW),
      });
      const byDevice = new Map(diagnostics.map((d) => [d.deviceId, d]));
      expect(byDevice.get('ev-1')).toMatchObject({ trajectory: { kind: 'resolved', status: 'on_track' } });
      expect(byDevice.get('ev-2')).toMatchObject({ trajectory: { kind: 'resolved', status: 'on_track' } });
    });

    const buildCommittedHigherTaskPlans = (deadlineAtMs: number, limitKw = HARDCAP_KW): DeferredObjectiveActivePlansV2 => {
      // Schedule the higher task first with only 1 kW free. This gives it a real
      // current-generation signature so the lower task gets the next turn.
      const recorder = new DeferredObjectiveActivePlanRecorder({ load: createEmptyActivePlans, save: () => undefined });
      const diagnostics = buildDeferredObjectiveDiagnostics({
        devices: [buildPromotableDevice('ev-1')],
        settings: objectiveRosterFor({ objectivesByDeviceId: buildPromotableSettings('ev-1', fullyReservedRescue) }),
        powerTracker: buildPromotableTracker(['ev-1']),
        dailyBudgetSnapshot: buildSnapshot({
          prices: Array.from({ length: 24 }, () => 5),
          allowedCumKWh: generousAllowedCumKWh,
          plannedUncontrolledKWh: Array.from({ length: 24 }, () => limitKw - 1),
        }),
        powerLimits: capacityOnlyPowerLimits(limitKw),
      });
      recorder.observe(diagnostics, NOW_MS);
      const plans = recorder.getPlanningSnapshot();
      const higher = plans.plansByDeviceId['ev-1'];
      expect(higher?.deadlineAtMs).toBe(deadlineAtMs);
      expect(higher?.latest?.hours.map((hour) => hour.plannedKWh)).toEqual([1, 1, 1, 1, 1]);
      return plans;
    };

    it('promotes a lower rank whose every higher rank is booked, to the rung the residual admits', () => {
      const deadlineAtMs = resolveDeadlineAtMsFor('22:00');
      const activePlans = buildCommittedHigherTaskPlans(deadlineAtMs);
      const diagnostics = buildDeferredObjectiveDiagnostics({
        devices: [
          buildPromotableDevice('ev-1'),
          buildPromotableDevice('ev-2'),
        ],
        settings: objectiveRosterFor({
          objectivesByDeviceId: {
            ...buildPromotableSettings('ev-1', fullyReservedRescue),
            ...buildPromotableSettings('ev-2', fullyReservedRescue),
          },
        }),
        powerTracker: buildPromotableTracker(['ev-1', 'ev-2']),
        dailyBudgetSnapshot: buildSnapshot({
          prices: Array.from({ length: 24 }, () => 5),
          allowedCumKWh: generousAllowedCumKWh,
          plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
        }),
        powerLimits: capacityOnlyPowerLimits(HARDCAP_KW),
        activePlans,
      });
      expect(diagnostics).toHaveLength(2);
      const byDevice = new Map(diagnostics.map((d) => [d.deviceId, d]));
      // The only device above ev-2 is ev-1, a smart-task device, so everything
      // ev-2 cannot displace is in its forecast as ev-1's bookings: 1 kW of the
      // 3 kW cap every hour. ev-2 books at the `mid` rung that the remaining 2 kW
      // admits, and 2 kW over the four primary hours covers its 6 kWh. Under the
      // former top-priority-only rule it stayed on its 1 kW floor and read `at_risk`.
      expect(byDevice.get('ev-2')).toMatchObject({
        trajectory: { kind: 'resolved', status: 'on_track' },
      });
      expect(readDiagnosticPlan(byDevice.get('ev-1'))?.currentBucket?.expectedStepId).toBe('min');
      expect(readDiagnosticPlan(byDevice.get('ev-2'))?.plannedBuckets
        .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
        .every((bucket) => bucket.plannedAdmissionPowerKw === 2)).toBe(true);
    });

    it('reserves nothing for a task above that confirmed non-delivery', () => {
      // ev-1 still holds a commitment, but delivery evidence confirms its device
      // is not taking power, so its bookings are suppressed. Until it draws
      // again it needs no room: ev-2 takes the whole 5 kW limit at its 3 kW top
      // step instead of reserving ev-1's 3 kW maximum.
      const deadlineAtMs = resolveDeadlineAtMsFor('22:00');
      const diagnostics = buildDeferredObjectiveDiagnostics({
        devices: [buildPromotableDevice('ev-1'), buildPromotableDevice('ev-2')],
        settings: objectiveRosterFor({
          objectivesByDeviceId: {
            ...buildPromotableSettings('ev-1', fullyReservedRescue),
            ...buildPromotableSettings('ev-2', fullyReservedRescue),
          },
        }),
        powerTracker: buildPromotableTracker(['ev-1', 'ev-2']),
        dailyBudgetSnapshot: buildSnapshot({
          prices: Array.from({ length: 24 }, () => 5),
          allowedCumKWh: generousAllowedCumKWh,
          plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
        }),
        powerLimits: capacityOnlyPowerLimits(5),
        activePlans: buildCommittedHigherTaskPlans(deadlineAtMs, 5),
        hasObservedTask: () => false,
        isReservationSuppressed: (deviceId) => deviceId === 'ev-1',
      });
      const ev2 = diagnostics.find((diagnostic) => diagnostic.deviceId === 'ev-2');
      expect(ev2 && resolvedTrajectoryStatus(ev2)).toBe('on_track');
      expect(readDiagnosticPlan(ev2)?.plannedBuckets
        .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
        .every((bucket) => bucket.plannedAdmissionPowerKw === 3)).toBe(true);
    });

    // Regression, prod 2026-09-23/24: a water heater parked at its target kept
    // booking the rest of its task into each coming hour, and every hour it
    // booked reserved its step power against the EV task behind it. The EV was
    // handed nothing for 22:00–02:00 with ~6 kW measured free and missed its
    // deadline. A device its own controller has parked is not drawing that
    // energy, so the task holds no power for it.
    describe('a higher task stalled at its target', () => {
      const buildTwoTaskParams = (deadlineAtMs: number) => ({
        hasSolarProduction: false,
        nowMs: NOW_MS,
        timeZone: 'UTC',
        devices: [
          buildPromotableDevice('ev-1'),
          buildPromotableDevice('ev-2'),
        ],
        settings: objectiveRosterFor({
          objectivesByDeviceId: {
            ...buildPromotableSettings('ev-1', fullyReservedRescue),
            ...buildPromotableSettings('ev-2', fullyReservedRescue),
          },
        }),
        powerTracker: buildPromotableTracker(['ev-1', 'ev-2']),
        dailyBudgetSnapshot: buildSnapshot({
          prices: Array.from({ length: 24 }, () => 5),
          allowedCumKWh: generousAllowedCumKWh,
          plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
        }),
        priceOptimizationEnabled: true,
        powerLimits: capacityOnlyPowerLimits(HARDCAP_KW),
        activePlans: buildCommittedHigherTaskPlans(deadlineAtMs),
      });
      const parkedAtTarget = (deviceId: string) => (deviceId === 'ev-1'
        ? {
          classification: 'near_target_idle' as const,
          classifiedAgainstTargetValue: 40 + (NEED_KWH_TO_REACH / 0.2),
          temperatureGapC: 0,
        }
        : undefined);
      const lowerTaskBookedHourCount = (diagnostics: DeferredObjectiveDiagnostic[]) => (
        readDiagnosticPlan(diagnostics.find((diagnostic) => diagnostic.deviceId === 'ev-2'))?.plannedBuckets
          .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0).length ?? 0
      );

      it('does not release EV reservations from thermostat evidence', () => {
        // A 1.5 kW cap: ev-1 books its 1 kW min rung into every hour, which
        // leaves 0.5 kW, so while it holds that power ev-2's 1 kW rung fits nowhere.
        const deadlineAtMs = resolveDeadlineAtMsFor('22:00');
        const params = { ...buildTwoTaskParams(deadlineAtMs), powerLimits: capacityOnlyPowerLimits(1.5) };
        // Premise: a committed higher task that is still running squeezes ev-2 out.
        expect(lowerTaskBookedHourCount(buildDeferredObjectiveDiagnostics(params))).toBe(0);
        expect(lowerTaskBookedHourCount(buildDeferredObjectiveDiagnostics({
          ...params,
          getStallClassification: parkedAtTarget,
        }))).toBe(0);
      });

      it('keeps an EV task unmet in both lanes despite thermostat evidence', () => {
        // The EV has only 5 kWh booked for a 6 kWh need. Thermal evidence cannot complete it.
        const deadlineAtMs = resolveDeadlineAtMsFor('22:00');
        const params = { ...buildTwoTaskParams(deadlineAtMs), getStallClassification: parkedAtTarget };
        const higherTask = (diagnostics: DeferredObjectiveDiagnostic[]) => diagnostics
          .find((diagnostic) => diagnostic.deviceId === 'ev-1');
        expect(resolvedTrajectoryStatus(higherTask(buildDeferredObjectiveDiagnostics(params, SERVING_LANE))!))
          .toBe('cannot_meet');
        expect(resolvedTrajectoryStatus(higherTask(buildReportedDiagnostics(params))!)).toBe('cannot_meet');
      });
    });
  });
});

// A 6-16 A three-phase charger is the only managed device, Daily budget is off
// and the grid import limit is 17.25 kW. The house's learned load is 2.5 kWh per
// hour, so 16 A fits under the limit in every hour. 30 kWh does not fit the
// primary window at the 6 A floor.
describe('buildDeferredObjectiveDiagnostics — planning at the forecast room', () => {
  const ampSteps = [6, 8, 10, 12, 14, 16].map((amps) => ({ id: `${amps}a`, planningPowerW: amps * 690 }));
  const charger = (overrides: Parameters<typeof buildDevice>[0] = {}) => buildDevice({
    expectedPowerKw: 10.77,
    steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 }, ...ampSteps] },
    priority: 1,
    ...overrides,
  });
  const lowerHeater = buildDevice({
    id: 'heater-low', name: 'Room heater', expectedPowerKw: 6.5, priority: 2,
    steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: 'on', planningPowerW: 6500 }] },
  });
  // Cheapest at 20:00-22:00, so a fast plan lands there.
  const prices = Array.from({ length: 24 }, (_, hour) => (hour === 20 || hour === 21 ? 1 : 5));
  const budgetOffWithHouseLoad = (houseLoadKWh: number[] | undefined): DailyBudgetUiPayload => {
    const snapshot = buildSnapshot({ prices, plannedGrossUncontrolledKWh: houseLoadKWh });
    const today = snapshot.days[snapshot.todayKey]!;
    return { ...snapshot, days: { [snapshot.todayKey]: { ...today, budget: { ...today.budget, enabled: false } } } };
  };
  const run = (params: {
    houseLoadKWh?: number[];
    devices?: ObjectivePlanDeviceFixture[];
    rescue?: Record<string, string>;
    deviceHourlyEnergy?: TaskEvaluationFixture['deviceHourlyEnergy'];
    heaterTask?: boolean;
  }) => buildDeferredObjectiveDiagnostics({
    ...(params.deviceHourlyEnergy ? { deviceHourlyEnergy: params.deviceHourlyEnergy } : {}),
    devices: params.devices ?? [charger()],
    settings: objectiveRosterFor({ objectivesByDeviceId: {
      ...buildSettings({
        deadlineLocalTime: '23:00', targetPercent: 80, ...(params.rescue ? { rescue: params.rescue } : {}),
      }).objectivesByDeviceId,
      ...(params.heaterTask
        ? { 'heater-low': buildTemperatureSettings({ deadlineLocalTime: '23:00' }).objectivesByDeviceId['heater-1'] } : {}),
    } }),
    powerTracker: buildPowerTracker({ objectiveProfiles: { 'ev-1': {
      ...buildPowerTracker().objectiveProfiles!['ev-1']!,
      kwhPerUnit: { sampleCount: 4, mean: 0.75, m2: 0, min: 0.75, max: 0.75, confidence: 'medium', lastUpdatedMs: NOW_MS },
    } } }),
    dailyBudgetSnapshot: budgetOffWithHouseLoad(
      'houseLoadKWh' in params ? params.houseLoadKWh : Array.from({ length: 24 }, () => 2.5),
    ),
    powerLimits: powerLimits({ enabled: false, limitKw: 10, marginKw: 0.2 }, 17.25),
  }, params.heaterTask ? { kind: 'preview', candidateDeviceId: 'ev-1' } : undefined).find((diagnostic) => diagnostic.deviceId === 'ev-1');
  const bookedSteps = (diagnostic: ReturnType<typeof run>) => (readDiagnosticPlan(diagnostic)?.plannedBuckets ?? [])
    .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
    .map((bucket) => [new Date(bucket.startMs).getUTCHours(), bucket.availableStepId]);

  it('books the top step in the cheapest hours without rescue permissions', () => {
    const diagnostic = run({});
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBe('on_track');
    const booked = bookedSteps(diagnostic);
    expect(booked.every(([, step]) => step === '16a')).toBe(true);
    expect(booked.map(([hour]) => hour)).toEqual(expect.arrayContaining([20, 21]));
  });

  it('keeps the 6 A floor while the house load has no forecast', () => {
    const diagnostic = run({ houseLoadKWh: undefined });
    expect(bookedSteps(diagnostic).every(([, step]) => step === '6a')).toBe(true);
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).not.toBe('on_track');
  });

  it('leaves a lower-ranked device its power unless the task may limit it', () => {
    // The 16.39 kW grid import target less 2.5 kW house load less the heater's
    // 6.5 kW leaves 7.39 kW: 10 A (6.9 kW).
    const reserved = run({ devices: [charger(), lowerHeater] });
    expect(bookedSteps(reserved).every(([, step]) => step === '10a')).toBe(true);
    const limiting = run({ devices: [charger(), lowerHeater], rescue: { limitLowerPriorityDevices: 'always' } });
    expect(bookedSteps(limiting).every(([, step]) => step === '16a')).toBe(true);
  });

  it.each(['below', 'above'])('leaves a device ranked %s the task the most it has used in each hour', (rank) => {
    // 13.89 kW before the heater: 5 kW at 20:00 leaves 12 A (8.28 kW), 0.5 kW otherwise leaves 16 A.
    const highestKWhAt = (atMs: number) => (new Date(atMs).getUTCHours() === 20 ? 5 : 0.5);
    const booked = bookedSteps(run({
      devices: rank === 'below'
        ? [charger(), lowerHeater] : [charger({ priority: 2 }), { ...lowerHeater, priority: 1 }],
      deviceHourlyEnergy: { read: (id) => (id === 'heater-low'
        ? {
          kind: 'learned_hours', hourAt: () => ({ meanKWh: 0.25, observedHours: 14 }), highestKWhAt,
          measuredHoursAt: () => [], meteredDays: [],
        } : { kind: 'insufficient_history' }) },
    }));
    expect(booked).toEqual(expect.arrayContaining([[20, '12a'], [21, '16a']]));
    expect(booked.filter(([hour]) => hour !== 20).every(([, step]) => step === '16a')).toBe(true);
  });

  it('leaves a device above its maximum step while its own task has no plan', () => {
    // Nothing is learned of the heater's rate, so its task runs on free power:
    // 13.89 kW less 6.5 kW leaves 10 A, although it has never used more than 0.5 kW.
    const booked = bookedSteps(run({
      devices: [charger({ priority: 2 }), buildTemperatureDevice({
        id: 'heater-low', currentTemperature: 40, expectedPowerKw: 6.5, priority: 1,
        steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: 'on', planningPowerW: 6500 }] },
      })],
      heaterTask: true,
      deviceHourlyEnergy: { read: (id) => (id === 'heater-low'
        ? {
          kind: 'learned_hours', hourAt: () => ({ meanKWh: 0.25, observedHours: 14 }), highestKWhAt: () => 0.5,
          measuredHoursAt: () => [], meteredDays: [],
        } : { kind: 'insufficient_history' }) },
    }));
    expect(booked.length).toBeGreaterThan(0);
    expect(booked.every(([, step]) => step === '10a')).toBe(true);
  });
});

describe('buildDeferredObjectiveDiagnostics — stall-classification status resolution', () => {
  // on_track recipe: 4 kWh need fits the 17:00→22:00 window with reserve intact.
  const onTrackParams = () => ({
    hasSolarProduction: false,
    nowMs: NOW_MS,
    timeZone: 'UTC',
    devices: [buildDevice()],
    settings: objectiveRosterFor(buildSettings({ deadlineLocalTime: '22:00' })),
    powerTracker: buildPowerTracker(),
    dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    priceOptimizationEnabled: true,
    powerLimits: capacityOnlyPowerLimits(TEST_PLANNING_CEILING_KW),
  });

  // at_risk recipe: the daily budget gives managed load 1 kWh per hour, so the
  // 4 kWh need does not fit the three primary hours at any step and the horizon
  // is budget-bound.
  const atRiskParams = () => ({
    powerLimits: capacityOnlyPowerLimits(TEST_PLANNING_CEILING_KW),
    hasSolarProduction: false,
    nowMs: NOW_MS,
    timeZone: 'UTC',
    devices: [buildDevice()],
    settings: objectiveRosterFor(buildSettings()),
    powerTracker: buildPowerTracker(),
    dailyBudgetSnapshot: buildSnapshot({
      prices: Array.from({ length: 24 }, () => 5),
      allowedCumKWh: Array.from({ length: 24 }, (_, index) => Math.min((index + 1) * 2, 20)),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0),
      plannedControlledKWh: Array.from({ length: 24 }, () => 1),
    }),
    priceOptimizationEnabled: true,
  });

  const withObservedTask = (params: ReturnType<typeof onTrackParams>) => ({
    ...params, hasObservedTask: () => true,
  });

  // Regression, prod 2026-08-19/20: an EV smart task on a charger with no car
  // plugged in reported `objective_progress_stale` — a READING problem — for two
  // full 10-hour task windows, 2354 log lines, and finalized `abandoned`. The
  // precondition test that should have caught it read `device.evChargingState`,
  // which `toPlanDevice` strips, so it was dead code: `objective_invalid_session`
  // had never once been emitted in production. The fixture keeps a KNOWN
  // state-of-charge on purpose — the reading was fine, the session was not, and
  // reading availability must not be what answers this question.
  it('reports an unplugged charger as no session, not a stale reading', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      ...onTrackParams(),
      devices: [buildDevice({ evChargingState: 'plugged_out' })],
    });
    expect(diagnostic?.reasonCode).toBe('objective_invalid_session');
    expect(diagnostic?.currentValue).toBeNull();
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBeUndefined();
  });

  // The session question is asked of the plug-state alone, NOT of
  // `commandableNow` — which also goes false for `available === false` and for
  // PELS's own binary-command retry back-off. Folding those in would render
  // "EV is unplugged — plug in to resume." at an owner whose car is plugged in
  // and charging, and would drop the committed plan on one flaky SDK read.
  it('does not call an unavailable charger unplugged', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics({
      ...onTrackParams(),
      devices: [buildDevice({ available: false })],
    });
    expect(diagnostic?.reasonCode).not.toBe('objective_invalid_session');
  });

  it('leaves the trajectory status untouched when no stall reader is supplied', () => {
    const [diagnostic] = buildDeferredObjectiveDiagnostics(onTrackParams());
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBe('on_track');
  });

  it('does not apply near-target temperature evidence to an EV task', () => {
    const params = withObservedTask(onTrackParams());
    expect(resolvedTrajectoryStatus(buildDeferredObjectiveDiagnostics(params)[0])).toBe('on_track');

    const [diagnostic] = buildReportedDiagnostics({
      ...params,
      getStallClassification: (id: string) => (id === 'ev-1'
        ? { classification: 'near_target_idle' as const, classifiedAgainstTargetValue: 60, temperatureGapC: 0 }
        : undefined),
    });
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBe('on_track');
    expect(diagnostic?.reasonCode).not.toBe('objective_stalled_near_target');
    // The raw trajectory verdict stays on the horizonPlan so the postmortem
    // recorder and the structured horizon log keep the honest reading.
    expect(readDiagnosticPlan(diagnostic)?.status).toBe('on_track');
  });

  it('does not apply capped temperature evidence to an EV task', () => {
    const params = withObservedTask(atRiskParams());
    expect(resolvedTrajectoryStatus(buildDeferredObjectiveDiagnostics(params)[0])).toBe('at_risk');

    const [diagnostic] = buildReportedDiagnostics({
      ...params,
      getStallClassification: () => ({ classification: 'capped_idle' as const, classifiedAgainstTargetValue: 60, temperatureGapC: 0 }),
    });
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBe('at_risk');
    expect(diagnostic?.reasonCode).not.toBe('objective_stalled_device_capped');
    expect(readDiagnosticPlan(diagnostic)?.status).toBe('at_risk');
  });

  it('never treats an unresponsive (likely-fault) device as satisfied', () => {
    const [diagnostic] = buildReportedDiagnostics({
      ...withObservedTask(atRiskParams()),
      getStallClassification: () => ({ classification: 'unresponsive' as const, classifiedAgainstTargetValue: 60, temperatureGapC: 0 }),
    });
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBe('at_risk');
  });

  it('plans an accepted near-target task against the budget cap, exempt from budget or not', () => {
    // 64.5 °C against a 65 °C target, parked there: the observer accepts it as
    // satisfied. A satisfied task holds no rescue permission, so "exempt from
    // budget" must not lift the cap on its top-ups.
    const plannedHours = (rescue: Record<string, string> | undefined) => {
      const getStallClassification = vi.fn(() => ({
        classification: 'near_target_idle' as const, classifiedAgainstTargetValue: 65, temperatureGapC: 0,
      }));
      const [diagnostic] = buildDeferredObjectiveDiagnostics({
        devices: [buildTemperatureDevice({ currentTemperature: 64.5 })],
        settings: objectiveRosterFor(buildTemperatureSettings(rescue ? { rescue } : {})),
        powerTracker: buildTemperaturePowerTracker(),
        dailyBudgetSnapshot: buildSnapshot({
          prices: Array.from({ length: 24 }, () => 5),
          plannedControlledKWh: Array.from({ length: 24 }, () => 0),
        }),
        hasObservedTask: () => true,
        getStallClassification,
      });
      expect(getStallClassification).toHaveBeenCalledOnce();
      expect(diagnostic?.evaluation.completion.kind).toBe('accepted_near_target');
      return readDiagnosticPlan(diagnostic)?.plannedBuckets
        .filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
        .map((bucket) => [bucket.id, bucket.plannedUsefulEnergyKWh]);
    };

    expect(plannedHours({ exemptFromBudget: 'always', limitLowerPriorityDevices: 'always' }))
      .toEqual(plannedHours(undefined));
  });

  it('ignores a stale classifier verdict on a first-seen task', () => {
    // An unobserved obligation cannot inherit device-keyed thermal evidence.
    const [diagnostic] = buildReportedDiagnostics({
      ...atRiskParams(),
      getStallClassification: () => ({ classification: 'near_target_idle' as const, classifiedAgainstTargetValue: 60, temperatureGapC: 0 }),
    });
    expect(diagnostic && resolvedTrajectoryStatus(diagnostic)).toBe('at_risk');
  });
});

// One prod night emitted 1199 identical `deferred_objective_unknown` lines for a
// single charger whose car was not plugged in. A resolved trajectory is no
// better: over one 12 h window three objectives emitted 1201/1236/1303 lines
// whose payloads changed 63/142/98 times. Both arms announce on a change of the
// DECISION plus a heartbeat that samples the progress values the signature
// deliberately ignores.
describe('emitDeferredObjectiveDiagnostics — announces on change, not on tick', () => {
  // 30 s apart, mirroring the lifecycle clock.
  const TICK_MS = 30_000;
  const emitAll = (
    diagnostics: DeferredObjectiveDiagnostic[],
    ticks: number,
  ): Record<string, unknown>[] => {
    const emitted: Record<string, unknown>[] = [];
    let announced: ReadonlyMap<string, DeferredObjectiveAnnounce> = new Map();
    for (let tick = 0; tick < ticks; tick += 1) {
      announced = emitDeferredObjectiveDiagnostics(
        diagnostics,
        NOW_MS + tick * TICK_MS,
        announced,
        (payload) => { emitted.push(payload); },
      );
    }
    return emitted;
  };

  const unpluggedDiagnostics = (): DeferredObjectiveDiagnostic[] => buildDeferredObjectiveDiagnostics({
    devices: [buildDevice({ evChargingState: 'plugged_out' })],
    settings: objectiveRosterFor(buildSettings({ deadlineLocalTime: '22:00' })),
    dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
  });

  it('emits one unknown payload across many ticks of the same cause', () => {
    const diagnostics = unpluggedDiagnostics();
    expect(diagnostics[0]?.reasonCode).toBe('objective_invalid_session');

    const emitted = emitAll(diagnostics, 20);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.event).toBe('deferred_objective_unknown');
    expect(emitted[0]?.reasonCode).toBe('objective_invalid_session');
  });

  it('re-announces when the cause changes', () => {
    let announced: ReadonlyMap<string, DeferredObjectiveAnnounce> = new Map();
    const emitted: Record<string, unknown>[] = [];
    const collect = (payload: Record<string, unknown>): void => { emitted.push(payload); };

    const unplugged = unpluggedDiagnostics();
    announced = emitDeferredObjectiveDiagnostics(unplugged, NOW_MS, announced, collect);
    const stale = unplugged.map((diagnostic) => ({
      ...diagnostic,
      trajectory: { kind: 'unavailable' as const, reasonCode: 'objective_progress_stale' as const },
    }));
    emitDeferredObjectiveDiagnostics(stale, NOW_MS + TICK_MS, announced, collect);

    expect(emitted).toHaveLength(2);
  });

  // The unavailable payload is not constant: a rescue permission moves
  // independently of the cause, so suppressing on the cause alone would hide it
  // engaging behind an unchanged reason code.
  it('re-announces when a payload bit moves under an unchanged cause', () => {
    let announced: ReadonlyMap<string, DeferredObjectiveAnnounce> = new Map();
    const emitted: Record<string, unknown>[] = [];
    const collect = (payload: Record<string, unknown>): void => { emitted.push(payload); };

    const base = unpluggedDiagnostics();
    announced = emitDeferredObjectiveDiagnostics(base, NOW_MS, announced, collect);
    const granted = base.map((diagnostic) => ({
      ...diagnostic,
      evaluation: {
        ...diagnostic.evaluation, permissions: { ...diagnostic.evaluation.permissions, limitLowerPriority: true },
      },
    }));
    emitDeferredObjectiveDiagnostics(granted, NOW_MS + TICK_MS, announced, collect);

    expect(emitted).toHaveLength(2);
    expect(emitted[1]?.limitLowerPriorityApplied).toBe(true);
  });

  // Without this an all-night stall is one line at 22:00, and an operator cannot
  // tell "still stuck at 06:00" from "silently resolved".
  it('re-announces hourly with the suppressed-tick count', () => {
    const diagnostics = unpluggedDiagnostics();
    // 30 s ticks across just over two hours.
    const emitted = emitAll(diagnostics, 245);
    expect(emitted).toHaveLength(3);
    expect(emitted[0]?.suppressedTicks).toBeUndefined();
    expect(emitted[1]?.suppressedTicks).toBe(119);
    expect(emitted[2]?.suppressedTicks).toBe(119);
  });

  const plannedDiagnostics = (): DeferredObjectiveDiagnostic[] => buildDeferredObjectiveDiagnostics({
    settings: objectiveRosterFor(buildSettings({ deadlineLocalTime: '22:00' })),
    dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
  });

  // The premise this replaced — "a resolved trajectory is new information every
  // tick" — held for the payload's shape but not its content.
  it('emits one payload while a resolved trajectory holds its decision', () => {
    const diagnostics = plannedDiagnostics();
    expect(resolvedTrajectoryStatus(diagnostics[0]!)).toBe('on_track');

    // 5 ticks = 150 s, inside the 5 min planned heartbeat.
    expect(emitAll(diagnostics, 5)).toHaveLength(1);
  });

  it('announces a new step even when its power and booked energy stay the same', () => {
    const diagnostics = (id: string) => buildDeferredObjectiveDiagnostics({
      devices: [buildDevice({ steppedLoadProfile: { steps: [
        { id: 'off', planningPowerW: 0 }, { id, planningPowerW: 1000 },
      ] } })],
      settings: objectiveRosterFor(buildSettings({ deadlineLocalTime: '22:00' })),
      dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
    });
    const steps: unknown[] = [];
    const collect = (payload: Record<string, unknown>): void => { steps.push(payload.expectedStepId); };
    const announced = emitDeferredObjectiveDiagnostics(diagnostics('low'), NOW_MS, new Map(), collect);
    emitDeferredObjectiveDiagnostics(diagnostics('slow'), NOW_MS + TICK_MS, announced, collect);
    expect(steps).toEqual(['low', 'slow']);
  });

  // The progress values (`currentValue`, `energyNeededKWh`) are outside
  // the signature on purpose, so the heartbeat is the only thing that samples
  // them. Without it a slow climb to target would be invisible.
  it('re-announces a held trajectory on the 5 min heartbeat with the tick count', () => {
    // 30 s ticks across just over 10 minutes.
    const emitted = emitAll(plannedDiagnostics(), 22);
    expect(emitted).toHaveLength(3);
    expect(emitted[0]?.suppressedTicks).toBeUndefined();
    expect(emitted[1]?.suppressedTicks).toBe(9);
    expect(emitted[2]?.suppressedTicks).toBe(9);
  });

  // A plan can absorb an owner edit without moving a bucket, so the target is in
  // the signature in its own right rather than trusted to show up in the schedule.
  it('re-announces the tick the owner changes the target', () => {
    let announced: ReadonlyMap<string, DeferredObjectiveAnnounce> = new Map();
    const emitted: Record<string, unknown>[] = [];
    const collect = (payload: Record<string, unknown>): void => { emitted.push(payload); };

    const base = plannedDiagnostics();
    announced = emitDeferredObjectiveDiagnostics(base, NOW_MS, announced, collect);
    const retargeted = base.map((diagnostic) => ({
      ...diagnostic,
      targetValue: (diagnostic.targetValue ?? 0) + 5,
    }));
    emitDeferredObjectiveDiagnostics(retargeted, NOW_MS + TICK_MS, announced, collect);

    expect(emitted).toHaveLength(2);
  });

  it('re-announces a planned trajectory when its claimed period gains budget exemption', () => {
    const emitted: Record<string, unknown>[] = [];
    const collect = (payload: Record<string, unknown>): void => { emitted.push(payload); };
    const [diagnostic] = plannedDiagnostics();
    const evaluation: TaskEvaluation = {
      ...diagnostic.evaluation,
      planning: { kind: 'allocated', plan: {
        ...allocatedTaskPlan(diagnostic.evaluation), currentHourClaim: 'claimed', runsOnAvailablePower: undefined,
      } },
    };
    const announced = emitDeferredObjectiveDiagnostics([{ ...diagnostic, evaluation }], NOW_MS, new Map(), collect);
    const exempt = {
      ...diagnostic,
      evaluation: { ...evaluation, permissions: { ...evaluation.permissions, budgetExempt: true } },
    };
    emitDeferredObjectiveDiagnostics([exempt], NOW_MS + TICK_MS, announced, collect);

    expect(emitted.map((item) => item.budgetExemptApplied)).toEqual([false, true]);
  });
});
