import { readDiagnosticPlan } from '../helpers/taskDiagnosticFixture';
import { captureTaskInputs, readTaskEvaluationSnapshot } from '../../lib/objectives/deferredObjectives/taskEvaluationSnapshot';
import { taskSourceDefaults } from '../helpers/taskEvaluationDefaults';
import { withMeasuredPowerLimit } from '../../lib/objectives/deferredObjectives/planPreview';
import { CurrentPeriodNeedChecks } from '../../lib/objectives/deferredObjectives/currentPeriodNeed';
import { ELIGIBILITY_ABANDON_GRACE_MS, TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import { buildFixtureDiagnostics, type TaskEvaluationFixture } from '../helpers/taskEvaluationFixture';
import { noReservationSuppression } from '../helpers/deferredObjectiveWiringFixtures';
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import { noDeviceExclusion, noDeliveredEnergy, noStallEvidence } from '../helpers/deferredObjectiveWiringFixtures';
import { stateOfChargeFixture } from '../utils/stateOfChargeFixture';
import { describe, expect, it } from 'vitest';
import { resolveSmartTaskPreviewStatusCopy } from '../../packages/shared-domain/src/smartTaskCopy/createEditCopy';
import {
  buildDeferredObjectiveDiagnostics as buildDeferredObjectiveDiagnosticsRaw,
  DeferredObjectiveActivePlanRecorder,
  estimateSmartTaskQuickTargets,
  previewDeferredObjectivePlan,
  type TaskEvaluationSource,
  resolveDeferredObjectiveDeadline,
  type DeferredObjectivePlanPreviewCandidate,
} from '../../lib/objectives/deferredObjectives';
import { priceHorizonFromStore } from '../helpers/priceHorizonFromStore';
import type { CombinedPriceEntry, CombinedPricesV2 } from '../../lib/price/priceTypes';
import {
  buildHoursFromHorizonPlan,
  resolveProjectedFinishAtMs,
} from '../../lib/objectives/deferredObjectives/activePlanSchedule';
import { buildDeferredObjectivePolicyWindowPrices } from '../../lib/objectives/deferredObjectives/policyHorizon';
import type { ActivePlanPersistDeps } from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import type { DeferredObjectiveRoster } from '../../packages/contracts/src/deferredObjectiveSettings';
import type { DailyBudgetDayPayload, DailyBudgetUiPayload } from '../../lib/dailyBudget/dailyBudgetTypes';
import type { ScheduledPowerLimits } from '../../lib/power/heldCapacityLimit';
import type { PowerTrackerState } from '../../lib/power/tracker';
import type { PowerLimitSettings } from '../../packages/contracts/src/capacitySettings';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';
import type { ThermalDirection } from '../../packages/contracts/src/types';
import type {
  MeteredPlanInputDevice,
  TemperatureDiscriminantProbe,
} from '../../lib/plan/planTypes';
import { withTemperatureDiscriminant } from '../../lib/plan/planTypes';
import { hoursWithPlannedEnergy } from '../../packages/shared-domain/src/deferredPlanBookedHours';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';
import {
  fixtureCurrentDrawKw,
  type FixtureBoostFields,
  withFixtureResidualKw,
  withMaterializedEvPlugState,
} from '../utils/planTestUtils';
import type {
  DeferredObjectiveActivePlansV2,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';
import { gridLimitCeiling } from '../helpers/powerLimitSettings';

const HOUR_MS = 60 * 60 * 1000;
const NOW_MS = Date.UTC(2026, 0, 1, 17, 0, 0);

// ── Fixtures (mirroring test/integration/deferredObjectiveDiagnostics.test.ts
// so the preview is exercised against the same device/profile/snapshot shapes
// the live diagnostic path uses) ────────────────────────────────────────────

type ObjectivePlanDeviceFixture = MeteredPlanInputDevice
  & Pick<ObjectiveDeviceInput, 'thermalDirection' | 'energyIdleCapable'>;

const buildEvDevice = (
  overrides: Partial<MeteredPlanInputDevice> & FixtureBoostFields & {
    evChargingState?: string;
    thermalDirection?: ThermalDirection;
  } = {},
// `withMaterializedEvPlugState` is the fixture boundary here: the preview never
// reads a raw plug-state. It runs the same diagnostic pipeline the live cycle
// does, and that pipeline reads the producer-resolved `objectiveSessionInactive`
// (`resolveObjectiveProgress`, surfaced as `objective_invalid_session`). The helper mirrors
// `toPlanDevice` — it derives `commandableNow` / `commandabilityReason` /
// `objectiveSessionInactive` from `evChargingState` and then STRIPS the raw field,
// so its return type is `Omit<T, 'evChargingState'>`. Setting `evChargingState` on
// a fixture without it would leave the resolved bits unset and hand these tests a
// plan device the producer would never build.
): ObjectivePlanDeviceFixture => withMaterializedEvPlugState(withFixtureResidualKw({
  id: 'ev-1',
  name: 'Driveway EV',
  targets: [],
  binaryControl: { on: false },
  isEvCharger: true,
  isBatteryOrSolar: false,
  deviceType: 'onoff' as const,
  binaryCapabilityId: 'evcharger_charging',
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
  // The power axis: a smart task plans only for a device with a reading, so
  // every fixture here has one, resolved the way the shared builders resolve it.
  currentDrawKw: fixtureCurrentDrawKw(overrides),
})) as unknown as ObjectivePlanDeviceFixture;

const buildTemperatureDevice = (
  overrides: Partial<MeteredPlanInputDevice> & TemperatureDiscriminantProbe & {
    thermalDirection?: ThermalDirection;
  } = {},
// This fixture carries `binaryControl` WITHOUT a `binaryCapabilityId`, so it must
// NOT route through `withBinaryDiscriminant` (whose runtime stripping drops
// `binaryControl` when the capability id is absent). Keep the additive
// `withTemperatureDiscriminant` regrouper and cast at the fixture boundary so the
// `binaryControl` + `controlModel` survive verbatim, matching the original literal.
): ObjectivePlanDeviceFixture => withTemperatureDiscriminant(withFixtureResidualKw({
  id: 'heater-1',
  name: 'Connected 300',
  targets: [{ id: 'target_temperature', value: 55, unit: 'C', min: 0, max: 95, step: 0.5 }],
  binaryControl: { on: false },
  deviceType: 'temperature' as const,
  controlModel: 'stepped_load' as const,
  currentTemperature: 55,
  lastFreshDataMs: NOW_MS,
  steppedLoadProfile: {
    steps: [
      { id: 'off', planningPowerW: 0 },
      { id: 'heat', planningPowerW: 3000 },
    ],
  },
  ...overrides,
  thermalDirection: overrides.thermalDirection ?? 'heating',
  energyIdleCapable: false,
  // The power axis: a smart task plans only for a device with a reading, so
  // every fixture here has one, resolved the way the shared builders resolve it.
  currentDrawKw: fixtureCurrentDrawKw(overrides),
})) as unknown as ObjectivePlanDeviceFixture;

const resolveDeadlineAtMsFor = (deadlineLocalTime: string, nowMs: number = NOW_MS): number => {
  const resolution = resolveDeferredObjectiveDeadline(nowMs, 'UTC', deadlineLocalTime);
  if (resolution.deadlineAtMs === null) throw new Error('Failed to resolve test deadline');
  return resolution.deadlineAtMs;
};

const buildEvPowerTracker = (overrides: Partial<PowerTrackerState> = {}): PowerTrackerState => ({
  objectiveProfiles: {
    'ev-1': {
      updatedAtMs: NOW_MS,
      lastSample: { observedAtMs: NOW_MS, value: 40 },
      kwhPerUnit: {
        sampleCount: 4, mean: 0.2, m2: 0, min: 0.2, max: 0.2, confidence: 'medium', lastUpdatedMs: NOW_MS,
      },
      acceptedSamples: 4,
      rejectedSamples: 0,
    },
  },
  ...overrides,
} as PowerTrackerState);

const buildTemperaturePowerTracker = (overrides: Partial<PowerTrackerState> = {}): PowerTrackerState => ({
  objectiveProfiles: {
    'heater-1': {
      updatedAtMs: NOW_MS,
      lastSample: { observedAtMs: NOW_MS, value: 55 },
      kwhPerUnit: {
        sampleCount: 6, mean: 0.8, m2: 0, min: 0.7, max: 0.9, confidence: 'high', lastUpdatedMs: NOW_MS,
      },
      acceptedSamples: 6,
      rejectedSamples: 0,
    },
  },
  ...overrides,
} as PowerTrackerState);

const buildDay = (params: {
  dateKey: string;
  startMs: number;
  currentBucketIndex: number;
  prices?: number[];
}): DailyBudgetDayPayload => {
  const startUtc = Array.from({ length: 24 }, (_, index) => new Date(params.startMs + index * HOUR_MS).toISOString());
  const prices = params.prices ?? Array.from({ length: 24 }, (_, index) => index);
  return {
    dateKey: params.dateKey,
    timeZone: 'UTC',
    nowUtc: new Date(NOW_MS).toISOString(),
    dayStartUtc: new Date(params.startMs).toISOString(),
    currentBucketIndex: params.currentBucketIndex,
    budget: { enabled: true, dailyBudgetKWh: 20, priceShapingEnabled: true },
    state: {
      usedNowKWh: 0, allowedNowKWh: 0, remainingKWh: 20, deviationKWh: 0,
      exceeded: false, frozen: false, confidence: 1, priceShapingActive: true,
    },
    buckets: {
      startUtc,
      startLocalLabels: startUtc.map((_, index) => `${String(index).padStart(2, '0')}:00`),
      plannedWeight: Array.from({ length: 24 }, () => 1 / 24),
      plannedKWh: Array.from({ length: 24 }, () => 1),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0.2),
      // Self-consistent with `plannedKWh`/`plannedUncontrolledKWh`: the hour's
      // controlled share is what the budget layer allocates to managed load, and
      // it is what the policy horizon caps a smart task against.
      plannedControlledKWh: Array.from({ length: 24 }, () => 0.8),
      actualKWh: Array.from({ length: 24 }, () => 0),
      actualControlledKWh: Array.from({ length: 24 }, () => null),
      actualUncontrolledKWh: Array.from({ length: 24 }, () => null),
      allowedCumKWh: Array.from({ length: 24 }, (_, index) => (index + 1) * 2),
      price: prices,
      priceFactor: prices.map((price) => (price <= 10 ? 1.2 : 0.8)),
    },
  };
};

const buildSnapshot = (params: { prices?: number[] } = {}): DailyBudgetUiPayload => {
  const today = buildDay({
    dateKey: '2026-01-01',
    startMs: Date.UTC(2026, 0, 1, 0),
    currentBucketIndex: new Date(NOW_MS).getUTCHours(),
    prices: params.prices,
  });
  const tomorrow = buildDay({
    dateKey: '2026-01-02',
    startMs: Date.UTC(2026, 0, 2, 0),
    currentBucketIndex: 0,
    prices: params.prices,
  });
  return {
    days: { [today.dateKey]: today, [tomorrow.dateKey]: tomorrow },
    todayKey: '2026-01-01',
    tomorrowKey: '2026-01-02',
  };
};

// Derive a price-layer `CombinedPricesV2` from a daily-budget snapshot so the
// allocation horizon (which now reads the price layer directly) sees the same
// per-hour prices the snapshot carries. UTC fixtures ⇒ each bucket start is
// already hour-aligned, so the derived hours map one-to-one onto the snapshot.
const combinedFromSnapshot = (
  snapshot: DailyBudgetUiPayload | null,
  planningPriceScale?: number,
): CombinedPricesV2 | null => {
  if (!snapshot) return null;
  const days: CombinedPricesV2['days'] = {};
  for (const [dateKey, day] of Object.entries(snapshot.days)) {
    const hours: CombinedPriceEntry[] = day.buckets.startUtc.map((startsAt, index) => {
      const total = day.buckets.price?.[index] ?? 0;
      return {
        startsAt,
        total,
        // A prosumer's planning price (`budgetPrice`), set apart from the money price.
        ...(planningPriceScale === undefined ? {} : { budgetPrice: total * planningPriceScale }),
        isCheap: false,
        isExpensive: false,
      };
    });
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

// Wrappers inject the price-layer `combinedPrices` derived from the snapshot the
// test already supplies, so the preview / diagnostic allocation path sees the
// same prices it used to read off the snapshot's buckets.
const priceHorizonBuilderFor = (snapshot: DailyBudgetUiPayload | null, planningPriceScale?: number) => {
  const combined = combinedFromSnapshot(snapshot, planningPriceScale);
  return (nowMs: number, deadlineAtMs: number) => priceHorizonFromStore(combined, nowMs, deadlineAtMs);
};

type RawDiagnosticsParams = TaskEvaluationFixture;
// Fixture defaults for the live-wiring inputs: no committed plans, no excluded
// devices, and no device parked at its target.
type DefaultedDiagnosticsParam =
  | 'isReservationSuppressed'
  | 'getPrioritiesForDevices'
  | 'activePlans'
  | 'resolveDeviceExclusion'
  | 'getStallClassification'
  | 'getDeliveredEnergyKWh';
const buildDeferredObjectiveDiagnostics = (
  params: Omit<RawDiagnosticsParams, 'buildPriceHorizon' | DefaultedDiagnosticsParam>
    & Partial<Pick<RawDiagnosticsParams, DefaultedDiagnosticsParam>>,
): ReturnType<typeof buildDeferredObjectiveDiagnosticsRaw> => buildFixtureDiagnostics({
  ...params,
  activePlans: params.activePlans ?? createEmptyActivePlans(),
  resolveDeviceExclusion: params.resolveDeviceExclusion ?? noDeviceExclusion,
  getStallClassification: params.getStallClassification ?? noStallEvidence,
  isReservationSuppressed: params.isReservationSuppressed ?? noReservationSuppression,
  getDeliveredEnergyKWh: params.getDeliveredEnergyKWh ?? noDeliveredEnergy,
  getPrioritiesForDevices: params.getPrioritiesForDevices ?? createFixturePriorityQuery(params.devices),
  buildPriceHorizon: priceHorizonBuilderFor(params.dailyBudgetSnapshot),
});

const buildRecorder = (): {
  recorder: DeferredObjectiveActivePlanRecorder;
  saved: () => DeferredObjectiveActivePlansV2 | null;
} => {
  let saved: DeferredObjectiveActivePlansV2 | null = null;
  const deps: ActivePlanPersistDeps = {
    load: () => null,
    save: (next) => { saved = next; },
  };
  return { recorder: new DeferredObjectiveActivePlanRecorder(deps), saved: () => saved };
};

// Builds a one-objective settings object for the live diagnostic path.
const buildSettings = (params: {
  deviceId: string;
  candidate: DeferredObjectivePlanPreviewCandidate;
}): DeferredObjectiveRoster => ({
  objectivesByDeviceId: {
    [params.deviceId]: { ...params.candidate, enabled: true },
  },
});

type PreviewContext = {
  getOperatingMode?: TaskEvaluationSource['getOperatingMode'];
  getGrossBackgroundKwh?: TaskEvaluationSource['getGrossBackgroundKwh'];
  nowMs?: number;
  buildPriceHorizon?: TaskEvaluationSource['buildPriceHorizon'];
  evSmartTaskSettings?: TaskEvaluationSource['evSmartTaskSettings'];
  allocationRoster?: TaskAllocationRoster;
  device: MeteredPlanInputDevice | undefined;
  devices?: MeteredPlanInputDevice[];
  settings?: DeferredObjectiveRoster;
  activePlans?: DeferredObjectiveActivePlansV2;
  getPrioritiesForDevices?: ReturnType<typeof createFixturePriorityQuery>;
  getDeliveredEnergyKWh?: TaskEvaluationSource['getDeliveredEnergyKWh'];
  powerTracker: PowerTrackerState;
  dailyBudgetSnapshot: DailyBudgetUiPayload | null;
  priceOptimizationEnabled: boolean;
  // Both readings come from one owner: the probes pace at the planning ceiling
  // (`limitKw - marginKw` while only Capacity limit is on) while
  // `atPowerLimitNow` measures against the configured limit (`limitKw`). Most
  // cases use a zero margin, which makes the two equal. Capacity limit on and
  // grid import limit off unless a case says otherwise.
  capacitySettings: Pick<PowerLimitSettings, 'limitKw' | 'marginKw'>
    & Partial<Pick<ScheduledPowerLimits,
      'capacityEnabled' | 'gridImportLimitKw' | 'gridImportCeiling' | 'periodMinutes' | 'monthPeak'
      | 'monthlyCapacityChoice' | 'tariffSchedule'>>;
  // No solar production unless a case says otherwise.
  hasSolarProduction?: boolean;
  // Optional override for the price-RATE label fed into the preview. Defaults
  // to "øre/kWh" (the Norway scheme) so most cases exercise the rate→amount
  // conversion (costUnit must come back "øre").
  priceRateLabel?: string;
  // Each hour's planning price as a multiple of its money price; absent, the two
  // are the same.
  planningPriceScale?: number;
};

// Capacity limit on and grid import limit off unless the case says otherwise;
// no Main fuse, so the grid import limit alone sets the grid ceiling.
const previewPowerLimits = (capacitySettings: PreviewContext['capacitySettings']): ScheduledPowerLimits => ({
  capacityEnabled: true, gridImportLimitKw: null, periodMinutes: 60, ...capacitySettings,
  gridImportCeiling: capacitySettings.gridImportCeiling ?? gridLimitCeiling(capacitySettings.gridImportLimitKw ?? null),
});

const runPreview = (params: {
  deviceId: string;
  candidate: DeferredObjectivePlanPreviewCandidate;
  ctx: PreviewContext;
}) => {
  // A context without a roster is the candidate's device alone (or nothing,
  // when the device is in neither snapshot) and no other smart task.
  const devices = params.ctx.devices ?? (params.ctx.device ? [params.ctx.device] : []);
  const source: TaskEvaluationSource = {
    ...taskSourceDefaults,
    getOperatingMode: params.ctx.getOperatingMode ?? taskSourceDefaults.getOperatingMode,
    getGrossBackgroundKwh: params.ctx.getGrossBackgroundKwh ?? (() => undefined),
    prefersContinuousCharging: () => false,
    evSmartTaskSettings: params.ctx.evSmartTaskSettings ?? (() => undefined),
    getChargingPhaseEnvelopes: () => new Map(),
    state: {
      currentPeriodNeedChecks: new CurrentPeriodNeedChecks(),
      allocationRoster: params.ctx.allocationRoster ?? new TaskAllocationRoster(() => new Date(NOW_MS)),
    },
    hasSolarProduction: () => params.ctx.hasSolarProduction ?? false,
    getTimeZone: () => 'UTC',
    getThermalDirection: () => 'heating',
    getPowerTracker: () => params.ctx.powerTracker,
    getPriceOptimizationEnabled: () => params.ctx.priceOptimizationEnabled,
    getDeferredObjectiveActivePlans: () => params.ctx.activePlans ?? createEmptyActivePlans(),
    getCapacitySettings: () => previewPowerLimits(params.ctx.capacitySettings),
    buildPriceHorizon: params.ctx.buildPriceHorizon
      ?? priceHorizonBuilderFor(params.ctx.dailyBudgetSnapshot, params.ctx.planningPriceScale),
    getPrioritiesForDevices: params.ctx.getPrioritiesForDevices ?? createFixturePriorityQuery(devices),
    resolveDeviceExclusion: noDeviceExclusion,
    getStallClassification: noStallEvidence,
    hasObservedTask: () => false,
    isReservationSuppressed: noReservationSuppression,
    getDeliveredEnergyKWh: params.ctx.getDeliveredEnergyKWh ?? noDeliveredEnergy,
  };
  const inputs = captureTaskInputs(
    source,
    params.ctx.nowMs ?? NOW_MS,
    devices,
    params.ctx.settings ?? { objectivesByDeviceId: {} },
    params.ctx.dailyBudgetSnapshot,
  );
  const snapshot = readTaskEvaluationSnapshot(source.state.allocationRoster, inputs);
  return withMeasuredPowerLimit(
    previewDeferredObjectivePlan(snapshot, source, params.deviceId, params.candidate, params.ctx.priceRateLabel ?? 'øre/kWh'),
    snapshot, params.ctx.powerTracker.lastPowerW,
  );
};

// Deadlines chosen against NOW_MS (2026-01-01 17:00 UTC) to land each planner
// verdict deterministically — verified via the diagnostic path:
//   FAR  (tomorrow 23:00) → plenty of slack → on_track
//   NEAR (today 21:00)    → inside the 1h deadline reserve → at_risk
//   TIGHT(today 18:30)    → not enough time/capacity for the energy → cannot_meet
const DEADLINE_FAR_MS = Date.UTC(2026, 0, 2, 23, 0, 0);
const DEADLINE_NEAR_MS = resolveDeadlineAtMsFor('21:00');
const DEADLINE_TIGHT_MS = resolveDeadlineAtMsFor('18:30');

const evCandidate = (overrides: Partial<DeferredObjectivePlanPreviewCandidate> = {}): DeferredObjectivePlanPreviewCandidate => ({
  kind: 'ev_soc',
  enforcement: 'soft',
  targetPercent: 60,
  deadlineAtMs: DEADLINE_FAR_MS,
  ...overrides,
} as DeferredObjectivePlanPreviewCandidate);

const temperatureCandidate = (
  overrides: Partial<DeferredObjectivePlanPreviewCandidate> = {},
): DeferredObjectivePlanPreviewCandidate => ({
  kind: 'temperature',
  enforcement: 'soft',
  targetTemperatureC: 65,
  deadlineAtMs: DEADLINE_FAR_MS,
  ...overrides,
} as DeferredObjectivePlanPreviewCandidate);

describe('previewDeferredObjectivePlan', () => {
  it('keeps charged energy when editing the same scheduled goal', () => {
    const candidate = {
      kind: 'energy', enforcement: 'soft', targetEnergyKWh: 6, deadlineAtMs: DEADLINE_NEAR_MS,
      scheduleSource: { id: 'weekday-charge', name: 'Weekday charge' },
    } as const;
    const ctx: PreviewContext = {
      device: buildEvDevice(), powerTracker: buildEvPowerTracker(), dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true, capacitySettings: { limitKw: 10, marginKw: 0 },
      settings: { objectivesByDeviceId: { 'ev-1': { ...candidate, enabled: true } } },
      getDeliveredEnergyKWh: () => 2,
    };
    expect(runPreview({ deviceId: 'ev-1', candidate, ctx }).energyEstimateKWh).toBe(4);
    const { scheduleSource: _previousSchedule, ...newCandidate } = candidate;
    expect(runPreview({ deviceId: 'ev-1', candidate: newCandidate, ctx }).energyEstimateKWh).toBe(6);
  });

  it('books eligible EV energy against native prices without a household cap or budget in price control', () => {
    const candidate = evCandidate();
    const device = buildEvDevice();
    const ctx: PreviewContext = {
      device, powerTracker: buildEvPowerTracker(), dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 0.1, marginKw: 0, gridImportLimitKw: 0.1 },
    };
    const getOperatingMode = vi.fn(() => ({ mode: 'price_only' as const, generation: 1 }));
    const getGrossBackgroundKwh = vi.fn(() => 3);
    const prices = priceHorizonBuilderFor(ctx.dailyBudgetSnapshot);
    const requestedBases: string[] = [];
    const buildPriceHorizon: TaskEvaluationSource['buildPriceHorizon'] = (startMs, endMs, basis) => {
      requestedBases.push(basis);
      return prices(startMs, endMs);
    };
    const metered = runPreview({ deviceId: device.id, candidate, ctx });
    const price = runPreview({ deviceId: device.id, candidate, ctx: {
      ...ctx, getOperatingMode, buildPriceHorizon, getGrossBackgroundKwh,
      capacitySettings: {
        ...ctx.capacitySettings,
        tariffSchedule: { fingerprint: 'ignored-tariff', at: () => 0.1, transitions: () => [] },
      },
    } });
    expect(getOperatingMode).toHaveBeenCalledTimes(1);
    expect(getGrossBackgroundKwh).not.toHaveBeenCalled();
    expect(new Set(requestedBases)).toEqual(new Set(['import']));
    expect(metered.scheduledHours).toEqual([]);
    expect(price.scheduledHours.length).toBeGreaterThan(0);
    expect(price.budgetRole).toBe('none');
  });

  it.each([
    { carId: 'car-1', chargerCapacity: 45, secondCapacity: 72, expected: 12 },
    { carId: 'car-2', chargerCapacity: 45, secondCapacity: 72, expected: 16 },
    { carId: 'car-2', chargerCapacity: 45, secondCapacity: undefined, expected: 10 },
    { carId: null, chargerCapacity: 45, secondCapacity: 72, expected: 10 },
    { carId: null, chargerCapacity: undefined, secondCapacity: 72, expected: 4 },
  ])('estimates $expected kWh with car $carId and charger capacity $chargerCapacity',
    ({ carId, chargerCapacity, secondCapacity, expected }) => {
      const capacities: Record<string, number | undefined> = {
        'ev-1': chargerCapacity, 'car-1': 54, 'car-2': secondCapacity,
      };
      const ctx: PreviewContext = {
        device: buildEvDevice({ ...(carId ? { associatedCar: { carId } } : {}) }),
        evSmartTaskSettings: (id) => ({ usableBatteryKWh: capacities[id] }),
        powerTracker: buildEvPowerTracker(),
        dailyBudgetSnapshot: buildSnapshot(),
        priceOptimizationEnabled: true,
        capacitySettings: { limitKw: 10, marginKw: 0 },
      };
      const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx });
      expect(estimate.energyEstimateKWh).toBeCloseTo(expected, 3);
    });

  it.each([null, 1] as const)('uses the held cap only before month-end with grid limit %s', (gridImportLimitKw) => {
    const monthEndMs = Date.parse('2026-09-30T22:00:00Z');
    const nowMs = monthEndMs - 2 * 60_000;
    const deadlineAtMs = monthEndMs + HOUR_MS;
    const estimate = runPreview({
      deviceId: 'ev-1',
      candidate: evCandidate({ deadlineAtMs }),
      ctx: {
        nowMs,
        buildPriceHorizon: () => [{ startMs: nowMs, endMs: deadlineAtMs, price: 1, moneyPrice: 1 }],
        device: buildEvDevice({ stateOfCharge: stateOfChargeFixture({ percent: 40, observedAtMs: nowMs }) }),
        powerTracker: buildEvPowerTracker(),
        dailyBudgetSnapshot: null,
        priceOptimizationEnabled: true,
        capacitySettings: {
          limitKw: 0.5, marginKw: 0, periodMinutes: 15, gridImportLimitKw,
          monthPeak: { limitKw: 3, endsAtMs: monthEndMs },
        },
      },
    });
    if (gridImportLimitKw !== null) {
      expect(estimate.scheduledHours).toEqual([]);
      return;
    }
    // The 1 kW rung can run for the two minutes left this month. After
    // midnight, the 0.5 kW average cap gives it another 0.5 kWh over one hour.
    expect(estimate.scheduledHours).toEqual([expect.objectContaining({
      startsAtMs: nowMs, endsAtMs: deadlineAtMs, plannedKWh: expect.closeTo(0.5 + 1 / 30, 3),
    })]);
  });

  it.each([
    [true, 'waiting_for_car'],
    [false, 'progress_stale'],
  ] as const)('distinguishes car identification from missing battery telemetry (%s)', (waiting, reason) => {
    const estimate = runPreview({
      deviceId: 'ev-1',
      candidate: evCandidate(),
      ctx: {
        device: buildEvDevice({ waitingForCarAssociation: waiting, stateOfCharge: undefined }),
        powerTracker: buildEvPowerTracker(),
        dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 48 }, () => 5) }),
        priceOptimizationEnabled: true,
        capacitySettings: { limitKw: 10, marginKw: 0 },
      },
    });
    expect(estimate.status).toBe('unavailable');
    expect(estimate.unavailableReason).toBe(reason);
  });

  // A lower-priority EV candidate beside a higher-priority EV task under a 1.5 kW
  // limit: both plan at the same 1 kW rung, so they cannot share an hour.
  const previewBesideHigherTask = (deadlineAtMs: number) => {
    const candidate = evCandidate({ deadlineAtMs });
    const highDevice = buildEvDevice({ priority: 1 });
    const lowDevice = buildEvDevice({ id: 'ev-2', name: 'Second EV', priority: 2 });
    const profile = buildEvPowerTracker().objectiveProfiles?.['ev-1'];
    return runPreview({
      deviceId: 'ev-2',
      candidate,
      ctx: {
        device: lowDevice,
        devices: [highDevice, lowDevice],
        settings: buildSettings({ deviceId: 'ev-1', candidate: evCandidate({ deadlineAtMs: NOW_MS + 5 * HOUR_MS }) }),
        powerTracker: buildEvPowerTracker({ objectiveProfiles: { 'ev-1': profile!, 'ev-2': profile! } }),
        dailyBudgetSnapshot: buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) }),
        priceOptimizationEnabled: true,
        capacitySettings: { limitKw: 1.5, marginKw: 0 },
      },
    });
  };

  it('names higher-priority load, not time, when the window fits the need on its own', () => {
    const estimate = previewBesideHigherTask(NOW_MS + 5 * HOUR_MS);
    expect(estimate.status).toBe('at_risk');
    expect(estimate.floorShortfallCause).toBe('higher_priority_load');
    expect(resolveSmartTaskPreviewStatusCopy(estimate))
      .toBe('At risk. Other devices use the power your limit allows before the deadline.');
  });

  it('keeps the time cause for a window shorter than the need, whatever runs above it', () => {
    const estimate = previewBesideHigherTask(DEADLINE_TIGHT_MS);
    // Planning without the task above still misses, so the overlay does not
    // attribute the shortfall to it.
    expect(estimate.status).toBe('cannot_meet');
    expect(estimate.floorShortfallCause).toBe('time_capacity');
    expect(resolveSmartTaskPreviewStatusCopy(estimate)).not.toContain('Other devices');
  });

  it('plans a lower-priority candidate against higher-priority smart-task reservations', () => {
    const deadlineAtMs = NOW_MS + 5 * HOUR_MS;
    const candidate = evCandidate({ deadlineAtMs });
    const highDevice = buildEvDevice({ priority: 1 });
    const lowDevice = buildEvDevice({ id: 'ev-2', name: 'Second EV', priority: 2 });
    const profile = buildEvPowerTracker().objectiveProfiles?.['ev-1'];
    const snapshot = buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) });
    const estimate = runPreview({
      deviceId: 'ev-2',
      candidate,
      ctx: {
        device: lowDevice,
        devices: [highDevice, lowDevice],
        settings: buildSettings({ deviceId: 'ev-1', candidate }),
        powerTracker: buildEvPowerTracker({ objectiveProfiles: { 'ev-1': profile!, 'ev-2': profile! } }),
        dailyBudgetSnapshot: snapshot,
        priceOptimizationEnabled: true,
        capacitySettings: { limitKw: 1.5, marginKw: 0 },
      },
    });
    const [highDiagnostic] = buildDeferredObjectiveDiagnostics({
      hasObservedTask: () => false,
      hasSolarProduction: false,
      nowMs: NOW_MS,
      timeZone: 'UTC',
      devices: [highDevice],
      settings: buildSettings({ deviceId: 'ev-1', candidate }),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: snapshot,
      priceOptimizationEnabled: true,
      activePlans: createEmptyActivePlans(),
      powerLimits: capacityOnlyPowerLimits(1.5),
    });
    // kWh the high task promises per hour; a 0 kWh booking reserves nothing.
    const highKWhByHour = new Map(hoursWithPlannedEnergy(buildHoursFromHorizonPlan(highDiagnostic!.evaluation) ?? [])
      .map((hour) => [hour.startsAtMs, hour.plannedKWh]));

    expect(estimate.status).toBe('at_risk');
    // Both EVs plan at the same 1 kW rung and the 1.5 kW limit cannot hold the two
    // together, so in any hour they share their energy must fit one after the
    // other: kWh at 1 kW is hours of draw.
    expect(estimate.scheduledHours.every((hour) => (
      (highKWhByHour.get(hour.startsAtMs) ?? 0) + hour.plannedKWh <= 1 + 1e-6
    ))).toBe(true);
  });

  // The planning ceiling, never a persisted hard cap that is switched off,
  // decides whether two EVs on the same 1 kW rung may share an hour. The daily
  // budget is off, so the ceiling is the only cap on an hour.
  const ceilingContention = (capacitySettings: PreviewContext['capacitySettings']): boolean => {
    const deadlineAtMs = NOW_MS + 5 * HOUR_MS;
    const candidate = evCandidate({ deadlineAtMs });
    const highDevice = buildEvDevice({ priority: 1 });
    const lowDevice = buildEvDevice({ id: 'ev-2', name: 'Second EV', priority: 2 });
    const profile = buildEvPowerTracker().objectiveProfiles?.['ev-1'];
    const priced = buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) });
    const snapshot: DailyBudgetUiPayload = {
      ...priced,
      days: Object.fromEntries(Object.entries(priced.days).map(([key, day]) => [
        key, { ...day, budget: { ...day.budget, enabled: false } },
      ])),
    };
    const estimate = runPreview({
      deviceId: 'ev-2',
      candidate,
      ctx: {
        device: lowDevice,
        devices: [highDevice, lowDevice],
        settings: buildSettings({ deviceId: 'ev-1', candidate }),
        powerTracker: buildEvPowerTracker({ objectiveProfiles: { 'ev-1': profile!, 'ev-2': profile! } }),
        dailyBudgetSnapshot: snapshot,
        priceOptimizationEnabled: true,
        capacitySettings,
      },
    });
    const [highDiagnostic] = buildDeferredObjectiveDiagnostics({
      hasObservedTask: () => false,
      hasSolarProduction: false,
      nowMs: NOW_MS,
      timeZone: 'UTC',
      devices: [highDevice],
      settings: buildSettings({ deviceId: 'ev-1', candidate }),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: snapshot,
      priceOptimizationEnabled: true,
      activePlans: createEmptyActivePlans(),
      powerLimits: previewPowerLimits(capacitySettings),
    });
    const highKWhByHour = new Map(hoursWithPlannedEnergy(buildHoursFromHorizonPlan(highDiagnostic!.evaluation) ?? [])
      .map((hour) => [hour.startsAtMs, hour.plannedKWh]));
    expect(highKWhByHour.size).toBeGreaterThan(0);
    // kWh at 1 kW is hours of draw: above 1 kWh in an hour, both charged at once.
    return estimate.scheduledHours.some((hour) => (
      (highKWhByHour.get(hour.startsAtMs) ?? 0) + hour.plannedKWh > 1 + 1e-6
    ));
  };

  it('lets two EVs share an hour under a 10 kW hard cap, and not under a 1.5 kW one', () => {
    // Capacity-only: the ceiling is the hard cap minus its margin, as it always was.
    expect(ceilingContention({ limitKw: 10, marginKw: 0 })).toBe(true);
    expect(ceilingContention({ limitKw: 1.5, marginKw: 0 })).toBe(false);
  });

  it('reserves no room under a switched-off hard cap when no power limit is enabled', () => {
    expect(ceilingContention({ limitKw: 1.5, marginKw: 0, capacityEnabled: false, gridImportLimitKw: null }))
      .toBe(true);
  });

  // Grid limit targeting 1.5 kW: a 10 kW hard cap must not let the two EVs share
  // an hour, whether Capacity limit is off or on (the lower grid ceiling binds).
  it.each([
    { name: 'Capacity limit off', capacityEnabled: false },
    { name: 'both limits on', capacityEnabled: true },
  ])('plans against the grid import target, not a 10 kW hard cap ($name)', ({ capacityEnabled }) => {
    expect(ceilingContention({ limitKw: 10, marginKw: 0, capacityEnabled, gridImportLimitKw: 1.5 / 0.95 })).toBe(false);
  });

  // A 1 kW rung under a 0.9 kW grid limit (target 0.855 kW): with nothing
  // exporting it can never run, so the preview plans nothing. In a PV home export
  // can lift live headroom past the target, so the preview keeps the rung.
  it.each([
    { name: 'no solar production', hasSolarProduction: false, plans: false },
    { name: 'solar production', hasSolarProduction: true, plans: true },
  ])('cuts the ladder at the grid import target only with $name', ({ hasSolarProduction, plans }) => {
    const estimate = runPreview({
      deviceId: 'ev-1',
      candidate: evCandidate({ deadlineAtMs: DEADLINE_FAR_MS }),
      ctx: {
        device: buildEvDevice(),
        powerTracker: buildEvPowerTracker(),
        dailyBudgetSnapshot: buildSnapshot(),
        priceOptimizationEnabled: true,
        capacitySettings: { limitKw: 10, marginKw: 0, capacityEnabled: false, gridImportLimitKw: 0.9 },
        hasSolarProduction,
      },
    });
    expect(estimate.scheduledHours.length > 0).toBe(plans);
    if (!plans) expect(estimate.status).toBe('cannot_meet');
  });

  it('keeps a missing higher commitment ahead of a compacted preview candidate', () => {
    const deadlineAtMs = NOW_MS + 5 * HOUR_MS;
    const candidate = evCandidate({ deadlineAtMs });
    const highDevice = buildEvDevice({ id: 'z-high', name: 'Higher EV', priority: 1 });
    const compactedLow = buildEvDevice({ id: 'a-low', name: 'Lower EV', priority: 1 });
    const settings = buildSettings({ deviceId: 'z-high', candidate });
    const profile = buildEvPowerTracker().objectiveProfiles?.['ev-1'];
    const powerTracker = buildEvPowerTracker({
      objectiveProfiles: { 'z-high': profile!, 'a-low': profile! },
    });
    const dailyBudgetSnapshot = buildSnapshot({ prices: Array.from({ length: 24 }, () => 5) });
    const [highDiagnostic] = buildDeferredObjectiveDiagnostics({
      hasObservedTask: () => false,
      hasSolarProduction: false,
      nowMs: NOW_MS,
      timeZone: 'UTC',
      devices: [highDevice],
      settings,
      powerTracker,
      dailyBudgetSnapshot,
      priceOptimizationEnabled: true,
      powerLimits: capacityOnlyPowerLimits(1.5),
      getPrioritiesForDevices: createFixturePriorityQuery([
        { id: 'z-high', priority: 1 }, { id: 'a-low', priority: 2 },
      ]),
    });
    const { recorder } = buildRecorder();
    recorder.observe([highDiagnostic!], NOW_MS);
    const activePlans = recorder.getPlanningSnapshot();
    const highHours = new Set(
      hoursWithPlannedEnergy(activePlans.plansByDeviceId['z-high']?.latest?.hours ?? []).map((hour) => hour.startsAtMs),
    );

    const estimate = runPreview({
      deviceId: 'a-low',
      candidate,
      ctx: {
        device: compactedLow,
        devices: [compactedLow],
        settings,
        activePlans,
        getPrioritiesForDevices: createFixturePriorityQuery([
          { id: 'z-high', priority: 1 }, { id: 'a-low', priority: 2 },
        ]),
        powerTracker,
        dailyBudgetSnapshot,
        priceOptimizationEnabled: true,
        capacitySettings: { limitKw: 1.5, marginKw: 0 },
      },
    });

    expect(estimate.scheduledHours.every((hour) => !highHours.has(hour.startsAtMs))).toBe(true);

    // Live evaluation has observed the device disappear and its grace expire.
    // Repeated previews consume that same history instead of starting a new grace.
    const allocationRoster = new TaskAllocationRoster(() => new Date(NOW_MS));
    allocationRoster.observe([highDevice, compactedLow], NOW_MS, () => false);
    allocationRoster.observe([compactedLow], NOW_MS + 30_000, () => false);
    const afterGrace: PreviewContext = {
      device: compactedLow,
      devices: [compactedLow],
      nowMs: NOW_MS + ELIGIBILITY_ABANDON_GRACE_MS + 1,
      allocationRoster,
      settings,
      activePlans,
      getPrioritiesForDevices: createFixturePriorityQuery([
        { id: 'z-high', priority: 1 }, { id: 'a-low', priority: 2 },
      ]),
      powerTracker,
      dailyBudgetSnapshot,
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 1.5, marginKw: 0 },
    };
    const withoutHigherTask = runPreview({
      deviceId: 'a-low', candidate,
      ctx: { ...afterGrace, settings: { objectivesByDeviceId: {} }, activePlans: createEmptyActivePlans() },
    });
    expect(withoutHigherTask.scheduledHours.length).toBeGreaterThan(0);
    for (let index = 0; index < 2; index += 1) {
      const released = runPreview({ deviceId: 'a-low', candidate, ctx: afterGrace });
      expect(released.scheduledHours).toEqual(withoutHigherTask.scheduledHours);
    }
  });

  it('projects an on-track EV candidate with scheduled hours, finish, energy, and cost', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx });

    expect(estimate.status).toBe('on_track');
    expect(estimate.scheduledHours.length).toBeGreaterThan(0);
    expect(estimate.scheduledHours).toEqual(
      [...estimate.scheduledHours].sort((a, b) => a.startsAtMs - b.startsAtMs),
    );
    expect(estimate.projectedFinishAtMs).not.toBeNull();
    // 20% remaining × 0.2 kWh/% = 4 kWh expected.
    expect(estimate.energyEstimateKWh).toBeCloseTo(4, 3);
    expect(estimate.costEstimate).not.toBeNull();
    expect(estimate.costEstimate).toBeGreaterThan(0);
    // `costEstimate` is a TOTAL amount, so its unit must be a money unit, never
    // a per-kWh rate: the "øre/kWh" rate label is converted down to "øre".
    expect(estimate.costUnit).toBe('øre');
    expect(estimate.costUnit).not.toMatch(/\/kwh/i);
  });

  it('previews the later primary hours for an EV departure preference', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(), powerTracker: buildEvPowerTracker(), dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true, capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const ordinary = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx });
    const latest = runPreview({ deviceId: 'ev-1', candidate: evCandidate({ departureMode: 'latest' }), ctx });
    expect(latest.status).toBe('on_track');
    expect(latest.scheduledHours[0]?.startsAtMs).toBeGreaterThan(ordinary.scheduledHours[0]?.startsAtMs ?? Infinity);
  });

  it('previews a credible minimum-current window for a compatible charger', () => {
    const device = buildEvDevice();
    const ctx: PreviewContext = {
      device: {
        ...device,
        controlAdapter: { currentControl: 'built_in',
          activationEnabled: true },
        steppedLoadProfile: { steps: [
          { id: 'off', planningPowerW: 0, planningCurrentA: 0 },
          { id: '6a', planningPowerW: 1380, planningCurrentA: 6 },
          { id: '16a', planningPowerW: 3680, planningCurrentA: 16 },
        ] },
      } as ObjectivePlanDeviceFixture,
      powerTracker: buildEvPowerTracker(), dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true, capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: device.id, candidate: evCandidate({ departureMode: 'preheat' }), ctx });
    expect(estimate.status).toBe('on_track');
    expect(estimate.departureTail).toMatchObject({
      kind: 'scheduled', startsAtMs: DEADLINE_FAR_MS - HOUR_MS,
    });
  });

  it('emits an hourly priceSeries across the window, aligned with scheduled hours, labelled with the rate unit', () => {
    const prices = [
      10, 9, 8, 7, 6, 5, 6, 7, 8, 12, 16, 20,
      18, 15, 13, 14, 17, 22, 26, 24, 20, 16, 13, 11,
    ];
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot({ prices }),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx });

    const series = estimate.priceSeries ?? [];
    expect(series.length).toBeGreaterThan(0);
    // Ascending by start, and strictly inside the [now, deadline) window.
    for (let index = 1; index < series.length; index += 1) {
      expect(series[index].startsAtMs).toBeGreaterThan(series[index - 1].startsAtMs);
    }
    expect(series[series.length - 1].startsAtMs).toBeLessThan(DEADLINE_FAR_MS);
    // The widget highlights chosen hours by intersecting `startsAtMs`, so every
    // scheduled hour MUST appear in the price curve — otherwise the band/dots
    // would never line up with the line.
    const starts = new Set(series.map((point) => point.startsAtMs));
    for (const hour of estimate.scheduledHours) {
      expect(starts.has(hour.startsAtMs)).toBe(true);
    }
  });

  it('draws the curve at the planning price and keeps the cost on the money price', () => {
    // A prosumer self-consuming solar plans on `budgetPrice`, not `total`. The
    // curve shows the price the allocator ranked on, so halving every planning
    // price halves the curve and leaves the ranking, and the schedule, unchanged.
    // The cost is money and must match the saved task's estimate, so it stays.
    const base: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const moneyPriced = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx: base });
    const planningPriced = runPreview({
      deviceId: 'ev-1', candidate: evCandidate(), ctx: { ...base, planningPriceScale: 0.5 },
    });

    expect(planningPriced.scheduledHours).toEqual(moneyPriced.scheduledHours);
    expect(moneyPriced.costEstimate).not.toBeNull();
    expect(planningPriced.costEstimate).toBe(moneyPriced.costEstimate);
    const moneyByHour = new Map((moneyPriced.priceSeries ?? []).map((point) => [point.startsAtMs, point.price]));
    expect(planningPriced.priceSeries?.length).toBeGreaterThan(0);
    for (const point of planningPriced.priceSeries ?? []) {
      expect(point.price).toBeCloseTo((moneyByHour.get(point.startsAtMs) ?? 0) / 2, 6);
    }
  });

  it('omits priceSeries when the projection is unavailable (no snapshot)', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: null,
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx });

    expect(estimate.status).toBe('unavailable');
    expect(estimate.unavailableReason).toBe('missing_prices');
    expect(estimate.priceSeries).toBeUndefined();
  });

  // ── At-limit honesty signal (atPowerLimitNow) ─────────────────────────────
  // The in-isolation preview is optimistic about headroom. `atPowerLimitNow`
  // corrects its "runs now" implication with a measured FACT: the candidate is
  // scheduled in the current clock hour AND the measured whole-home draw is
  // already at an enabled limit (the physical hard cap, or the grid import
  // limit), which it names.
  const CURRENT_HOUR_START_MS = Math.floor(NOW_MS / HOUR_MS) * HOUR_MS;

  it('flags the hard cap when the current hour is scheduled and measured draw is at the hard cap', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker({ lastPowerW: 10_000, lastTimestamp: NOW_MS }),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    // A tight deadline forces the planner to schedule the current hour.
    const estimate = runPreview({
      deviceId: 'ev-1', candidate: evCandidate({ deadlineAtMs: DEADLINE_TIGHT_MS }), ctx,
    });
    expect(estimate.scheduledHours.some((hour) => hour.startsAtMs === CURRENT_HOUR_START_MS)).toBe(true);
    expect(estimate.atPowerLimitNow).toBe('capacity');
  });

  it('does not flag a limit when measured draw is comfortably below the hard cap', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker({ lastPowerW: 2_000, lastTimestamp: NOW_MS }),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({
      deviceId: 'ev-1', candidate: evCandidate({ deadlineAtMs: DEADLINE_TIGHT_MS }), ctx,
    });
    expect(estimate.atPowerLimitNow).toBeUndefined();
  });

  // The regression that made this pair of inputs necessary: the at-cap flag (then `atCapNow`) briefly
  // shared the probes' input, so a home with a safety margin saw "your hard cap
  // is maxed out" fire one margin early. The cap is physical and does not move
  // when the margin does.
  it('measures the hard cap itself, not the pace the probes run at', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      // 9.0 kW: above the 8 kW pace a 2 kW margin leaves, below the 10 kW cap.
      powerTracker: buildEvPowerTracker({ lastPowerW: 9_000, lastTimestamp: NOW_MS }),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 2 },
    };
    const estimate = runPreview({
      deviceId: 'ev-1', candidate: evCandidate({ deadlineAtMs: DEADLINE_TIGHT_MS }), ctx,
    });
    expect(estimate.scheduledHours.some((hour) => hour.startsAtMs === CURRENT_HOUR_START_MS)).toBe(true);
    expect(estimate.atPowerLimitNow).toBeUndefined();
  });

  it('claims the limit off the last whole-home reading, however old', () => {
    // The last reading holds until the next one. A meter that went silent is
    // `lib/power`'s to escalate; the preview does not re-judge its freshness.
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker({ lastPowerW: 10_000, lastTimestamp: NOW_MS - 10 * 60 * 1000 }),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({
      deviceId: 'ev-1', candidate: evCandidate({ deadlineAtMs: DEADLINE_TIGHT_MS }), ctx,
    });
    expect(estimate.atPowerLimitNow).toBe('capacity');
  });

  // A switched-off Capacity limit keeps its persisted hard cap, but the note must
  // never blame it: with no enabled limit there is nothing to be pressed against,
  // and with a grid import limit on, that is the limit the draw reaches.
  const atLimitFor = (
    lastPowerW: number,
    capacitySettings: PreviewContext['capacitySettings'],
  ) => runPreview({
    deviceId: 'ev-1',
    candidate: evCandidate({ deadlineAtMs: DEADLINE_TIGHT_MS }),
    ctx: {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker({ lastPowerW, lastTimestamp: NOW_MS }),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings,
    },
  }).atPowerLimitNow;

  it('compares current draw to the held cap for the at-limit warning', () => {
    const limits = { limitKw: 5, marginKw: 0.25, periodMinutes: 15 as const };
    expect(atLimitFor(5_500, limits)).toBe('capacity');
    expect(atLimitFor(5_500, {
      ...limits, monthPeak: { limitKw: 7, endsAtMs: NOW_MS + HOUR_MS },
    })).toBeUndefined();
    expect(atLimitFor(7_000, {
      ...limits, monthPeak: { limitKw: 7, endsAtMs: NOW_MS + HOUR_MS },
    })).toBe('capacity');
  });

  it('measures current draw against the monthly hard cap while it applies', () => {
    const limits = { limitKw: 10, marginKw: 0.3 };
    expect(atLimitFor(5_000, { ...limits, monthlyCapacityChoice: { startsAtMs: Date.parse('2025-12-31T23:00:00Z'), endsAtMs: Date.parse('2026-01-31T23:00:00Z'), limitKw: 5 } })).toBe('capacity');
    expect(atLimitFor(5_000, { ...limits, monthlyCapacityChoice: { startsAtMs: Date.parse('2025-11-30T23:00:00Z'), endsAtMs: Date.parse('2025-12-31T23:00:00Z'), limitKw: 5 } })).toBeUndefined();
  });

  it('flags no limit at a switched-off hard cap when no power limit is enabled', () => {
    expect(atLimitFor(10_000, {
      limitKw: 10, marginKw: 0, capacityEnabled: false, gridImportLimitKw: null,
    })).toBeUndefined();
  });

  it('names the grid import limit once import reaches its target, where live control holds it', () => {
    // 7.4 kW limit: target 7.03 kW. 7.05 kW is past the target but below 98% of
    // the limit (7.25 kW), a level live control keeps import from reaching.
    expect(atLimitFor(7_050, {
      limitKw: 10, marginKw: 0.2, capacityEnabled: false, gridImportLimitKw: 7.4,
    })).toBe('grid');
    expect(atLimitFor(7_000, {
      limitKw: 10, marginKw: 0.2, capacityEnabled: false, gridImportLimitKw: 7.4,
    })).toBeUndefined();
  });

  it('names the lower of the two limits when both are enabled', () => {
    expect(atLimitFor(7_300, {
      limitKw: 10, marginKw: 0.2, capacityEnabled: true, gridImportLimitKw: 7.4,
    })).toBe('grid');
    expect(atLimitFor(10_000, {
      limitKw: 10, marginKw: 0.2, capacityEnabled: true, gridImportLimitKw: 17,
    })).toBe('capacity');
  });

  // A 3x20 A fuse carries 13.8 kW: with no Grid import limit set, the note names
  // the main fuse, never a grid import limit the owner did not set.
  it('names the main fuse when its total sets the ceiling', () => {
    const fuse = { kind: 'on', limitKw: 13.8, source: 'main_fuse' } as const;
    expect(atLimitFor(13_200, {
      limitKw: 20, marginKw: 0.2, capacityEnabled: false, gridImportLimitKw: null, gridImportCeiling: fuse,
    })).toBe('main_fuse');
    expect(atLimitFor(13_000, {
      limitKw: 20, marginKw: 0.2, capacityEnabled: false, gridImportLimitKw: null, gridImportCeiling: fuse,
    })).toBeUndefined();
  });

  // ── Granted rescue permissions (honest "Extra permissions" summary) ────────
  // The producer is handed the ALREADY-GATED candidate (the caller runs
  // `AppSmartTaskApi.gateCandidateExtraPermissions` first), so it reflects the surviving
  // permission set verbatim. A non-eligible device's gated candidate carries
  // only `exemptFromBudget`, so the summary must NOT claim the boost.
  it('reflects both granted rescue permissions when the gated candidate carries both', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({
      deviceId: 'ev-1',
      candidate: evCandidate({ rescue: { exemptFromBudget: 'always', limitLowerPriorityDevices: 'always' } }),
      ctx,
    });
    expect(estimate.grantedRescuePermissions).toEqual({
      exemptFromBudget: true,
      limitLowerPriorityDevices: true,
      pauseLowerPriorityDevices: false,
    });
  });

  it('reports limitLowerPriorityDevices:false when the gate dropped the boost (non-eligible device)', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    // The gate keeps only `exemptFromBudget` for a device that can't use the boost.
    const estimate = runPreview({
      deviceId: 'ev-1',
      candidate: evCandidate({ rescue: { exemptFromBudget: 'always' } }),
      ctx,
    });
    expect(estimate.grantedRescuePermissions).toEqual({
      exemptFromBudget: true,
      limitLowerPriorityDevices: false,
      pauseLowerPriorityDevices: false,
    });
  });

  it('omits grantedRescuePermissions when the candidate carries no rescue permissions', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx });
    expect(estimate.grantedRescuePermissions).toBeUndefined();
  });

  it('projects an on-track temperature candidate as an estimate', () => {
    const ctx: PreviewContext = {
      device: buildTemperatureDevice(),
      powerTracker: buildTemperaturePowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'heater-1', candidate: temperatureCandidate(), ctx });

    expect(estimate.status).toBe('on_track');
    expect(estimate.scheduledHours.length).toBeGreaterThan(0);
    // 10°C remaining × 0.8 kWh/°C = 8 kWh.
    expect(estimate.energyEstimateKWh).toBeCloseTo(8, 3);
    expect(estimate.projectedFinishAtMs).not.toBeNull();
  });

  it.each([
    { daytimeBackground: 3, deadline: Date.UTC(2026, 0, 2, 5), expectsDaytime: false, expectsEnergy: true },
    { daytimeBackground: 0, deadline: Date.UTC(2026, 0, 2, 5), expectsDaytime: true, expectsEnergy: true },
    { daytimeBackground: 3, deadline: Date.UTC(2026, 0, 1, 18, 30), expectsDaytime: false, expectsEnergy: false },
  ])('plans floor heating with Daily budget off, daytime background $daytimeBackground, deadline $deadline',
    ({ daytimeBackground, deadline, expectsDaytime, expectsEnergy }) => {
      const transition = Date.UTC(2026, 0, 1, 19); // 20:00 local standard time
      const priceSnapshot = buildSnapshot({ prices: Array.from({ length: 24 }, (_, hour) => (
        hour >= 17 && hour < 19 ? 1 : 5
      )) });
      const dailyBudgetSnapshot = {
        ...priceSnapshot,
        days: Object.fromEntries(Object.entries(priceSnapshot.days).map(([key, day]) => [
          key, { ...day, budget: { ...day.budget, enabled: false } },
        ])),
      };
      const getGrossBackgroundKwh = (hour: number) => hour >= 17 && hour < 19 ? daytimeBackground : 0;
      const capacitySettings = {
        limitKw: 9, marginKw: 0, tariffSchedule: {
          at: (atMs: number) => atMs < transition ? 3 : 9,
          transitions: (start: number, end: number) => transition > start && transition < end ? [transition] : [],
          fingerprint: 'synthetic-static-3-9',
        },
      };
      const device = buildTemperatureDevice();
      const candidate = temperatureCandidate({ deadlineAtMs: deadline });
      const powerTracker = buildTemperaturePowerTracker();
      const estimate = runPreview({
        deviceId: device.id, candidate, ctx: {
          device, capacitySettings, powerTracker, getGrossBackgroundKwh, dailyBudgetSnapshot,
          priceOptimizationEnabled: true,
        },
      });
      const scheduled = hoursWithPlannedEnergy(estimate.scheduledHours);
      expect(scheduled.some((hour) => hour.startsAtMs < transition)).toBe(expectsDaytime);
      expect(scheduled.length > 0).toBe(expectsEnergy);
      expect(scheduled.every((hour) => hour.endsAtMs <= deadline)).toBe(true);

      const diagnostics = buildDeferredObjectiveDiagnostics({
        hasObservedTask: () => false, hasSolarProduction: false, nowMs: NOW_MS, timeZone: 'UTC',
        devices: [device], settings: buildSettings({ deviceId: device.id, candidate }),
        powerTracker, dailyBudgetSnapshot, priceOptimizationEnabled: true,
        powerLimits: previewPowerLimits(capacitySettings),
        tariffBackground: {
          timeZone: 'UTC', grossKwhByHour: Array.from({ length: 24 }, (_, hour) => getGrossBackgroundKwh(hour)),
        },
      });
      const { recorder } = buildRecorder();
      recorder.observe(diagnostics, NOW_MS);
      const committed = recorder.getActivePlansSnapshot().plansByDeviceId[device.id]?.latest?.hours ?? [];
      expect(hoursWithPlannedEnergy(committed).map(({ startsAtMs, endsAtMs, plannedKWh }) => (
        { startsAtMs, endsAtMs, plannedKWh }
      ))).toEqual(scheduled.map(({ startsAtMs, endsAtMs, plannedKWh }) => ({ startsAtMs, endsAtMs, plannedKWh })));
    });

  it('tags unavailable as needs_observation when the device has no learned profile yet', () => {
    const ctx: PreviewContext = {
      // Prices ARE available and optimisation is on — the only thing missing is a
      // learned energy profile for this thermostat (no temperature bootstrap),
      // so resolveProfileEnergy returns objective_missing_capacity.
      device: buildTemperatureDevice(),
      powerTracker: { objectiveProfiles: {} } as PowerTrackerState,
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'heater-1', candidate: temperatureCandidate(), ctx });

    expect(estimate.status).toBe('unavailable');
    expect(estimate.unavailableReason).toBe('needs_observation');
    expect(estimate.scheduledHours).toEqual([]);
    expect(estimate.energyEstimateKWh).toBeNull();
  });

  it('tags unavailable as needs_observation for a thermal learned-rate device with no executable step', () => {
    const ctx: PreviewContext = {
      // Learned kWh/°C is present, but the device has no stepped profile, is
      // drawing nothing, and has no configured power, so resolveObjectiveSteps
      // is empty →
      // objective_missing_charge_rate. For a thermal device that is the same
      // "not observed yet" cold-start as missing_capacity.
      device: buildTemperatureDevice({
        steppedLoadProfile: undefined,
        currentDrawKw: 0,
        expectedPowerKw: undefined,
        planningPowerKw: undefined,
      }),
      powerTracker: buildTemperaturePowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'heater-1', candidate: temperatureCandidate(), ctx });

    expect(estimate.status).toBe('unavailable');
    expect(estimate.unavailableReason).toBe('needs_observation');
  });

  it('tags unavailable with the missing input when price-aware planning is off', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      // Optimisation off → policy horizon unavailable for a specific reason. This
      // is not a missing profile, but it still earns explicit copy instead of
      // falling through to the generic unavailable line.
      priceOptimizationEnabled: false,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx });

    expect(estimate.status).toBe('unavailable');
    expect(estimate.unavailableReason).toBe('price_feature_disabled');
  });

  it('previews a plan for a bare-connected charger (plugged_in) rather than tagging it unavailable', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice({ evChargingState: 'plugged_in' }),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx });

    // `plugged_in` is commandable, so the preview must not declare the task
    // unavailable — that is what made an EV deadline unmeetable by construction.
    expect(estimate.status).not.toBe('unavailable');
  });

  it('returns at_risk when the deadline forces the plan into its safety reserve', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate({ deadlineAtMs: DEADLINE_NEAR_MS }), ctx });

    expect(estimate.status).toBe('at_risk');
    expect(estimate.budgetRole).toBe('sole');
    expect(estimate.scheduledHours.length).toBeGreaterThan(0);
    expect(estimate.energyEstimateKWh).toBeCloseTo(4, 3);
  });

  it('returns cannot_meet when there is not enough time/capacity before the deadline', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate({ deadlineAtMs: DEADLINE_TIGHT_MS }), ctx });

    expect(estimate.status).toBe('cannot_meet');
    expect(estimate.budgetRole).toBe('contributing');
    // The floor cannot fit the full target, but the planner still books the
    // hours it can — energy needed is surfaced regardless.
    expect(estimate.energyEstimateKWh).toBeCloseTo(4, 3);
  });

  it('returns satisfied with no scheduled hours when the target is already met', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice({ stateOfCharge: stateOfChargeFixture({ percent: 80, observedAtMs: NOW_MS }) }),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx });

    expect(estimate.status).toBe('satisfied');
    expect(estimate.scheduledHours).toEqual([]);
    expect(estimate.energyEstimateKWh).toBe(0);
    expect(estimate.projectedFinishAtMs).toBeNull();
    expect(estimate.costEstimate).toBeNull();
  });

  it('returns unavailable when the device is not in the snapshot', () => {
    const ctx: PreviewContext = {
      device: undefined,
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx });

    expect(estimate.status).toBe('unavailable');
    expect(estimate.unavailableReason).toBe('missing_device');
    expect(estimate.scheduledHours).toEqual([]);
    expect(estimate.projectedFinishAtMs).toBeNull();
    expect(estimate.energyEstimateKWh).toBeNull();
    expect(estimate.energyExpectedKWh).toBeNull();
    expect(estimate.costEstimate).toBeNull();
  });

  it('returns unavailable when price-aware optimisation is disabled', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: false,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx });

    expect(estimate.status).toBe('unavailable');
    expect(estimate.unavailableReason).toBe('price_feature_disabled');
    expect(estimate.energyEstimateKWh).toBeNull();
  });

  it('omits the cost unit when no price is available for the scheduled buckets', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      // No snapshot → policy horizon unavailable → projection unavailable, so
      // there is no schedule to price.
      dailyBudgetSnapshot: null,
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx });

    expect(estimate.status).toBe('unavailable');
    expect(estimate.unavailableReason).toBe('missing_prices');
    expect(estimate.costEstimate).toBeNull();
    expect(estimate.costUnit).toBeUndefined();
  });

  it('passes a bare-currency rate label (Homey scheme) through to the cost unit unchanged', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
      // Homey Energy / Flow schemes expose an already-amount-shaped label
      // (a bare currency or the neutral fallback) — no "/kWh" to strip.
      priceRateLabel: 'NOK',
    };
    const estimate = runPreview({ deviceId: 'ev-1', candidate: evCandidate(), ctx });

    expect(estimate.costEstimate).not.toBeNull();
    expect(estimate.costUnit).toBe('NOK');
    expect(estimate.costUnit).not.toMatch(/\/kwh/i);
  });
});

// ── Fidelity regression: the preview's projection must match what the active-
// plan recorder persists for the SAME inputs, since both paths reuse the same
// diagnostic pipeline and schedule helpers. ─────────────────────────────────

describe('previewDeferredObjectivePlan fidelity vs activePlanRecorder', () => {
  it('persists the identification blocker separately from missing battery telemetry', () => {
    const diagnostics = buildDeferredObjectiveDiagnostics({
      hasObservedTask: () => false,
      hasSolarProduction: false,
      nowMs: NOW_MS,
      timeZone: 'UTC',
      devices: [buildEvDevice({ waitingForCarAssociation: true, stateOfCharge: undefined })],
      settings: buildSettings({ deviceId: 'ev-1', candidate: evCandidate() }),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      activePlans: createEmptyActivePlans(),
      powerLimits: previewPowerLimits({ limitKw: 10, marginKw: 0 }),
    });
    const { recorder } = buildRecorder();
    recorder.observe(diagnostics, NOW_MS);
    expect(recorder.getActivePlansSnapshot().plansByDeviceId['ev-1']).toMatchObject({
      pending: true,
      pendingReason: 'waiting_for_car',
      diagnosticReasonCode: 'objective_waiting_for_car',
      latest: null,
    });
  });

  const fidelityCases: ReadonlyArray<{
    name: string;
    deviceId: string;
    device: MeteredPlanInputDevice & Pick<ObjectiveDeviceInput, 'thermalDirection'>;
    powerTracker: PowerTrackerState;
    candidate: DeferredObjectivePlanPreviewCandidate;
  }> = [
    {
      name: 'EV SoC',
      deviceId: 'ev-1',
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      candidate: evCandidate(),
    },
    {
      name: 'temperature',
      deviceId: 'heater-1',
      device: buildTemperatureDevice(),
      powerTracker: buildTemperaturePowerTracker(),
      candidate: temperatureCandidate(),
    },
  ];

  it.each(fidelityCases)(
    'matches recorder hours, energy, and finish for a $name objective',
    ({ deviceId, device, powerTracker, candidate }) => {
      const dailyBudgetSnapshot = buildSnapshot();
      const capacitySettings = { limitKw: 10, marginKw: 0 };

      // Live path: build the diagnostic exactly as the plan cycle does, feed it
      // to the recorder, and read what it persists.
      const settings = buildSettings({ deviceId, candidate });
      const diagnostics = buildDeferredObjectiveDiagnostics({
      hasObservedTask: () => false,
        hasSolarProduction: false,
        nowMs: NOW_MS,
        timeZone: 'UTC',
        devices: [device],
        settings,
        powerTracker,
        dailyBudgetSnapshot,
        priceOptimizationEnabled: true,
        activePlans: createEmptyActivePlans(),
        powerLimits: previewPowerLimits(capacitySettings),
      });
      expect(diagnostics).toHaveLength(1);
      const diag = diagnostics[0]!;
      expect(readDiagnosticPlan(diag)).toBeDefined();

      const { recorder } = buildRecorder();
      recorder.observe(diagnostics, NOW_MS);
      const persisted = recorder.getActivePlansSnapshot().plansByDeviceId[deviceId];
      const recorderHours = persisted?.latest?.hours ?? [];
      const recorderEnergyKWh = persisted?.latest?.energyNeededKWh ?? null;
      const recorderFinishAtMs = resolveProjectedFinishAtMs(diag);
      // Sanity-check the recorder produced a non-trivial schedule from the
      // shared helper so the comparison below is meaningful.
      expect(recorderHours).toEqual(buildHoursFromHorizonPlan(diag.evaluation));
      expect(recorderHours.length).toBeGreaterThan(0);

      // Preview path: same inputs, no persisted state.
      const estimate = runPreview({
        deviceId,
        candidate,
        ctx: {
          device, powerTracker, dailyBudgetSnapshot, priceOptimizationEnabled: true,
          capacitySettings,
        },
      });

      // Scheduled hours must match exactly (same shared `buildHoursFromHorizonPlan`).
      expect(estimate.scheduledHours).toEqual(recorderHours);
      // Energy must match the persisted buffered figure exactly (same rounding).
      expect(estimate.energyEstimateKWh).toBe(recorderEnergyKWh);
      // Finish must match within a small tolerance.
      expect(estimate.projectedFinishAtMs).not.toBeNull();
      expect(Math.abs((estimate.projectedFinishAtMs ?? 0) - (recorderFinishAtMs ?? 0)))
        .toBeLessThanOrEqual(1000);
    },
  );
});

describe('buildDeferredObjectivePolicyWindowPrices', () => {
  // The price layer's horizon: epoch-hour starts with the hour's planning price.
  const horizon = (fromHour: number, prices: (number | null)[]) => prices.flatMap((price, index) => (
    price === null ? [] : [{ startMs: Date.UTC(2026, 0, 1, fromHour + index, 0), endMs: (Date.UTC(2026, 0, 1, fromHour + index, 0)) + 3_600_000, moneyPrice: price, price }]
  ));

  it('emits a dense, ascending, epoch-hour series across the window', () => {
    const series = buildDeferredObjectivePolicyWindowPrices(
      horizon(0, [10, 11, 12, 13, 14, 15, 16, 17, 18]),
      Date.UTC(2026, 0, 1, 2, 0),
      Date.UTC(2026, 0, 1, 8, 0),
    );
    expect(series.map((point) => point.startMs)).toEqual(
      Array.from({ length: 6 }, (_, index) => Date.UTC(2026, 0, 1, 2 + index, 0)),
    );
    expect(series.map((point) => point.price)).toEqual([12, 13, 14, 15, 16, 17]);
  });

  it('clips the in-progress period to now, matching scheduled coverage', () => {
    const series = buildDeferredObjectivePolicyWindowPrices(
      horizon(0, [10, 11, 12, 13]),
      Date.UTC(2026, 0, 1, 2, 5),
      Date.UTC(2026, 0, 1, 4, 0),
    );
    expect(series).toEqual([
      { startMs: Date.UTC(2026, 0, 1, 2, 5), endMs: Date.UTC(2026, 0, 1, 3, 0), price: 12 },
      { startMs: Date.UTC(2026, 0, 1, 3, 0), endMs: Date.UTC(2026, 0, 1, 4, 0), price: 13 },
    ]);
  });

  it('emits a dense null-price slot for an interior hour the horizon has no price for', () => {
    // The price layer drops an unpublished hour, so it must surface as a null
    // slot (the chart breaks the line; the x-axis stays true).
    const series = buildDeferredObjectivePolicyWindowPrices(
      horizon(2, [12, 13, null, 15, 16]),
      Date.UTC(2026, 0, 1, 2, 0),
      Date.UTC(2026, 0, 1, 7, 0),
    );
    const gap = series.find((point) => point.startMs === Date.UTC(2026, 0, 1, 4, 0));
    expect(gap).toBeDefined();
    expect(gap?.price).toBeNull();
    for (let index = 1; index < series.length; index += 1) {
      expect(series[index].startMs - series[index - 1].startMs).toBe(HOUR_MS);
    }
  });

  it('returns an empty series when no priced hour falls in the window', () => {
    expect(buildDeferredObjectivePolicyWindowPrices([], 0, HOUR_MS)).toEqual([]);
    const series = buildDeferredObjectivePolicyWindowPrices(
      horizon(0, [10, 11]),
      Date.UTC(2025, 11, 31, 0, 0),
      Date.UTC(2025, 11, 31, 6, 0),
    );
    expect(series).toEqual([]);
  });
});

describe('estimateSmartTaskQuickTargets against the preview pipeline', () => {
  it('times each EV target on the real planner: on_track at its deadline, later for higher targets', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice(),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    const read = estimateSmartTaskQuickTargets('ev_soc', [50, 70, 80, 100], (candidate) => (
      runPreview({ deviceId: 'ev-1', candidate, ctx })
    ), NOW_MS);
    expect(read.state).toBe('ready');
    if (read.state !== 'ready') return;
    expect(read.targets.length).toBeGreaterThan(0);
    for (const target of read.targets) expect(target.estimate.status).toBe('on_track');
    const deadlines = read.targets.map((target) => target.deadlineAtMs);
    expect(deadlines).toEqual([...deadlines].sort((a, b) => a - b));
    // The slack leaves room: the plan finishes before the deadline it was given.
    for (const target of read.targets) {
      expect(target.estimate.projectedFinishAtMs).not.toBeNull();
      expect(target.estimate.projectedFinishAtMs!).toBeLessThanOrEqual(target.deadlineAtMs);
    }
  });

  it('reports a charger without a car as unavailable', () => {
    const ctx: PreviewContext = {
      device: buildEvDevice({ evChargingState: 'plugged_out' }),
      powerTracker: buildEvPowerTracker(),
      dailyBudgetSnapshot: buildSnapshot(),
      priceOptimizationEnabled: true,
      capacitySettings: { limitKw: 10, marginKw: 0 },
    };
    expect(estimateSmartTaskQuickTargets('ev_soc', [70], (candidate) => (
      runPreview({ deviceId: 'ev-1', candidate, ctx })
    ), NOW_MS)).toEqual({ state: 'unavailable', reason: 'invalid_session' });
  });
});
