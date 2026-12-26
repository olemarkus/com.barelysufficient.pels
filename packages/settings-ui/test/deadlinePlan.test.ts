import { resolveSmartTaskAssessment } from '../../shared-domain/src/smartTaskCopy/listStatus.ts';
import { taskPricePeriodsFixture } from './helpers/taskPricePeriodsFixture.ts';
import { stateOfChargeFixture } from './stateOfChargeFixture';
import { withDescriptorIdentities } from './helpers/deviceSnapshotFixture.ts';
import { describe, expect, it } from 'vitest';
import { resolveRenderInput } from '../src/ui/deadlinePlan.ts';
import { pendingChipTone } from '../src/ui/deadlinePlanPending.ts';
import type { SettingsUiBootstrap } from '../../contracts/src/settingsUi/bootstrap.ts';
import type { SettingsUiPricesPayload } from '../../contracts/src/settingsUi/prices.ts';
import type { DecoratedDeviceSnapshot, ObservedStateOfChargeProbe, TemperatureObservedProbe } from '../../contracts/src/types.ts';
import type {
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlanV1,
  ResolvedDeferredObjectiveActivePlansV2,
} from '../../contracts/src/deferredObjectiveActivePlans.ts';
import type { DeferredObjectiveRoster, EvDepartureMode } from '../../contracts/src/deferredObjectiveSettings.ts';
import { deadlineLabels } from '../../shared-domain/src/smartTaskCopy/deadlineLabels.ts';
import { SMART_TASK_LIST_STATUS_CHIP_VARIANT } from '../../shared-domain/src/smartTaskCopy/listStatus.ts';
import { resolveSmartTaskLiveCause } from '../../shared-domain/src/smartTaskCopy/shortfallCauses.ts';
import { toResolvedActivePlan } from '../../shared-domain/src/deferredActivePlanResolvedView.ts';
import type { DeadlinePlanSchedule, HorizonHour, ObjectivePayloadReady } from '../src/ui/deadlinePlanData.ts';
import type { DeadlineProgress } from '../src/ui/deadlinePlanResolvers.ts';
import { SMART_TASK_SUB_HOME_UNAVAILABLE } from '../../shared-domain/src/objectiveWriteStrings.ts';
import { uiDeviceFixture } from './helpers/deviceStatusFixture.ts';

const atLocalHour = (base: Date, hourOffset: number): Date => {
  const date = new Date(base);
  date.setHours(date.getHours() + hourOffset, 0, 0, 0);
  return date;
};

// Combined prices an hour apart from `start`, one entry per total.
const hourlyPrices = (start: Date, totals: readonly number[]) => ({
  prices: totals.map((total, offset) => ({ startsAt: atLocalHour(start, offset).toISOString(), total })),
});

// A prices payload whose only data is `combinedPrices`: every other price
// source is empty and no source status or setup has been read.
const pricesPayload = (combinedPrices: unknown): SettingsUiPricesPayload => ({
  combinedPrices,
  taskPricePeriods: taskPricePeriodsFixture(combinedPrices),
  priceArea: null,
  flowToday: null,
  flowTomorrow: null,
  homeyCurrency: null,
  homeyToday: null,
  homeyTomorrow: null,
  pvForecastSource: { kind: 'unknown' },
  homeyPriceFormula: { kind: 'unknown' },
  powerhourCurrency: null,
  powerhourToday: null,
  powerhourTomorrow: null,
  powerhourSource: { kind: 'unknown' },
  priceOptimizationSetup: { state: 'unavailable' },
  priceSetup: { state: 'unavailable' },
  priceLevelSummary: { state: 'unavailable' },
  priceTimeline: { state: 'unavailable', reason: 'no_prices' },
});

const expectReady = (result: ReturnType<typeof resolveRenderInput>) => {
  if (result.status !== 'ready') {
    throw new Error(`expected ready smart-task plan, got ${result.status}`);
  }
  return result.payload;
};

const nothingDelivered = () => 0;

// Resolve stored plans the way the runtime's UI assembler does, keyed as given.
const resolvePlans = (
  plansByDeviceId: Record<string, DeferredObjectiveActivePlanV1>,
): ResolvedDeferredObjectiveActivePlansV2 => ({
  version: 2,
  plansByDeviceId: Object.fromEntries(Object.entries(plansByDeviceId).map(([deviceId, plan]) => [
    deviceId,
    toResolvedActivePlan(plan, nothingDelivered, null),
  ])),
});

const buildActivePlans = (
  plan: DeferredObjectiveActivePlanV1 | null,
): ResolvedDeferredObjectiveActivePlansV2 => resolvePlans(plan ? { [plan.deviceId]: plan } : {});

const buildHeaterActivePlan = (params: {
  now: Date;
  deadline: Date;
  plannedHourOffsets: number[]; // hour offsets from `now` where the device charges
  plannedKWhPerHour: number;
  latestHourOffsets?: number[];
  targetTemperatureC?: number;
  energyNeededKWh?: number;
  energyExpectedKWh?: number;
  planStatus?: 'at_risk' | 'cannot_meet' | 'invalid' | 'on_track' | 'satisfied';
  progressDirection?: 'increasing' | 'decreasing' | 'unknown';
  // Producer-resolved verdict for the floor shortfall, and the only budget
  // signal a revision carries. Set it to mirror the producer's mapping for the
  // scenario under test; absence means the floor was not short at all.
  allocationRank?: number;
  floorShortfallCause?: 'budget' | 'step_power' | 'estimate' | 'time_capacity' | 'none';
  planningSpeedKw?: number;
  initialPlanningSpeedKw?: number;
  // The task's reading when the revision was recorded. Given, the revision's
  // rate is recorded as production does: expected energy over the units left
  // then (`kWhPerUnitBanded`), so a page whose reading has not moved shows the
  // revision's own energy. Absent, the rate is a flat 1 kWh/°C.
  revisionReadingC?: number;
// `latest` is narrowed to non-null: the contract allows `null` (a task committed
// but not yet planned), but this builder always produces a revision, and tests
// that reach into `plan.latest.hours` should not have to assert what the builder
// already guarantees.
}): DeferredObjectiveActivePlanV1 & { latest: DeferredObjectiveActivePlanRevisionV1 } => {
  const revisedAtMs = params.now.getTime();
  const buildHours = (offsets: number[]) => offsets.map((offset) => ({
    startsAtMs: atLocalHour(params.now, offset).getTime(), endsAtMs: (atLocalHour(params.now, offset).getTime()) + 3_600_000,
    plannedKWh: params.plannedKWhPerHour,
  }));
  const originalHours = buildHours(params.plannedHourOffsets);
  const originalRevision = {
    revision: 1,
    revisedAtMs,
    computedFromPricesUpTo: params.deadline.getTime(),
    reason: 'flow_card' as const,
    ...(params.progressDirection !== undefined ? { progressDirection: params.progressDirection } : {}),
    hours: originalHours,
    energyNeededKWh: params.energyNeededKWh
      ?? params.plannedHourOffsets.length * params.plannedKWhPerHour,
    ...(params.energyExpectedKWh !== undefined ? { energyExpectedKWh: params.energyExpectedKWh } : {}),
    planStatus: params.planStatus ?? ('on_track' as const),
    ...(params.allocationRank === undefined ? {} : { allocationRank: params.allocationRank }),
    ...(params.floorShortfallCause !== undefined
      ? { floorShortfallCause: params.floorShortfallCause }
      : {}),
    ...(params.planningSpeedKw !== undefined ? { planningSpeedKw: params.planningSpeedKw } : {}),
    // The rate the recorder resolves for a learned heater: 1 kWh/°C, the same
    // figure the plan's provenance below carries.
    kwhPerUnitSource: 'learned' as const,
    speedMode: 'auto' as const,
    rateMean: params.revisionReadingC === undefined
      ? 1
      : (params.energyExpectedKWh ?? params.energyNeededKWh ?? params.plannedHourOffsets.length * params.plannedKWhPerHour)
        / Math.abs((params.targetTemperatureC ?? 22) - params.revisionReadingC),
  };
  const latestRevision = params.latestHourOffsets
    ? {
      ...originalRevision,
      revision: 2,
      revisedAtMs: revisedAtMs + 60 * 1000,
      reason: 'prices_revised' as const,
      hours: buildHours(params.latestHourOffsets),
    }
    : originalRevision;
  return {
    liveCompletion: { kind: 'unavailable' as const },
    deviceId: 'heater',
    deviceName: 'Connected 300',
    objectiveKind: 'temperature',
    targetValue: params.targetTemperatureC ?? 22,
    deadlineAtMs: params.deadline.getTime(),
    startedAtMs: revisedAtMs,
    pending: false,
    objectiveSignature: 'sig',
    ...(params.initialPlanningSpeedKw !== undefined ? { initialPlanningSpeedKw: params.initialPlanningSpeedKw } : {}),
    kwhPerUnitProvenance: {
      source: 'learned',
      kWhPerUnit: 1,
      acceptedSamples: 8,
      confidence: 'high',
      displayConfidence: 'high',
      lastAcceptedAtMs: revisedAtMs,
    },
    original: originalRevision,
    latest: latestRevision,
  };
};

const EMPTY_ROSTER: DeferredObjectiveRoster = { objectivesByDeviceId: {} };

const buildBootstrap = (
  deferredObjectives: DeferredObjectiveRoster,
  activePlan: DeferredObjectiveActivePlanV1 | null = null,
): SettingsUiBootstrap => ({
  settings: { capacity_limit_kw: 8 },
  dailyBudget: { kind: 'unavailable' },
  deferredObjectives,
  deferredObjectiveActivePlans: buildActivePlans(activePlan),
  plan: null,
  power: {
    tracker: {},
    status: { state: 'unavailable', reason: 'no_status_recorded' },
    phaseLoad: { state: 'none' },
    capacityPeak: { state: 'unavailable' },
    capacityScalars: { state: 'unavailable' },
    hardCapConfiguration: { state: 'unavailable' },
    readings: { state: 'received', lastPowerUpdateMs: Date.UTC(2026, 3, 18, 10, 0, 0) },
  },
  prices: pricesPayload(null),
});

// A ready live-page payload for driving one builder directly: the heater task
// the page tests use, over `hours`, with 1 kWh per unit of progress (the energy
// still needed equals the units still to go).
const readyHeaterPayload = (
  plan: DeferredObjectiveActivePlanV1 & { latest: DeferredObjectiveActivePlanRevisionV1 },
  hours: HorizonHour[],
  nowMs: number,
  progress: DeadlineProgress,
): ObjectivePayloadReady => ({
  ctx: {
    device: { available: true, id: 'heater', name: 'Connected 300', targets: [], binaryControl: { on: false } },
    deviceStatus: null,
    operation: 'planned',
    objective: {
      enabled: true,
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC: progress.targetValue,
      deadlineAtMs: plan.deadlineAtMs,
    },
    deviceId: 'heater',
    deadlineAtMs: plan.deadlineAtMs,
    activePlan: {
      ...buildActivePlans(plan).plansByDeviceId.heater!, latest: plan.latest,
      report: { ...resolveSmartTaskAssessment(plan), status: plan.latest.planStatus },
    },
    nowMs,
  },
  bootstrap: buildBootstrap(EMPTY_ROSTER),
  progress,
  hours,
  energy: {
    energyNeededKWh: progress.remainingUnits,
    energyExpectedKWh: progress.remainingUnits,
    confidence: 'high',
    learning: false,
  },
  costDisplay: { unit: 'kr', divisor: 100 },
  priceUnitLabel: 'kr/kWh',
});

const heaterSchedule = (currentChargeByStartMs: Map<number, number>): DeadlinePlanSchedule => ({
  labels: deadlineLabels('temperature'),
  planStatus: 'on_track',
  originalChargeByStartMs: new Map(),
  currentChargeByStartMs,
});

const heatingProgress = (currentValue: number): DeadlineProgress => ({
  currentValue,
  progressDirection: 'increasing',
  remainingUnits: 22 - currentValue,
  targetValue: 22,
  unit: '°C',
});

// The roster for one soft smart task on the heater.
const heaterObjectiveSettings = (deadline: Date, targetTemperatureC: number): DeferredObjectiveRoster => ({
  objectivesByDeviceId: {
    heater: {
      enabled: true,
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC,
      deadlineAtMs: deadline.getTime(),
    },
  },
});

// The roster for one soft smart task on the EV.
const evObjectiveSettings = (
  deadline: Date, targetPercent: number, departureMode?: EvDepartureMode,
): DeferredObjectiveRoster => ({
  objectivesByDeviceId: {
    ev: {
      enabled: true,
      kind: 'ev_soc',
      enforcement: 'soft',
      targetPercent,
      ...(departureMode ? { departureMode } : {}),
      deadlineAtMs: deadline.getTime(),
    },
  },
});

type PlanPageDevice = DecoratedDeviceSnapshot & TemperatureObservedProbe & ObservedStateOfChargeProbe;

// The heater's temperature reading against its setpoint, both in °C.
const heaterTemperature = (currentTemperature: number, setpointC: number): PlanPageDevice['temperature'] => ({
  currentTemperature,
  target: { id: 'target_temperature', unit: 'C', value: setpointC },
});

// A water heater's setpoint range, wider than the 5–30 °C a room heater offers.
const waterHeaterTargets = (): PlanPageDevice['targets'] => [
  { id: 'target_temperature', unit: 'C', min: 5, max: 80, step: 0.5 },
];

// The device list holding the smart task's heater: an off Connected 300 with a
// 5–30 °C setpoint. A case states its reading and planning power.
const heaterDevices = (fields: Partial<PlanPageDevice>): PlanPageDevice[] => withDescriptorIdentities<PlanPageDevice>([{
  available: true,
  expectedPowerKw: 1,
  expectedPowerSource: 'default',
  id: 'heater',
  name: 'Connected 300',
  binaryControl: { on: false },
  targets: [{ id: 'target_temperature', unit: 'C', min: 5, max: 30, step: 0.5 }],
  ...fields,
}]);

// The device list holding the smart task's EV: an off Garage EV with a 0–100 %
// charge target. A case states its battery level and planning power.
const evDevices = (fields: Partial<PlanPageDevice>): PlanPageDevice[] => withDescriptorIdentities<PlanPageDevice>([{
  available: true,
  expectedPowerKw: 1,
  expectedPowerSource: 'default',
  id: 'ev',
  name: 'Garage EV',
  binaryControl: { on: false },
  targets: [{ id: 'target_state_of_charge', unit: '%', min: 0, max: 100, step: 1 }],
  ...fields,
}]);

describe('EV departure detail', () => {
  const now = new Date(2026, 0, 1, 13, 0);
  const deadline = atLocalHour(now, 4);
  const tailStart = atLocalHour(now, 3);
  const activePlan = {
    ...buildHeaterActivePlan({ now, deadline, plannedHourOffsets: [1, 3], plannedKWhPerHour: 1.5 }),
    deviceId: 'ev', objectiveKind: 'ev_soc' as const, targetValue: 80,
  };
  const devices = evDevices({ stateOfCharge: stateOfChargeFixture({ percent: 65 }), planningPowerKw: 7 });
  const prices = pricesPayload(hourlyPrices(now, [1, 2, 3, 4]));
  const scheduledPlan = {
    ...activePlan, departureTail: { kind: 'scheduled' as const, startsAtMs: tailStart.getTime(), targetBeforePercent: 77 },
  };

  it('marks only the booked final window and keeps the price explanation for the earlier charge', () => {
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(evObjectiveSettings(deadline, 80, 'preheat'), scheduledPlan),
      deviceId: 'ev', devices, nowMs: now.getTime(), prices,
    }));
    expect(payload.hero.headlineReason).toContain('cheapest times');
    expect(payload.timeline.departureWindow).toContain('Final low-current window reserved 16:00–17:00');
    const marked = payload.timeline.hours.filter((hour) => hour.departureTail);
    expect(marked.map((hour) => hour.startsAtMs)).toEqual([tailStart.getTime()]);
    expect(marked[0]?.readout.secondary).toContain('Final low-current charge');
  });

  it('explains the final window as a ready-by choice after the earlier booking has elapsed', () => {
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(evObjectiveSettings(deadline, 80, 'preheat'), scheduledPlan),
      deviceId: 'ev', devices, nowMs: atLocalHour(now, 2).getTime(), prices,
    }));
    expect(payload.hero.headline).toBe('Charging from 16:00');
    expect(payload.hero.headlineReason).toBe('PELS prioritized charging closer to your ready-by time.');
  });

  it('shows the saved window on a ready chart whose prices end before the window', () => {
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(evObjectiveSettings(deadline, 80, 'preheat'), scheduledPlan),
      deviceId: 'ev', devices, nowMs: now.getTime(), prices: pricesPayload(hourlyPrices(now, [1, 2])),
    }));
    expect(payload.timeline.departureWindow).toContain('Final low-current window reserved 16:00–17:00');
    expect(payload.timeline.hours.some((hour) => hour.departureTail)).toBe(false);
  });

  it('explains a latest-first schedule as a ready-by choice', () => {
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(evObjectiveSettings(deadline, 80, 'latest'), activePlan),
      deviceId: 'ev', devices, nowMs: now.getTime(), prices,
    }));
    expect(payload.hero.headlineReason).toBe('PELS prioritized charging closer to your ready-by time.');
  });

  it('keeps the reserved window when the chart has no prices or no live reading', () => {
    const input = {
      bootstrap: buildBootstrap(evObjectiveSettings(deadline, 80, 'preheat'), scheduledPlan),
      deviceId: 'ev', devices, nowMs: now.getTime(), prices,
    };
    const departureWindow = expect.stringContaining('Final low-current window reserved 16:00–17:00');
    expect(resolveRenderInput({ ...input, prices: pricesPayload({ prices: [] }) }))
      .toMatchObject({ status: 'pending', pending: { departureWindow } });
    expect(resolveRenderInput({ ...input, devices: evDevices({ planningPowerKw: 7 }) }))
      .toMatchObject({ status: 'unavailable', departureWindow });
  });

  it('keeps the fallback visible when prices are missing and when the schedule is ready', () => {
    const bootstrap = buildBootstrap(evObjectiveSettings(deadline, 80, 'preheat'), {
      ...activePlan, departureTail: { kind: 'fallback' },
    });
    const input = { bootstrap, deviceId: 'ev', devices, nowMs: now.getTime() };
    const pending = resolveRenderInput({ ...input, prices: pricesPayload({ prices: [] }) });
    expect(pending).toMatchObject({ status: 'pending', pending: {
      departureFallback: expect.stringContaining('No final low-current window fits'),
    } });
    const ready = expectReady(resolveRenderInput({ ...input, prices: pricesPayload(hourlyPrices(now, [1, 2, 3, 4])) }));
    expect(ready.departureFallback).toContain('No final low-current window fits');
    expect(ready.timeline.departureWindow).toBeUndefined();
    expect(ready.timeline.hours.some((hour) => hour.departureTail)).toBe(false);
  });
});

describe('deadline plan page payload', () => {
  it('resolves cooling progress and draws the planned trajectory downward', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(26, 22), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [0],
        plannedKWhPerHour: 2,
        energyNeededKWh: 2,
        targetTemperatureC: 22,
        progressDirection: 'decreasing',
        revisionReadingC: 26,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.labels.sectionLabel).toBe('Cooling smart task');
    expect(payload.trajectory.nowPoint).toEqual([now.getTime(), 26]);
    expect(payload.trajectory.targetValue).toBe(22);
    expect(payload.trajectory.plannedPoints).toEqual([
      [now.getTime(), 26],
      [now.getTime(), 26], [now.getTime(), 22],
      [payload.trajectory.xMaxMs, 22],
    ]);
    expect(payload.trajectory.shortfall).toBeNull();
  });

  it('builds a device plan from saved objective settings and stops at the deadline', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload({
      prices: Array.from({ length: 10 }, (_, offset) => ({
        startsAt: atLocalHour(now, offset).toISOString(),
        total: offset === 5 ? 10 : 100 + offset,
        isCheap: offset === 5,
      })),
    });
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        // Cheap hour is at offset 5 in the prices fixture; runtime planner
        // would have selected it.
        plannedHourOffsets: [5],
        plannedKWhPerHour: 4,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.kind).toBe('temperature');
    expect(payload.hero.subline).toContain('Connected 300');
    expect(payload.hero.subline).toContain('22.0 °C');
    const chipTexts = payload.hero.chips.map((chip) => chip.text);
    expect(new Set(chipTexts).size).toBe(chipTexts.length);
    expect(chipTexts).not.toContain('Charging');
    expect(payload.timeline.hours).toHaveLength(6);
    const hours = payload.timeline.hours;
    expect(hours[hours.length - 1]?.time).toBe(`${String(deadline.getHours() - 1).padStart(2, '0')}:00`);
    expect(payload.timeline.hours.some((hour) => hour.planned)).toBe(true);
    // Prices are normalized to the same kr/kWh display the Budget chart uses,
    // so a raw 10 øre/kWh value shows as 0.10 kr/kWh here.
    expect(payload.timeline.hours.some((hour) => hour.planned && hour.price === '0.10')).toBe(true);
    // Trust caption: one cheap hour was picked out of the 6 eligible hours
    // in the window; the picked hour is the lone 0.10 kr/kWh cheap one.
    // Confirms the producer reads the already-scaled display price (øre→kr).
    expect(payload.timeline.cheapestHoursCaption).toBe(
      'Scheduled 1h · avg 0.10 kr/kWh',
    );
  });

  it('accepts legacy combined prices stored as a plain array', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(Array.from({ length: 6 }, (_, offset) => ({
      startsAt: atLocalHour(now, offset).toISOString(),
      totalPrice: 100 + offset,
    })));

    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [0, 1],
        plannedKWhPerHour: 2,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.timeline.hours).toHaveLength(6);
    expect(payload.timeline.hours.some((hour) => hour.planned)).toBe(true);
  });

  it('returns a pending render input when an active plan is marked pending', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload({ prices: [] });
    const pendingPlan: DeferredObjectiveActivePlanV1 = {
      ...buildHeaterActivePlan({ now, deadline, plannedHourOffsets: [], plannedKWhPerHour: 0 }),
      pending: true,
      original: null,
      latest: null,
    };

    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), pendingPlan),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });

    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.actionMode).toBe('edit_and_clear');
    expect(renderInput.pending.kind).toBe('temperature');
    // A record with no reason has no known blocker, so the hero must not name
    // one. It said "Waiting for tomorrow's prices" on a freshly created task
    // whose prices were already in (prod 2026-07-26).
    expect(renderInput.pending.hero.headline).toBe('Waiting for a plan');
    expect(renderInput.pending.hero.headline).not.toContain('prices');
    expect(renderInput.pending.hero.subline).toContain('Connected 300');
  });

  it('shows the plan wait while retaining an earlier revision', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const activePlan: DeferredObjectiveActivePlanV1 = {
      ...buildHeaterActivePlan({ now, deadline, plannedHourOffsets: [1], plannedKWhPerHour: 1 }),
      diagnosticReasonCode: 'objective_waiting_for_plan',
    };
    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), activePlan),
      deviceId: 'heater',
      devices: heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 }),
      prices: pricesPayload({ prices: [] }),
      nowMs: now.getTime(),
    });

    expect(activePlan.latest).not.toBeNull();
    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.hero.headline).toBe('Waiting for a plan');
    expect(renderInput.pending.hero.metaLine).not.toContain('minute');
  });

  it('returns a pending render input when no active plan record exists yet', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload({ prices: [] });
    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), null),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });

    expect(renderInput?.status).toBe('pending');
  });

  it('carries original and current plan allocations for changed chart hours', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [1],
        latestHourOffsets: [2],
        plannedKWhPerHour: 2,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    // Hour 1 was dropped by the latest revision (original 2 kWh -> 0) and
    // hour 2 was added (0 -> 2 kWh); both flag `changed` so the chart paints
    // the dot marker, and the readout carries the consequence.
    expect(payload.timeline.hours[1]).toMatchObject({ changed: true, planned: false });
    expect(payload.timeline.hours[2]).toMatchObject({ changed: true, planned: true });
    expect(payload.timeline.hours[2]?.readout.primary).toContain('Heating 2.0 kWh planned');
  });

  it('maps measured per-device buckets into deadline timeline actuals', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 4);
    const actualHour = atLocalHour(now, 1).toISOString();
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103]));
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [1],
      plannedKWhPerHour: 2,
    }));
    bootstrap.power.tracker = {
      ...bootstrap.power.tracker,
      deviceBuckets: {
        heater: { [actualHour]: 1.25 },
      },
    };

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: atLocalHour(now, 2).getTime(),
    }));

    // Measured energy surfaces on the planned hour's readout line, not as a
    // chart series (the Measured-kWh overlay was dropped with the two-chart
    // split; measured info lives in the readout per the signed-off design).
    expect(payload.timeline.hours[1]?.readout.primary).toContain('Heating 2.0 kWh planned');
    expect(payload.timeline.hours[1]?.readout.primary).toContain('Measured 1.3 kWh');
    expect(payload.timeline.hours[0]?.readout.primary).not.toContain('Measured');
    const quarterPrices = {
      ...prices,
      taskPricePeriods: prices.taskPricePeriods.flatMap((period) => [0, 1, 2, 3].map((quarter) => ({
        ...period,
        startsAtMs: period.startsAtMs + quarter * 900_000,
        endsAtMs: period.startsAtMs + (quarter + 1) * 900_000,
      }))),
    };
    const quarterPayload = expectReady(resolveRenderInput({
      bootstrap, deviceId: 'heater', devices, prices: quarterPrices, nowMs: atLocalHour(now, 2).getTime(),
    }));
    expect(quarterPayload.timeline.hours.every((period) => !period.readout.primary.includes('Measured'))).toBe(true);

  });

  it('surfaces planInputs for a temperature device using the learned rate and the lowest step', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [0, 1],
        plannedKWhPerHour: 2,
        planningSpeedKw: 2,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));
    expect(payload.planInputs.perUnitRateLabel).toBe('1.00 kWh');
    expect(payload.planInputs.maxPowerLabel).toBe('At least 2.0 kW');
  });

  it('does not invent a guarantee from device steps when the plan has no speed', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({
      temperature: heaterTemperature(18, 20),
      // Stepped profile; the lowest non-zero step is 1.5 kW. getSteppedLoadHighestStep
      // (used elsewhere) would return the highest step — we deliberately want the lowest.
      steppedLoadProfile: {
        steps: [
          { id: 'off', planningPowerW: 0 },
          { id: 'low', planningPowerW: 1500 },
          { id: 'high', planningPowerW: 3000 },
        ],
      },
    });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [0],
        plannedKWhPerHour: 1.5,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));
    expect(payload.planInputs.maxPowerLabel).toBeNull();
  });

  it('uses the latest plan guarantee rather than the task-start speed', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 1.3 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [0],
        plannedKWhPerHour: 1.19,
        initialPlanningSpeedKw: 2,
        planningSpeedKw: 1.19,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));
    expect(payload.planInputs.maxPowerLabel).toBe('At least 1.19 kW');
  });

  it.each([1, 2, 3, undefined])('shows the committed allocation rank (%s) with a measured zero', (allocationRank) => {
    const now = new Date(2026, 0, 1, 13);
    const deadline = atLocalHour(now, 6);
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now, deadline, plannedHourOffsets: [0], plannedKWhPerHour: 2, planningSpeedKw: 2, allocationRank,
      })),
      deviceId: 'heater',
      devices: heaterDevices({ temperature: heaterTemperature(18, 20), measuredPowerKw: 0, priority: 47 }),
      prices: pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105])),
      nowMs: now.getTime(),
    }));
    expect(payload.planInputs.maxPowerLabel).toBe('At least 2.0 kW');
    expect(payload.planInputs.measuredPowerLabel).toBe('0 kW');
    if (allocationRank === undefined) {
      expect(payload.planInputs.priorityLabel).toBeNull();
      expect(payload.planInputs.priorityNote).toBeNull();
    } else {
      expect(payload.planInputs.priorityLabel).toBe(`Priority ${allocationRank}`);
      expect(payload.planInputs.priorityNote).toContain(allocationRank === 1
        ? 'No higher-priority devices' : allocationRank === 2 ? 'priority 1 devices' : 'higher-priority devices');
    }
    expect(payload.planInputs.maxPowerNote).toContain('if background and higher-priority usage follow the forecasts');
  });

  it('explains energy measurement without presenting an exact rate as learned', () => {
    const now = new Date(2026, 0, 1, 13);
    const deadline = atLocalHour(now, 6);
    const plan = buildHeaterActivePlan({
      now, deadline, plannedHourOffsets: [0, 1], plannedKWhPerHour: 2, planningSpeedKw: 2,
    });
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap({
        objectivesByDeviceId: {
          heater: { enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 4,
            deadlineAtMs: deadline.getTime() },
        },
      }, { ...plan, objectiveKind: 'energy', targetValue: 4,
        kwhPerUnitProvenance: { source: 'exact', kWhPerUnit: 1, acceptedSamples: 0,
          confidence: null, lastAcceptedAtMs: null },
      }),
      deviceId: 'heater',
      devices: heaterDevices({ measuredPowerKw: 0 }),
      prices: pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105])),
      nowMs: now.getTime(),
    }));
    expect(payload.planInputs.perUnitRateLabel).toBeNull();
    expect(payload.labels.planInputsDetailsTitle).toBe('Measurement details');
    expect(payload.planInputs.maxPowerLabel).toBe('At least 2.0 kW');
  });

  it('surfaces smart-task extra permissions in the learned inputs card', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap({
        objectivesByDeviceId: {
          heater: {
            enabled: true,
            kind: 'temperature',
            enforcement: 'soft',
            targetTemperatureC: 22,
            deadlineAtMs: deadline.getTime(),
            rescue: {
              exemptFromBudget: 'always',
              limitLowerPriorityDevices: 'at_risk',
            },
          },
        },
      }, buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [0],
        plannedKWhPerHour: 2,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));
    expect(payload.planInputs.extraPermissionsValue).toBe(
      'May go over daily budget · May limit lower-priority devices if at risk',
    );
    expect(payload.planInputs.maxPowerNote).toBeNull();
  });

  it('renders the allocated plan even when the device profile is not yet learned', () => {
    // Reproduces the user-reported "Smart task unavailable" after prices
    // arrived: the recorder has written an allocation and the page has no
    // learned profile to read. The UI must compute energy from the stored
    // allocation.
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0, 1, 2],
      plannedKWhPerHour: 1.5,
      revisionReadingC: 18,
    }));

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.hero.stats.find((stat) => stat.label === 'Needs')?.value).toContain('4.5 kWh');
  });

  it('renders a cannot-meet plan with a warning chip and shortfall sub-line', () => {
    // The recorder writes a revision under planStatus=cannot_meet (best-effort
    // allocation that still falls short of the target). The UI must render the
    // timeline rather than the legacy "plan unavailable" error and surface
    // both a warning chip and the shortfall to the user.
    const now = new Date(2026, 0, 1, 4, 0, 0, 0);
    const deadline = atLocalHour(now, 2);
    const devices = heaterDevices({
      temperature: heaterTemperature(40, 20), // far from target 65 with only 2 h horizon
      planningPowerKw: 2,
      targets: waterHeaterTargets(),
    });
    const prices = pricesPayload(hourlyPrices(now, [100, 101]));
    const activePlan = buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0, 1],
      plannedKWhPerHour: 2,
      targetTemperatureC: 65,
      energyNeededKWh: 16,
      planStatus: 'cannot_meet',
    });
    activePlan.kwhPerUnitProvenance = {
      source: 'learned',
      kWhPerUnit: 1,
      acceptedSamples: 8,
      confidence: 'low',
      displayConfidence: 'low',
      lastAcceptedAtMs: now.getTime(),
    };
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 65), activePlan);

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    // The Cannot-finish chip mirrors the hero rim — `cannot_meet` → `alert`
    // on both — so the user never sees a red rim with an amber chip.
    expect(payload.hero.chips.some((chip) => chip.text === 'Cannot finish' && chip.tone === 'alert')).toBe(true);
    expect(payload.hero.chips.map((chip) => chip.text)).toEqual(['Temperature', 'Cannot finish']);
    expect(payload.hero.chips.some((chip) => chip.text === 'Estimating')).toBe(false);
    // The redundant headline remains suppressed; the chip and reason line
    // carry the cannot-finish signal without adding a second headline.
    expect(payload.hero.headline).toBeNull();
    // Shortfall copy names the cause in plain language ("may not reach the
    // target temperature") rather than rendering a raw °C delta; the meta
    // line still carries the Needs/duration magnitude after the sentence.
    expect(payload.hero.metaLine).toMatch(/not enough time for this target/i);
    expect(payload.hero.stats.find((stat) => stat.label === 'Needs')?.value).toMatch(/kwh/i);
    // The misleading "Short by about 41.9 °C" magnitude must not surface in
    // user copy.
    expect(payload.hero.metaLine).not.toMatch(/short by about/i);
    expect(payload.hero.tone).toBe('alert');
    // Recourse-action surfaces on cannot-meet; shortfall route picks the
    // Overview tab because the daily-budget cause hasn't fired. The producer
    // also threads the active task's deviceId so the click dispatcher
    // (`deadlinePlanMount.ts`) can deep-link the device-settings overlay
    // after landing on Overview — one click instead of "land on Overview,
    // hunt for the device card." Mirrors the history-detail "Review device"
    // recourse pattern.
    expect(payload.hero.recourse).not.toBeNull();
    expect(payload.hero.recourse?.targetTab).toBe('overview');
    expect(payload.hero.recourse?.deviceId).toBe('heater');
    // No live-state chip ("On track" / "Heating now") should appear alongside
    // "Cannot finish"; the contradiction is the bug we are guarding against.
    expect(payload.hero.chips.some((chip) => chip.text === 'On track')).toBe(false);
    expect(payload.hero.chips.some((chip) => chip.text === 'Heating')).toBe(false);
  });

  it('keeps a cannot-meet revision on device-side recourse, never the budget tab', () => {
    // By construction the producer (`resolveStatus` in `horizonPlanner.ts`)
    // only returns `cannot_meet` on the `!budgetBound` branch, so a
    // `cannot_meet` plan's cause is `time_capacity` (or `step_power` /
    // `estimate`), never `budget`. Routing such a plan to "Open Budget" would
    // misdirect the user at the moment they most need the right lever.
    const now = new Date(2026, 0, 1, 19, 0, 0, 0);
    const deadline = atLocalHour(now, 3);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2, targets: waterHeaterTargets() });
    const prices = pricesPayload(hourlyPrices(now, [50, 51, 52]));
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [],
      plannedKWhPerHour: 0,
      targetTemperatureC: 22,
      energyNeededKWh: 4,
      planStatus: 'cannot_meet',
      floorShortfallCause: 'time_capacity',
    }));

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.hero.chips.some((chip) => chip.text === 'Cannot finish' && chip.tone === 'alert')).toBe(true);
    // No daily-budget message — the cause cannot be budget for a cannot_meet
    // verdict.
    expect(payload.hero.metaLine).not.toMatch(/today's daily budget is fully booked/i);
    expect(payload.hero.metaLine).not.toMatch(/lower it so future days reserve power earlier/i);
    // The shortfall copy is the chosen explanation — pointing at the device.
    expect(payload.hero.metaLine).toMatch(/not enough time for this target/i);
    // Recourse stays on the device-side `Adjust device` (Overview tab), not
    // the budget tab.
    expect(payload.hero.recourse?.targetTab).toBe('overview');
    expect(payload.hero.recourse?.label).toBe('Adjust device');
    expect(payload.hero.recourse?.deviceId).toBe('heater');
    // The reasoned sentence is followed by the rich `Needs N kWh · …` meta
    // so users see both "why it's failing" and "how bad".
    expect(payload.hero.stats.find((stat) => stat.label === 'Needs')?.value).toMatch(/kwh/i);
  });

  it('routes a budget-bound at_risk plan to the daily-budget hint and Open Budget recourse', () => {
    // The planner now softens a floor shortfall that is short only because of
    // the daily budget to `at_risk` (not a physical `cannot_meet`). With the
    // recorder still flagging the cumulatively exhausted buckets, the budget
    // cause + the lower-the-budget recourse must follow the reclassification —
    // not regress to device-blaming shortfall copy.
    const now = new Date(2026, 0, 1, 19, 0, 0, 0);
    const deadline = atLocalHour(now, 3);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2, targets: waterHeaterTargets() });
    const prices = pricesPayload(hourlyPrices(now, [50, 51, 52]));
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [],
      plannedKWhPerHour: 0,
      targetTemperatureC: 22,
      energyNeededKWh: 4,
      planStatus: 'at_risk',
      floorShortfallCause: 'budget',
    }));

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    // Reclassified to at_risk — not the alarm "Cannot finish" chip…
    expect(payload.hero.chips.some((chip) => chip.text === 'At risk' && chip.tone === 'warn')).toBe(true);
    expect(payload.hero.chips.some((chip) => chip.text === 'Cannot finish')).toBe(false);
    // …but the budget cause and the Open Budget recourse still follow the plan.
    expect(payload.hero.metaLine).toMatch(/today's daily budget is fully booked/i);
    expect(payload.hero.metaLine).toMatch(/lower it so future days reserve power earlier/i);
    expect(payload.hero.metaLine).not.toMatch(/not enough time for this target/i);
    expect(payload.hero.recourse?.targetTab).toBe('budget');
    expect(payload.hero.recourse?.label).toBe('Open Budget');
    // Budget branch has no device-settings overlay to open — `deviceId` stays
    // absent so the click dispatcher's `length > 0` guard keeps the click on
    // the Budget tab without firing `open-device-detail`.
    expect(payload.hero.recourse?.deviceId).toBeUndefined();
  });

  it('routes the per-bucket squeeze case to Open Budget on the producer cause alone', () => {
    // Prod squeeze repro: the planner sees a per-bucket background-squeeze and
    // resolves `at_risk: limited_by_daily_budget`. No count of exhausted
    // buckets is involved — the producer's `floorShortfallCause: 'budget'` is
    // what puts the recourse on the Budget tab. Pre-fix this regressed to the
    // device-side `Adjust device` button.
    const now = new Date(2026, 0, 1, 19, 0, 0, 0);
    const deadline = atLocalHour(now, 3);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2, targets: waterHeaterTargets() });
    const prices = pricesPayload(hourlyPrices(now, [50, 51, 52]));
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [],
      plannedKWhPerHour: 0,
      targetTemperatureC: 22,
      energyNeededKWh: 4,
      planStatus: 'at_risk',
      floorShortfallCause: 'budget',
    }));

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.hero.metaLine).toMatch(/today's daily budget is fully booked/i);
    expect(payload.hero.metaLine).toMatch(/lower it so future days reserve power earlier/i);
    expect(payload.hero.metaLine).not.toMatch(/not enough time for this target/i);
    expect(payload.hero.recourse?.targetTab).toBe('budget');
    expect(payload.hero.recourse?.label).toBe('Open Budget');
    expect(payload.hero.recourse?.deviceId).toBeUndefined();
  });

  it('keeps the budget out of an at-risk step_power hero', () => {
    // Step-power undercount means the floor was short because climbing a
    // higher step (within budget) would help — the cause is device-side, not
    // budget, so the budget recourse must stay silent. The task is only at
    // risk, so it reads the widget's hedged line with no button.
    const now = new Date(2026, 0, 1, 19, 0, 0, 0);
    const deadline = atLocalHour(now, 3);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2, targets: waterHeaterTargets() });
    const prices = pricesPayload(hourlyPrices(now, [50, 51, 52]));
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [1],
      plannedKWhPerHour: 1,
      targetTemperatureC: 22,
      energyNeededKWh: 4,
      planStatus: 'at_risk',
      floorShortfallCause: 'step_power',
    }));

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.hero.recourse).toBeNull();
    expect(payload.hero.metaLine).toBe('Limited time left before the deadline.');
  });

  it('reads the booked hour as planned while the plan limits the device', () => {
    // The device's Overview status rides the bootstrap plan; a Limited card
    // and a "Heating now" headline cannot both be true.
    const now = new Date(2026, 0, 1, 12, 0, 0, 0);
    const deadline = atLocalHour(now, 4);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2, targets: waterHeaterTargets() });
    const prices = pricesPayload(hourlyPrices(now, [50, 51, 52, 53]));
    const base = buildBootstrap(heaterObjectiveSettings(deadline, 65), buildHeaterActivePlan({
      now, deadline, plannedHourOffsets: [0, 1], plannedKWhPerHour: 2, targetTemperatureC: 65, energyNeededKWh: 4,
    }));
    const withStatus = (limited: boolean): SettingsUiBootstrap => ({
      ...base,
      plan: {
        devices: [uiDeviceFixture(limited
          ? { id: 'heater', name: 'Heater', currentState: 'off', plannedState: 'shed', reason: 'shed due to capacity' }
          : { id: 'heater', name: 'Heater', currentState: 'on', plannedState: 'keep' })],
        rescuableDeviceIds: [],
      },
    });
    const headline = (bootstrap: SettingsUiBootstrap) => expectReady(resolveRenderInput({
      bootstrap, deviceId: 'heater', devices, prices, nowMs: now.getTime(),
    })).hero.headline;
    expect(headline(withStatus(false))).toBe('Heating now');
    expect(headline(withStatus(true))).toBe('Planned to run now');
    expect(headline(base)).toBe('Planned to run now');
    const heater = base.deferredObjectiveActivePlans!.plansByDeviceId.heater!;
    heater.report = { ...heater.report, simulation: true };
    expect(headline(base)).toBe('Would run now');
  });

  // Headline-qualifier decision (2026-05-23):
  // The partial-schedule budget-bound hero pairs the live `Heating from HH:MM`
  // / `Heating now` headline (from `resolveHeroHeadline` — `at_risk` keeps
  // its live-state headline when a scheduled hour exists, per the
  // `at_risk: queued first hour preserves the "Heating from HH:MM" live-state
  // headline` regression above and the comment block in
  // `deadlinePlanHero.ts:resolveHeroHeadline`) with the budget-used-up body
  // sentence from `cannotMeetDailyBudgetExhausted`. No qualifier is added to
  // the headline itself: the body sentence already carries the budget cause
  // and the `At risk` chip already warns; folding `(budget capped)` into
  // `Heating from 14:00` would over-load the live-state headline whose job
  // is "what is the device doing right now?". The body sentence (written for
  // the terminal `cannot_meet` tier) is reused on the recoverable `at_risk`
  // tier — its tone reads as the still-honest "PELS can't reserve more
  // before the deadline" and the chip already carries the recoverability
  // signal (`At risk`, not `Cannot finish`). Documented here rather than in
  // the source because the decision is about test scope, not the resolvers.
  it('partial-schedule budget-bound at_risk: keeps the live `Heating from HH:MM` headline and routes the body to the budget cause', () => {
    const now = new Date(2026, 0, 1, 12, 0, 0, 0);
    // Deadline at 16:00 local; first planned hour at 14:00 (offset 2) — the
    // live headline reads `Heating from 14:00` per `resolveHeroHeadline`.
    const deadline = atLocalHour(now, 4);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2, targets: waterHeaterTargets() });
    const prices = pricesPayload(hourlyPrices(now, [50, 51, 52, 53]));
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 65), buildHeaterActivePlan({
      now,
      deadline,
      // Two scheduled hours starting at offset 2 — the live `Heating from
      // HH:MM` headline is the "partial schedule" half of this regression.
      plannedHourOffsets: [2, 3],
      plannedKWhPerHour: 2,
      targetTemperatureC: 65,
      energyNeededKWh: 10,
      planStatus: 'at_risk',
      floorShortfallCause: 'budget',
    }));

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    // Chip side: at-risk keeps the warning chip, not the alarm one.
    expect(payload.hero.chips.some((chip) => chip.text === 'At risk' && chip.tone === 'warn')).toBe(true);
    expect(payload.hero.chips.some((chip) => chip.text === 'Cannot finish')).toBe(false);
    // Headline side: live state, no budget qualifier (see decision comment
    // block above). 14:00 = now (12:00) + 2h offset.
    expect(payload.hero.headline).toBe('Heating from 14:00');
    // Body side: the budget-used-up sentence carries the cause; the
    // device-blaming `may not reach the target` shortfall copy must not fire.
    expect(payload.hero.metaLine).toMatch(/today's daily budget is fully booked/i);
    expect(payload.hero.metaLine).toMatch(/lower it so future days reserve power earlier/i);
    expect(payload.hero.metaLine).not.toMatch(/not enough time for this target/i);
    // Recourse side: Open Budget, not Adjust device — partial schedule does
    // not change the recourse routing on the budget cause.
    expect(payload.hero.recourse?.targetTab).toBe('budget');
    expect(payload.hero.recourse?.label).toBe('Open Budget');
    expect(payload.hero.recourse?.deviceId).toBeUndefined();
  });

  it('routes a passed deadline to the completed state on the History tab', () => {
    const now = new Date(2026, 0, 1, 7, 0, 0, 0);
    const deadline = atLocalHour(now, -1); // already passed
    const devices = heaterDevices({ temperature: heaterTemperature(21, 20), planningPowerKw: 2 });
    const prices = pricesPayload({ prices: [] });
    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), null),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });

    expect(renderInput?.status).toBe('completed');
    if (renderInput?.status !== 'completed') return;
    expect(renderInput.kind).toBe('temperature');
  });

  it('returns no_current_reading when the device has no temperature, even with a learned profile sample', () => {
    // The runtime reads only the live reading (`resolveObjectiveProgress` reports
    // `objective_missing_temperature` here), so the page must not stand the
    // profile's last sample in for it and draw a trajectory the runtime is not
    // running.
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ planningPowerKw: 2 });
    const prices = pricesPayload({ prices: [] });
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0],
      plannedKWhPerHour: 2,
    }));
    const result = resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(result.status).toBe('unavailable');
    if (result.status !== 'unavailable') return;
    expect(result.reason).toBe('no_current_reading');
  });

  it('returns no_current_reading when a present EV SoC bag carries a non-finite percent (junk dropped, not propagated)', () => {
    // Regression lock for the now-load-bearing producer invariant: the SoC
    // consumer narrows on bag PRESENCE (`hasObservedStateOfCharge`) and no longer
    // re-checks `percent` locally, leaning on `normalizeStateOfChargePercent` to
    // guarantee a present bag always holds a finite, in-range percent. If a future
    // producer regression ever leaks a junk `percent` into a present bag, the
    // trailing `isFiniteNumber` guard must drop it to no_current_reading rather
    // than rendering NaN% — this pins that contract end-to-end.
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = evDevices({ stateOfCharge: stateOfChargeFixture({ percent: Number.NaN }), planningPowerKw: 7 });
    const prices = pricesPayload({ prices: [] });
    const evRevision = {
      revision: 1,
      revisedAtMs: now.getTime(),
      computedFromPricesUpTo: deadline.getTime(),
      reason: 'flow_card' as const,
      hours: [{ startsAtMs: atLocalHour(now, 0).getTime(), endsAtMs: (atLocalHour(now, 0).getTime()) + 3_600_000, plannedKWh: 7 }],
      energyNeededKWh: 14,
      planStatus: 'on_track' as const,
      kwhPerUnitSource: 'bootstrap' as const,
    };
    const activePlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'ev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 60,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: false,
      objectiveSignature: 'sig',
      original: evRevision,
      latest: evRevision,
    };
    const bootstrap = buildBootstrap(evObjectiveSettings(deadline, 60), activePlan);

    const result = resolveRenderInput({
      bootstrap,
      deviceId: 'ev',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(result.status).toBe('unavailable');
    if (result.status !== 'unavailable') return;
    expect(result.reason).toBe('no_current_reading');
  });

  it('renders without a maxPowerLabel when the device has no planning power', () => {
    // Devices without a configured planning power no longer block the page;
    // the timeline still renders and `planInputs.maxPowerLabel` is simply
    // null so the row is omitted.
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20) });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0],
      plannedKWhPerHour: 2,
    }));

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));
    expect(payload.planInputs.maxPowerLabel).toBeNull();
  });

  it('falls back to the pending hero when prices do not cover the deadline window', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload({ prices: [] });
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0],
      plannedKWhPerHour: 2,
    }));

    const renderInput = resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.hero.headline).toBe('PELS has no electricity prices');
  });

  it('renders the price-feature-disabled pending hero when the active plan carries that reason', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload({ prices: [] });
    const pendingPlan: DeferredObjectiveActivePlanV1 = {
      ...buildHeaterActivePlan({ now, deadline, plannedHourOffsets: [], plannedKWhPerHour: 0 }),
      pending: true,
      pendingReason: 'price_feature_disabled',
      original: null,
      latest: null,
    };
    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), pendingPlan),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.hero.headline).toBe('Respond to prices is off');
    expect(renderInput.pending.hero.recourse).toEqual({
      label: 'Open price-aware devices', targetTab: 'price-aware-devices',
    });
  });

  it.each([
    [21.9, 'satisfied', 'unavailable'],
    [23, 'on_track', 'ready'],
    [21, 'on_track', 'ready'],
  ] as const)('uses the accepted status at %s °C (%s)', (reading, planStatus, status) => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(reading, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0],
      plannedKWhPerHour: 0, planStatus,
    }));

    const result = resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(result.status).toBe(status);
    if (result.status === 'ready') {
      expect(result.payload.trajectory.nowPoint).toEqual([now.getTime(), reading]);
      if (reading > 22) expect(result.payload.trajectory.shortfall).toBeNull();
      return;
    }
    if (result.status !== 'unavailable') return;
    expect(result.reason).toBe('already_satisfied');
    // Nothing says the done task holds the device (no plan status), so the page does not claim it.
    expect(result.body).not.toContain('holds the device');
  });

  it('says a satisfied task holds its device only while the device card shows that hold', () => {
    // With price optimisation off a satisfied task governs nothing, and in an hour
    // it booked the device runs: the hold sentence follows the device's status.
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(23, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const base = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now, deadline, plannedHourOffsets: [0], plannedKWhPerHour: 0, planStatus: 'satisfied',
    }));
    const body = (reason: { code: 'deferred_objective_satisfied' | 'capacity' }) => {
      const result = resolveRenderInput({
        bootstrap: { ...base, plan: { devices: [uiDeviceFixture({ id: 'heater', name: 'Heater', currentState: 'off',
          plannedState: 'shed', reason })], rescuableDeviceIds: [] } },
        deviceId: 'heater', devices, prices, nowMs: now.getTime(),
      });
      return result.status === 'unavailable' ? result.body : undefined;
    };
    expect(body({ code: 'deferred_objective_satisfied' })).toContain('PELS holds the device until the ready-by time.');
    expect(body({ code: 'capacity' })).not.toContain('holds the device');
  });

  it('renders the device_data_missing pending hero when the recorder flagged a progress-side failure', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    // Intentionally no currentTemperature — mirrors the live failure mode.
    const devices = heaterDevices({ planningPowerKw: 2 });
    const prices = pricesPayload({ prices: [] });
    const pendingPlan: DeferredObjectiveActivePlanV1 = {
      ...buildHeaterActivePlan({ now, deadline, plannedHourOffsets: [], plannedKWhPerHour: 0 }),
      pending: true,
      pendingReason: 'device_data_missing',
      original: null,
      latest: null,
    };
    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), pendingPlan),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.hero.headline).toBe('Waiting for a reading from the device');
  });

  it('renders the EV device_data_missing pending hero', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = evDevices({ planningPowerKw: 7 });
    const prices = pricesPayload({ prices: [] });
    const pendingPlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'ev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 80,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: true,
      pendingReason: 'device_data_missing',
      objectiveSignature: 'sig',
      original: null,
      latest: null,
    };
    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(evObjectiveSettings(deadline, 80), pendingPlan),
      deviceId: 'ev',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.hero.headline).toBe('Waiting for a reading from the EV');
  });

  it('falls back to the pending hero for EVs when prices do not cover the deadline window', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = evDevices({ stateOfCharge: stateOfChargeFixture({ percent: 40 }), planningPowerKw: 7 });
    const prices = pricesPayload({ prices: [] });
    const activePlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'ev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 80,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: false,
      objectiveSignature: 'sig',
      original: {
        revision: 1,
        revisedAtMs: now.getTime(),
        computedFromPricesUpTo: deadline.getTime(),
        reason: 'flow_card',
        hours: [{ startsAtMs: atLocalHour(now, 0).getTime(), endsAtMs: (atLocalHour(now, 0).getTime()) + 3_600_000, plannedKWh: 5 }],
        energyNeededKWh: 5,
        planStatus: 'on_track',
      },
      latest: {
        revision: 1,
        revisedAtMs: now.getTime(),
        computedFromPricesUpTo: deadline.getTime(),
        reason: 'flow_card',
        hours: [{ startsAtMs: atLocalHour(now, 0).getTime(), endsAtMs: (atLocalHour(now, 0).getTime()) + 3_600_000, plannedKWh: 5 }],
        energyNeededKWh: 5,
        planStatus: 'on_track',
      },
    };
    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(evObjectiveSettings(deadline, 80), activePlan),
      deviceId: 'ev',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.hero.headline).toBe('PELS has no electricity prices');
  });

  it('shows the bootstrap kWh-per-percent value and refining note when the latest revision was sourced from bootstrap', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = evDevices({ stateOfCharge: stateOfChargeFixture({ percent: 40 }), planningPowerKw: 7 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const bootstrapRevision = {
      revision: 1,
      revisedAtMs: now.getTime(),
      computedFromPricesUpTo: deadline.getTime(),
      reason: 'flow_card' as const,
      hours: [
        { startsAtMs: atLocalHour(now, 0).getTime(), endsAtMs: (atLocalHour(now, 0).getTime()) + 3_600_000, plannedKWh: 7 },
        { startsAtMs: atLocalHour(now, 1).getTime(), endsAtMs: (atLocalHour(now, 1).getTime()) + 3_600_000, plannedKWh: 7 },
        { startsAtMs: atLocalHour(now, 2).getTime(), endsAtMs: (atLocalHour(now, 2).getTime()) + 3_600_000, plannedKWh: 6 },
      ],
      energyNeededKWh: 20,
      planStatus: 'on_track' as const,
      kwhPerUnitSource: 'bootstrap' as const,
      speedMode: 'learning' as const,
      rateMean: 1,
    };
    const activePlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'ev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 60,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: false,
      objectiveSignature: 'sig',
      original: bootstrapRevision,
      latest: bootstrapRevision,
    };
    const bootstrap = buildBootstrap(evObjectiveSettings(deadline, 60), activePlan);

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'ev',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.planInputs.perUnitRateLabel).toBe('1.00 kWh');
    expect(payload.planInputs.perUnitRateNote).toBe('Estimated — refining as PELS observes charging.');
  });

  // An 80 % task on a car that stops at 70 % keeps its 80 % target: the page
  // says the car's own limit is why delivery stops short, and suggests raising it.
  const carCapPlanInput = (
    carChargeLimit: NonNullable<DeferredObjectiveActivePlanV1['carChargeLimit']>,
    percent: number | null,
    live: Pick<DeferredObjectiveActivePlanV1, 'diagnosticReasonCode'> = {},
  ) => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = evDevices({
      ...(percent === null ? {} : { stateOfCharge: stateOfChargeFixture({ percent }) }),
      planningPowerKw: 7,
    });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const bootstrapRevision = {
      revision: 1,
      revisedAtMs: now.getTime(),
      computedFromPricesUpTo: deadline.getTime(),
      reason: 'flow_card' as const,
      hours: [
        { startsAtMs: atLocalHour(now, 0).getTime(), endsAtMs: (atLocalHour(now, 0).getTime()) + 3_600_000, plannedKWh: 7 },
        { startsAtMs: atLocalHour(now, 1).getTime(), endsAtMs: (atLocalHour(now, 1).getTime()) + 3_600_000, plannedKWh: 7 },
        { startsAtMs: atLocalHour(now, 2).getTime(), endsAtMs: (atLocalHour(now, 2).getTime()) + 3_600_000, plannedKWh: 6 },
      ],
      energyNeededKWh: 20,
      planStatus: 'on_track' as const,
      kwhPerUnitSource: 'bootstrap' as const,
      speedMode: 'learning' as const,
      rateMean: 1,
    };
    const activePlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'ev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 80,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: false,
      objectiveSignature: 'sig',
      carChargeLimit,
      ...live,
      original: bootstrapRevision,
      latest: bootstrapRevision,
    };
    const bootstrap = buildBootstrap(evObjectiveSettings(deadline, 80), activePlan);

    return { bootstrap, deviceId: 'ev', devices, prices, nowMs: now.getTime() };
  };

  it('says the task charges to the car\'s own lower limit, and keeps the plan\'s verdict', () => {
    const payload = expectReady(resolveRenderInput(carCapPlanInput({ limitValue: 70, reached: false }, 40)));

    expect(payload.hero.metaLine).toBe(
      "Your car stops at its own charge limit of 70%, below this smart task’s 80% target."
        + ' PELS charges it to 70%.',
    );
    expect(payload.hero.deliveredSoFarLine).toContain('now 40% of the car’s 70% limit');
    // Owner decision 2026-12-04: the task plans to the car's limit, so its plan
    // decides the status, not the limit.
    expect(payload.hero.chips.map((chip) => chip.text)).not.toContain('At risk');
    expect(payload.hero.recourse).toBeNull();
  });

  it('replaces a cached schedule with the current missing-car explanation', () => {
    const input = carCapPlanInput({ limitValue: 70, reached: false }, null, {
      diagnosticReasonCode: 'objective_waiting_for_car',
    });
    const renderInput = resolveRenderInput(input);
    expect(renderInput.status).toBe('pending');
    if (renderInput.status !== 'pending') throw new Error('Expected waiting for car');
    expect(renderInput.pending.hero.headline).toBe('Waiting to identify the connected car');
  });

  it.each([70, 90])('pauses a committed unplugged task before its car limit of %s is reached', (limitValue) => {
    const input = carCapPlanInput({ limitValue, reached: false }, null, {
      diagnosticReasonCode: 'objective_invalid_session',
    });
    const renderInput = resolveRenderInput(input);

    expect(renderInput.status).toBe('pending');
    if (renderInput.status !== 'pending') throw new Error('Expected unplugged hero');
    expect(renderInput.pending.hero.headline).toBe('Charging paused — EV unplugged');
    expect(renderInput.pending.hero.chips.map((chip) => chip.text)).toEqual(['EV', 'Paused — unplugged']);
    expect(JSON.stringify(renderInput)).not.toContain('Raise the car');
    const plans = input.bootstrap.deferredObjectiveActivePlans;
    if (plans === null) throw new Error('Expected committed plan');
    expect(plans.plansByDeviceId.ev.pending).toBe(false);
  });

  it('pauses a committed unplugged task without a retained car limit', () => {
    const input = carCapPlanInput({ limitValue: 70, reached: false }, null, {
      diagnosticReasonCode: 'objective_invalid_session',
    });
    const plans = input.bootstrap.deferredObjectiveActivePlans;
    if (plans === null) throw new Error('Expected committed plan');
    delete plans.plansByDeviceId.ev.carChargeLimit;
    const renderInput = resolveRenderInput(input);

    expect(renderInput.status).toBe('pending');
    if (renderInput.status !== 'pending') throw new Error('Expected unplugged hero');
    expect(renderInput.pending.hero.headline).toBe('Charging paused — EV unplugged');
    expect(renderInput.pending.hero.chips.map((chip) => chip.text)).toEqual(['EV', 'Paused — unplugged']);
  });

  it('reads device idle when a car stopped at its limit has no reading', () => {
    // The charger ends the session at the limit and takes the car's level with it.
    const renderInput = resolveRenderInput(carCapPlanInput({ limitValue: 70, reached: true }, null, {
      diagnosticReasonCode: 'objective_invalid_session',
    }));

    // The status does not depend on the reading: the card reports the same
    // stop the list and the widget do, and leaves out only the progress.
    // The headline names that cause too: "Waiting for the first state-of-charge
    // reading" would contradict a car that has reported, and stopped.
    expect(renderInput).toMatchObject({
      status: 'unavailable',
      reason: 'no_current_reading',
      headline: 'Car stopped at its limit of 70%',
      body: "Your car stopped at its own charge limit of 70%, below this smart task’s 80% target."
        + ' Raise the car’s charge limit to continue the task.',
    });
    expect(JSON.stringify(renderInput)).not.toContain('At risk');
  });

  it('explains a budget-bound cannot-finish task by the budget while the car is still below its limit', () => {
    const input = carCapPlanInput({ limitValue: 70, reached: false }, 50);
    const plan = input.bootstrap.deferredObjectiveActivePlans?.plansByDeviceId.ev;
    if (!plan?.latest) throw new Error('Expected committed plan');
    plan.latest = { ...plan.latest, planStatus: 'cannot_meet', floorShortfallCause: 'budget' };

    plan.report = { ...plan.report, status: 'cannot_meet' };
    // Raising the car's limit would not finish a task today's budget cannot
    // fund, so the budget sentence and its Open Budget button stay.
    const payload = expectReady(resolveRenderInput(input));
    expect(payload.hero.metaLine).toMatch(/today's daily budget is fully booked/i);
    expect(payload.hero.recourse?.label).toBe('Open Budget');
  });

  it('keeps a car stopped at its limit as the cause of a budget-bound task', () => {
    const input = carCapPlanInput({ limitValue: 70, reached: true }, 70);
    const plan = input.bootstrap.deferredObjectiveActivePlans?.plansByDeviceId.ev;
    if (!plan?.latest) throw new Error('Expected committed plan');
    plan.latest = { ...plan.latest, planStatus: 'cannot_meet', floorShortfallCause: 'budget' };

    const payload = expectReady(resolveRenderInput(input));
    expect(payload.hero.metaLine).toContain('Your car stopped at its own charge limit of 70%');
    expect(payload.hero.recourse).toBeNull();
  });

  it('shows a device idle energy task with measured progress and no future forecast', () => {
    const now = new Date(2026, 0, 1, 13);
    const deadline = atLocalHour(now, 4);
    const plan: DeferredObjectiveActivePlanV1 = {
      ...buildHeaterActivePlan({ now, deadline, plannedHourOffsets: [1, 2], plannedKWhPerHour: 2 }),
      objectiveKind: 'energy',
      targetValue: 6,
      liveCompletion: { kind: 'device_idle' },
      diagnosticReasonCode: 'objective_not_accepting_energy',
    };
    const bootstrap = buildBootstrap({
      objectivesByDeviceId: {
        heater: { enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 6, deadlineAtMs: deadline.getTime() },
      },
    }, plan);
    bootstrap.deferredObjectiveActivePlans!.plansByDeviceId.heater = toResolvedActivePlan(plan, () => 2, null);
    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices: [{ available: true, id: 'heater', name: 'Relay', targets: [], binaryControl: { on: true } }],
      prices: pricesPayload(hourlyPrices(now, [100, 90, 90, 100])),
      nowMs: now.getTime(),
    }));
    expect(payload.hero.chips).toContainEqual({ text: 'Device idle', tone: 'info' });
    expect(payload.hero.deliveredSoFarLine).toBe('Delivered 2.0 of 6.0 kWh');
    expect(payload.hero.metaLine).toContain('For example, a water heater stops heating when it reaches its set temperature.');
    expect(payload.timeline.hours.some((hour) => hour.planned)).toBe(false);
    expect(payload.trajectory.plannedPoints).toEqual([]);
    expect(payload.trajectory.deadlineDanger).toBe(false);
    expect(payload.trajectory.cardTitle).toBe('Energy delivered');
    expect(payload.trajectory.stateline).toEqual({
      emphasis: 'Delivered 2.0 kWh', rest: 'target 6.0 kWh', tone: 'ok', verdict: null,
    });
  });

  it('reports a confirmed stop as at risk with the device-side reason, matching the list and widget', () => {
    // The car's limit (90 %) is above the target, so only the device-side cause explains the risk.
    const payload = expectReady(resolveRenderInput(carCapPlanInput(
      { limitValue: 90, reached: false }, 60, { diagnosticReasonCode: 'objective_not_accepting_energy' },
    )));
    expect(payload.hero.chips).toContainEqual({ text: 'At risk', tone: 'warn' });
    expect(payload.hero.metaLine).toBe(
      'The device stopped taking power while PELS allowed it to run. Check the device. '
        + 'For example, a water heater stops heating when it reaches its set temperature.',
    );
    expect(payload.hero.recourse).toBeNull();
  });

  it('reports a car stopped at a lower limit as device idle while the reading is available', () => {
    const payload = expectReady(resolveRenderInput(carCapPlanInput({ limitValue: 70, reached: true }, 70)));
    expect(payload.hero.metaLine).toBe("Your car stopped at its own charge limit of 70%, below this smart task’s 80% target."
      + ' Raise the car’s charge limit to continue the task.');
    expect(payload.hero.chips).toContainEqual({ text: 'Device idle', tone: 'info' });
    // A battery level, not delivered energy: no delivered line.
    expect(payload.hero.deliveredSoFarLine).toBeNull();
    expect(payload.hero.chips.map((chip) => chip.text)).not.toContain('At risk');
    expect(payload.hero.recourse).toBeNull();
    // Its chart states the battery level, untoned, not energy delivered.
    expect(payload.trajectory.cardTitle).toBe('Will it reach 80% in time?');
    expect(payload.trajectory.stateline).toEqual({
      emphasis: 'Now 70%', rest: 'target 80%', tone: 'neutral', verdict: null,
    });
  });

  it('omits the bootstrap note once the revision has been refined to learned data', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = evDevices({ stateOfCharge: stateOfChargeFixture({ percent: 40 }), planningPowerKw: 7 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const learnedRevision = {
      revision: 2,
      revisedAtMs: now.getTime(),
      computedFromPricesUpTo: deadline.getTime(),
      reason: 'rate_refined' as const,
      hours: [{ startsAtMs: atLocalHour(now, 0).getTime(), endsAtMs: (atLocalHour(now, 0).getTime()) + 3_600_000, plannedKWh: 3 }],
      energyNeededKWh: 3,
      planStatus: 'on_track' as const,
      kwhPerUnitSource: 'learned' as const,
      speedMode: 'auto' as const,
      rateMean: 0.15,
    };
    const activePlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'ev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 60,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: false,
      objectiveSignature: 'sig',
      original: {
        ...learnedRevision,
        revision: 1,
        reason: 'flow_card' as const,
        kwhPerUnitSource: 'bootstrap' as const,
        speedMode: 'learning' as const,
        rateMean: 1,
      },
      latest: learnedRevision,
    };
    const bootstrap = buildBootstrap(evObjectiveSettings(deadline, 60), activePlan);

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'ev',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.planInputs.perUnitRateLabel).toBe('0.15 kWh');
    expect(payload.planInputs.perUnitRateNote).toBeNull();
  });

  it('honours the revision\'s recorded rateMean + speedMode over the provenance mean', () => {
    // The latest revision's flat `rateMean` / `speedMode` are what the plan was
    // sized with. The provenance's learned mean (0.40) deliberately differs from
    // the recorded rate (0.22) to prove the revision's figure wins.
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = evDevices({ stateOfCharge: stateOfChargeFixture({ percent: 40 }), planningPowerKw: 7 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const revision = {
      revision: 2,
      revisedAtMs: now.getTime(),
      computedFromPricesUpTo: deadline.getTime(),
      reason: 'rate_refined' as const,
      hours: [{ startsAtMs: atLocalHour(now, 0).getTime(), endsAtMs: (atLocalHour(now, 0).getTime()) + 3_600_000, plannedKWh: 3 }],
      energyNeededKWh: 3,
      planStatus: 'on_track' as const,
      kwhPerUnitSource: 'learned' as const,
      rateMean: 0.22,
      speedMode: 'auto' as const,
      planningSpeedKw: 7,
      estimatedDurationText: '3h',
    };
    const kwhPerUnitProvenance = {
      source: 'learned' as const,
      kWhPerUnit: 0.40,
      acceptedSamples: 8,
      confidence: 'high' as const,
      displayConfidence: 'high' as const,
      lastAcceptedAtMs: now.getTime(),
    };
    const activePlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'ev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 60,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: false,
      objectiveSignature: 'sig',
      kwhPerUnitProvenance,
      original: revision,
      latest: revision,
    };
    const bootstrap = buildBootstrap(evObjectiveSettings(deadline, 60), activePlan);

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'ev',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.planInputs.perUnitRateLabel).toBe('0.22 kWh');
    expect(payload.planInputs.perUnitRateNote).toBeNull();
  });

  it('uses the persisted learning speedMode + bootstrap rateMean', () => {
    // Bootstrap case: the producer persisted `speedMode: 'learning'` and the
    // bootstrap rate. The hero badge and the bootstrap note must both come from
    // the flat fields.
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = evDevices({ stateOfCharge: stateOfChargeFixture({ percent: 40 }), planningPowerKw: 7 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const revision = {
      revision: 1,
      revisedAtMs: now.getTime(),
      computedFromPricesUpTo: deadline.getTime(),
      reason: 'flow_card' as const,
      hours: [{ startsAtMs: atLocalHour(now, 0).getTime(), endsAtMs: (atLocalHour(now, 0).getTime()) + 3_600_000, plannedKWh: 7 }],
      energyNeededKWh: 20,
      planStatus: 'on_track' as const,
      kwhPerUnitSource: 'bootstrap' as const,
      rateMean: 0.15,
      speedMode: 'learning' as const,
      planningSpeedKw: 7,
      estimatedDurationText: '2h 51m',
    };
    const activePlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'ev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 60,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: false,
      objectiveSignature: 'sig',
      original: revision,
      latest: revision,
    };
    const bootstrap = buildBootstrap(evObjectiveSettings(deadline, 60), activePlan);

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'ev',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.planInputs.perUnitRateLabel).toBe('0.15 kWh');
    expect(payload.planInputs.perUnitRateNote).toBe('Estimated — refining as PELS observes charging.');
  });

  it('surfaces the kWhPerUnit provenance rows when the active plan carries a learned profile', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const lastAccepted = new Date(2026, 0, 1, 11, 0, 0, 0);
    const devices = evDevices({ stateOfCharge: stateOfChargeFixture({ percent: 40 }), planningPowerKw: 7 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const learnedRevision = {
      revision: 2,
      revisedAtMs: now.getTime(),
      computedFromPricesUpTo: deadline.getTime(),
      reason: 'rate_refined' as const,
      hours: [{ startsAtMs: atLocalHour(now, 0).getTime(), endsAtMs: (atLocalHour(now, 0).getTime()) + 3_600_000, plannedKWh: 3 }],
      energyNeededKWh: 3,
      planStatus: 'on_track' as const,
      kwhPerUnitSource: 'learned' as const,
    };
    const activePlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'ev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 60,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: false,
      objectiveSignature: 'sig',
      kwhPerUnitProvenance: {
        source: 'learned',
        kWhPerUnit: 0.42,
        acceptedSamples: 12,
        confidence: 'medium',
        lastAcceptedAtMs: lastAccepted.getTime(),
      },
      original: learnedRevision,
      latest: learnedRevision,
    };
    const bootstrap = buildBootstrap(evObjectiveSettings(deadline, 60), activePlan);

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'ev',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    // `Learned rate` row is intentionally absent — the card's headline row now
    // carries the rate value, so the provenance section drops the duplicate.
    const labels = payload.planInputs.provenanceRows.map((row) => row.label);
    expect(labels).toEqual(['Source', 'Readings used', 'Latest reading used']);
    const byLabel = Object.fromEntries(payload.planInputs.provenanceRows.map((row) => [row.label, row.value]));
    expect(byLabel.Source).toBe('Learned from power readings');
    expect(byLabel['Readings used']).toBe('12 accepted power readings · medium confidence');
    // `lastAccepted` sits 2h before `now`, well inside the 24h freshness
    // window — expect a relative "Updated …" string, not a stale timestamp.
    expect(byLabel['Latest reading used']).toBe('Updated 2 hours ago');
  });

  it('surfaces a single "Starting estimate" provenance row when the plan still uses bootstrap', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = evDevices({ stateOfCharge: stateOfChargeFixture({ percent: 40 }), planningPowerKw: 7 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const bootstrapRevision = {
      revision: 1,
      revisedAtMs: now.getTime(),
      computedFromPricesUpTo: deadline.getTime(),
      reason: 'flow_card' as const,
      hours: [{ startsAtMs: atLocalHour(now, 0).getTime(), endsAtMs: (atLocalHour(now, 0).getTime()) + 3_600_000, plannedKWh: 7 }],
      energyNeededKWh: 7,
      planStatus: 'on_track' as const,
      kwhPerUnitSource: 'bootstrap' as const,
    };
    const activePlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'ev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 60,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: false,
      objectiveSignature: 'sig',
      kwhPerUnitProvenance: {
        source: 'bootstrap',
        kWhPerUnit: null,
        acceptedSamples: 0,
        confidence: null,
        lastAcceptedAtMs: null,
      },
      original: bootstrapRevision,
      latest: bootstrapRevision,
    };
    const bootstrap = buildBootstrap(evObjectiveSettings(deadline, 60), activePlan);

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'ev',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.planInputs.provenanceRows).toEqual([
      { label: 'Source', value: 'Starting estimate', tone: null },
    ]);
  });

  it('returns an empty provenance row list when the plan has no provenance snapshot', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = evDevices({ stateOfCharge: stateOfChargeFixture({ percent: 40 }), planningPowerKw: 7 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const learnedRevision = {
      revision: 2,
      revisedAtMs: now.getTime(),
      computedFromPricesUpTo: deadline.getTime(),
      reason: 'rate_refined' as const,
      hours: [{ startsAtMs: atLocalHour(now, 0).getTime(), endsAtMs: (atLocalHour(now, 0).getTime()) + 3_600_000, plannedKWh: 3 }],
      energyNeededKWh: 3,
      planStatus: 'on_track' as const,
      kwhPerUnitSource: 'learned' as const,
    };
    // Legacy persisted plan: no `kwhPerUnitProvenance` field.
    const activePlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'ev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 60,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: false,
      objectiveSignature: 'sig',
      original: learnedRevision,
      latest: learnedRevision,
    };
    const bootstrap = buildBootstrap(evObjectiveSettings(deadline, 60), activePlan);

    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'ev',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.planInputs.provenanceRows).toEqual([]);
  });

  it('totals every allocated hour into "Needs X kWh", including hours that have already elapsed', () => {
    // Pins the semantics noted in deadlinePlanResolvers.ts: when a plan has past hours, the
    // hero reports the total allocation the planner sized, not just the future portion.
    const planStart = new Date(2026, 0, 1, 10, 0, 0, 0);
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(21, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const allocatedRevision = {
      revision: 1,
      revisedAtMs: planStart.getTime(),
      computedFromPricesUpTo: deadline.getTime(),
      reason: 'flow_card' as const,
      // Two past hours (at planStart and planStart+1h) and one future hour, 1.5 kWh each.
      hours: [
        { startsAtMs: planStart.getTime(), endsAtMs: (planStart.getTime()) + 3_600_000, plannedKWh: 1.5 },
        { startsAtMs: planStart.getTime() + 60 * 60 * 1000, endsAtMs: (planStart.getTime() + 60 * 60 * 1000) + 3_600_000, plannedKWh: 1.5 },
        { startsAtMs: atLocalHour(now, 1).getTime(), endsAtMs: (atLocalHour(now, 1).getTime()) + 3_600_000, plannedKWh: 1.5 },
      ],
      energyNeededKWh: 4.5,
      planStatus: 'on_track' as const,
    };
    const activePlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'heater',
      deviceName: 'Connected 300',
      objectiveKind: 'temperature',
      targetValue: 22,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: planStart.getTime(),
      pending: false,
      objectiveSignature: 'sig',
      original: allocatedRevision,
      latest: allocatedRevision,
    };
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), activePlan),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));
    // 3 hours × 1.5 kWh = 4.5 kWh total, not just the 1.5 kWh future hour.
    expect(payload.hero.stats.find((stat) => stat.label === 'Needs')?.value).toContain('4.5 kWh');
  });

  it('surfaces flow-scheme actionable copy when the missing horizon is on the user’s Flow', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload({ prices: [], priceScheme: 'flow', lastFetched: now.toISOString() });
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0],
      plannedKWhPerHour: 2,
    }));

    const renderInput = resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.hero.headline).toBe('Waiting for tomorrow’s prices from your Flow');
    expect(renderInput.pending.hero.metaLine).toContain('Set tomorrow’s external prices');
    expect(renderInput.pending.hero.metaLine).toContain('Last price update:');
  });

  it('keeps managed-scheme copy neutral and surfaces last-update time when present', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload({ prices: [], priceScheme: 'norway', lastFetched: now.toISOString() });
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0],
      plannedKWhPerHour: 2,
    }));

    const renderInput = resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.hero.headline).toBe('PELS has no electricity prices');
    expect(renderInput.pending.hero.metaLine).not.toContain('Flow');
    expect(renderInput.pending.hero.metaLine).toContain('Last price update:');
  });

  it('omits the last-update hint when combinedPrices has no lastFetched', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload({ prices: [], priceScheme: 'norway' });
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0],
      plannedKWhPerHour: 2,
    }));

    const renderInput = resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.hero.metaLine).not.toContain('Last price update:');
  });

  // Live hero chip ordering — canonical `[kind, ?status, ?confidence]`.
  // The state chip is no longer rendered on the live hero: the
  // headline already carries the live state (`Heating from HH:MM`,
  // `Charging now`, `On track …`, `Cannot finish`). Pending heroes still emit
  // the state chip in their own builder. High-confidence learned profiles
  // produce no confidence chip (suppressed for the common case).
  it('orders live hero chips as [kind, ?cannotMeet, ?confidence]', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [2],
        plannedKWhPerHour: 2,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    const chipTexts = payload.hero.chips.map((chip) => chip.text);
    // High-confidence learned profile suppresses the confidence chip: the
    // healthy plan reads with only the kind chip.
    expect(chipTexts).toEqual(['Temperature']);
  });

  it('headline names the planned start time when no hour is currently active', () => {
    // First charging hour at offset 2; headline should read "Heating from
    // 15:00" instead of the bare "Waiting until 15:00".
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [2],
        plannedKWhPerHour: 2,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.hero.headline).toBe(
      `Heating from ${String(atLocalHour(now, 2).getHours()).padStart(2, '0')}:00`,
    );
  });

  it('cannot-meet meta line falls back to a kind-specific named reason when shortfall is zero', () => {
    // Cannot-meet plan with no UI-derived shortfall and no daily-budget
    // exhaustion must still surface the blameless "may not reach the target"
    // sentence — never the old "can't determine why" dead-end. The planner has
    // already classified the plan as cannot-meet, so the UI must not contradict
    // that with an "unknown cause" admission just because its own (learned-rate)
    // projection landed at-or-above target (smart-task hero walk).
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 2);
    const devices = heaterDevices({ temperature: heaterTemperature(21.999, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 100]));

    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [0, 1],
        plannedKWhPerHour: 0.0005,
        energyNeededKWh: 0.001,
        planStatus: 'cannot_meet',
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.hero.chips.some((chip) => chip.text === 'Cannot finish')).toBe(true);
    expect(payload.hero.metaLine).toMatch(/not enough time for this target/i);
    expect(payload.hero.metaLine).not.toMatch(/can't determine why/i);
  });

  it('shows planning speed and estimated duration when the latest revision carries them', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    // Recorder-style revision with a learned rate + energy need. The hero's
    // "Needs" stat pair carries the energy figure as a bold payoff value (the
    // former grey `Needs … · kW · duration · mode` metadata wall was retired
    // in favour of the Needs / Est. cost stat pairs).
    const revision = {
      revision: 1,
      revisedAtMs: now.getTime(),
      computedFromPricesUpTo: deadline.getTime(),
      reason: 'flow_card' as const,
      hours: [{ startsAtMs: atLocalHour(now, 0).getTime(), endsAtMs: (atLocalHour(now, 0).getTime()) + 3_600_000, plannedKWh: 4 }],
      energyNeededKWh: 4,
      planStatus: 'on_track' as const,
      kwhPerUnitSource: 'learned' as const,
      planningSpeedKw: 2,
      estimatedDurationText: '2h',
    };
    const activePlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'heater',
      deviceName: 'Connected 300',
      objectiveKind: 'temperature',
      targetValue: 22,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: false,
      objectiveSignature: 'sig',
      original: revision,
      latest: revision,
    };

    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), activePlan),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.hero.stats.find((stat) => stat.label === 'Needs')?.value).toContain('4.0 kWh');
  });

  it('renders the Paused — unplugged pending hero when the active plan reports invalid_session', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = evDevices({ planningPowerKw: 7 });
    const prices = pricesPayload({ prices: [] });
    const pendingPlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'ev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 80,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: true,
      pendingReason: 'invalid_session',
      objectiveSignature: 'sig',
      original: null,
      latest: null,
    };
    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(evObjectiveSettings(deadline, 80), pendingPlan),
      deviceId: 'ev',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.hero.headline).toBe('Charging paused — EV unplugged');
    const chipTexts = renderInput.pending.hero.chips.map((chip) => chip.text);
    expect(chipTexts).toEqual(['EV', 'Paused — unplugged']);
  });

  it('renders the Learning energy use pending hero when the active plan reports missing_capacity', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ name: 'Bathroom heater', temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload({ prices: [] });
    const pendingPlan: DeferredObjectiveActivePlanV1 = {
      ...buildHeaterActivePlan({ now, deadline, plannedHourOffsets: [], plannedKWhPerHour: 0 }),
      pending: true,
      pendingReason: 'missing_capacity',
      original: null,
      latest: null,
    };

    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), pendingPlan),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.hero.headline).toBe('Learning energy use');
    expect(renderInput.pending.hero.metaLine).toMatch(/power and temperature readings while it runs/i);
    const chipTexts = renderInput.pending.hero.chips.map((chip) => chip.text);
    expect(chipTexts).toEqual(['Temperature', 'Waiting for a plan']);
  });

  it('omits the revision-reason readout line on hours that have not changed', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 4);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [1],
        plannedKWhPerHour: 2,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));
    for (const hour of payload.timeline.hours) {
      expect(hour.readout.secondary).toBeNull();
      expect(hour.changed).toBe(false);
    }
  });

  it('sets the revision-reason readout line on changed hours and null on unchanged hours', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [1],
        latestHourOffsets: [2],
        plannedKWhPerHour: 2,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));
    const changedHours = payload.timeline.hours.filter((h) => h.changed);
    const unchangedHours = payload.timeline.hours.filter((h) => !h.changed);
    expect(changedHours.length).toBeGreaterThan(0);
    for (const hour of changedHours) {
      expect(hour.readout.secondary).toBe('Updated as new prices arrived');
    }
    for (const hour of unchangedHours) {
      expect(hour.readout.secondary).toBeNull();
    }
  });

  it.each([
    [true, { breaksAvoided: 2, extraCost: 0.4, priceUnit: 'kr' }, 'The joined plan avoided 2 charging breaks for 0.40 kr extra.'],
    [true, { breaksAvoided: 1, extraCost: 0, priceUnit: 'kr' }, 'The joined plan avoided 1 charging break at no extra cost.'],
    [true, { breaksAvoided: 1, extraCost: -0.1, priceUnit: 'EUR' }, 'The joined plan avoided 1 charging break and saved 0.10 EUR.'],
    [false, undefined, undefined],
  ] as const)('explains continuous charging (%s, %j)', (enabled, continuity, caption) => {
    const nowMs = Date.UTC(2026, 0, 1, 13);
    const atMinute = (minute: number) => nowMs + minute * 60_000;
    const deadlineAtMs = atMinute(75);
    const original: DeferredObjectiveActivePlanRevisionV1 = {
      revision: 1, revisedAtMs: nowMs, computedFromPricesUpTo: deadlineAtMs, reason: 'flow_card',
      hours: [
        { startsAtMs: nowMs, coversFromMs: atMinute(5), endsAtMs: atMinute(15), plannedKWh: 0.2 },
        { startsAtMs: atMinute(30), endsAtMs: atMinute(45), plannedKWh: 0.3 },
        { startsAtMs: atMinute(45), endsAtMs: atMinute(60), plannedKWh: 0.3 },
        { startsAtMs: atMinute(60), endsAtMs: deadlineAtMs, plannedKWh: 0.3 },
      ],
      energyNeededKWh: 1.1, planStatus: 'on_track',
    };
    const latest: DeferredObjectiveActivePlanRevisionV1 = {
      ...original, revision: 2, revisedAtMs: nowMs + 100, reason: 'prices_revised',
      ...(continuity ? { chargingContinuity: continuity } : {}),
      hours: [
        { startsAtMs: nowMs, coversFromMs: atMinute(5), endsAtMs: atMinute(45), plannedKWh: 0.8, ...(enabled ? { keepCharging: true } : {}) },
        { startsAtMs: atMinute(45), endsAtMs: atMinute(60), plannedKWh: 0.3 },
      ],
    };
    const bootstrap = buildBootstrap({
      objectivesByDeviceId: { ev: { enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 1.1, deadlineAtMs } },
    }, {
      deviceId: 'ev', deviceName: 'Garage EV', objectiveKind: 'energy', targetValue: 1.1, deadlineAtMs,
      startedAtMs: nowMs, pending: false, objectiveSignature: 'energy-task', original, latest,
      liveCompletion: { kind: 'unmet', status: 'on_track' },
    });
    const payload = expectReady(resolveRenderInput({
      bootstrap, nowMs, deviceId: 'ev', devices: evDevices({}),
      prices: {
        ...pricesPayload(null),
        taskPricePeriods: [100, 115, 100, 100, 100].map((price, index) => ({
          startsAtMs: atMinute(index * 15), endsAtMs: atMinute((index + 1) * 15),
          price, planningPrice: price, isExpensive: index === 1, isCheap: index !== 1,
        })),
      },
    }));

    expect(payload.timeline.continuityCaption).toBe(caption);
    const note = 'Part of a run planned to avoid charging breaks';
    const revision = 'Updated as new prices arrived';
    expect(payload.timeline.hours.map((hour) => [hour.startsAtMs, hour.planned, hour.readout.secondary])).toEqual([
      [nowMs, false, null],
      [atMinute(5), true, enabled ? note : null],
      [atMinute(15), true, enabled ? `${note} · ${revision}` : revision],
      [atMinute(30), true, enabled ? note : null],
      [atMinute(45), true, null],
      [atMinute(60), false, revision],
    ]);
  });

  it('builds the trajectory payload: staircase to target, run bands, ready stateline', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        // 2 planned hours × 2 kWh = energyNeededKWh 4 over a 4 °C climb →
        // 1 °C per kWh; the staircase rises 18 → 20 → 22 across 14:00–16:00.
        plannedHourOffsets: [1, 2],
        plannedKWhPerHour: 2,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    const trajectory = payload.trajectory;
    expect(trajectory.cardTitle).toBe('Will it reach 22.0 °C in time?');
    expect(trajectory.targetLabel).toBe('Target 22.0 °C');
    expect(trajectory.targetValue).toBe(22);
    expect(trajectory.nowPoint).toEqual([now.getTime(), 18]);
    // No recorder samples in the fixture → the measured series is just the
    // live "now" reading.
    expect(trajectory.measuredPoints).toEqual([[now.getTime(), 18]]);
    // Staircase: flat to 14:00, riser to 20, flat to 15:00, riser to 22,
    // then flat through the post-deadline pad.
    const h14 = atLocalHour(now, 1).getTime();
    const h15 = atLocalHour(now, 2).getTime();
    expect(trajectory.plannedPoints).toEqual([
      [now.getTime(), 18],
      [h14, 18], [h14, 20],
      [h15, 20], [h15, 22],
      [trajectory.xMaxMs, 22],
    ]);
    // One contiguous run band over the two planned hours, labeled with the
    // same kind verb the schedule chart's planned band uses.
    expect(trajectory.runBands).toEqual([
      { fromMs: h14, toMs: atLocalHour(now, 3).getTime(), label: 'Heating' },
    ]);
    expect(trajectory.shortfall).toBeNull();
    expect(trajectory.deadlineDanger).toBe(false);
    expect(trajectory.deadlineMarkLabel).toBe('deadline');
    expect(trajectory.stateline.tone).toBe('ok');
    expect(trajectory.stateline.emphasis).toBe('18.0 °C now');
    // On-track stateline drops the projected-ready tail (the hero status row
    // carries it above the fold) — the caption reads just "… now · on track".
    expect(trajectory.stateline.rest).toBe('on track');
    // Target reached at the end of the 15:00 hour → 16:00, 3 h before the
    // 19:00 deadline — the projection lives on the verdict the hero renders.
    expect(trajectory.stateline.verdict?.label).toBe('On track');
    expect(trajectory.stateline.verdict?.supporting).toContain('projected ready ≈');
    expect(trajectory.stateline.verdict?.supporting).toContain('3 hours before the deadline');
  });

  it('flags the trajectory shortfall when booked energy cannot reach the target', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 4);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        // Needs 4 kWh for the 4 °C climb but only 2 kWh is booked → the
        // staircase tops out at 20 °C, 2 °C short of 22.
        plannedHourOffsets: [1],
        plannedKWhPerHour: 2,
        energyNeededKWh: 4,
        planStatus: 'cannot_meet',
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    const trajectory = payload.trajectory;
    expect(trajectory.shortfall).toEqual({
      fromValue: 20,
      toValue: 22,
      label: '2 °C short',
    });
    expect(trajectory.deadlineDanger).toBe(true);
    expect(trajectory.deadlineMarkLabel).toMatch(/^deadline \d{2}:\d{2}$/);
    expect(trajectory.stateline).toEqual({
      emphasis: 'Projected 20.0 °C at the deadline',
      rest: '2 °C short',
      tone: 'danger',
      verdict: null,
    });
  });

  it('readout: idle current hour names the next planned start; planned hours carry kWh', () => {
    const now = new Date(2026, 0, 1, 13, 30, 0, 0);
    const hourStart = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(hourStart, 4);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(hourStart, [100, 101, 102, 103]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now: hourStart,
        deadline,
        plannedHourOffsets: [2],
        plannedKWhPerHour: 2,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    expect(payload.timeline.nowIndex).toBe(0);
    // Idle current hour: never claims "Heating" — names when it starts
    // (15:00, the planned hour) so the readout agrees with the hero.
    // Capitalized like its sibling segments; the kind verb stays lowercase
    // mid-sentence.
    expect(payload.timeline.hours[0]?.readout.primary).toMatch(
      /^Now · 1\.00 kr\/kWh · Idle — heating starts \d{2}:\d{2}$/,
    );
    expect(payload.timeline.hours[2]?.readout.primary).toContain('Heating 2.0 kWh planned');
    expect(payload.timeline.hours[1]?.readout.primary).toContain('Not scheduled');
  });

  it('says the heater runs on available power while a booking without energy is in effect', () => {
    const hourStart = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(hourStart, 4);
    const plan = buildHeaterActivePlan({ now: hourStart, deadline, plannedHourOffsets: [2], plannedKWhPerHour: 2 });
    plan.latest.hours = [{
      startsAtMs: hourStart.getTime(), endsAtMs: hourStart.getTime() + 2 * 3_600_000, plannedKWh: 0,
    }, ...plan.latest.hours];
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), plan),
      deviceId: 'heater',
      devices: heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 }),
      prices: pricesPayload(hourlyPrices(hourStart, [100, 101, 102, 103])),
      nowMs: hourStart.getTime() + 30 * 60_000,
    }));

    expect(payload.timeline.hours[0]?.readout.primary).toBe('Now · 1.00 kr/kWh · Heating when power is available');
    expect(payload.hero.headline).toBe('Heating when power is available');
    expect(payload.hero.headlineReason).toBeNull();
  });

  // P0 regression: an empty price window used to reach `toCategoryAxisX` with
  // `lastIndex = -1`, indexing `hours[-1]` → TypeError. The normal path routes
  // zero-hour windows to `awaiting_prices` before `buildTimeline`, so this
  // exercises the guard directly.
  it('buildTimeline returns a flat empty timeline when the hour window is empty', async () => {
    const { buildTimeline } = await import('../src/ui/deadlinePlanTimeline.ts');
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const plan = buildHeaterActivePlan({
      now, deadline: new Date(2026, 0, 1, 19, 0, 0, 0), plannedHourOffsets: [], plannedKWhPerHour: 0,
    });
    const timeline = buildTimeline(
      readyHeaterPayload(plan, [], now.getTime(), heatingProgress(18)),
      heaterSchedule(new Map()),
    );
    expect(timeline.hours).toEqual([]);
    expect(timeline.nowIndex).toBeNull();
    // Empty data keeps the same timestamp coordinates as a populated chart.
    expect(timeline.nowAxisX).toBe(now.getTime());
    expect(timeline.deadlineAxisX).toBe(plan.deadlineAtMs);
    expect(timeline.deadlineMarkLabel).toMatch(/^deadline /);
    expect(timeline.cheapestHoursCaption).toBeNull();
  });

  it('shows progress during unpriced fallback without presenting an expired price as current', async () => {
    const { buildTimeline } = await import('../src/ui/deadlinePlanTimeline.ts');
    const { buildTrajectory } = await import('../src/ui/deadlinePlanTrajectory.ts');
    const hourMs = 3_600_000;
    const startMs = new Date(2026, 0, 1, 13).getTime();
    const nowMs = startMs + 2 * hourMs;
    const fallbackEndMs = nowMs + 2 * hourMs;
    const plan = buildHeaterActivePlan({
      now: new Date(startMs), deadline: new Date(fallbackEndMs + hourMs),
      plannedHourOffsets: [0], plannedKWhPerHour: 2,
    });
    plan.latest.partialPriceSchedule = {
      fallbackStartsAtMs: nowMs,
      fallbackWindows: [{ startsAtMs: nowMs, endsAtMs: fallbackEndMs, plannedKWh: 2 }],
    };
    const input = readyHeaterPayload(plan, [{
      startsAtMs: startMs, endMs: startMs + hourMs, price: 100, planningPrice: 100,
    }], nowMs, heatingProgress(20));
    const schedule = heaterSchedule(new Map([[startMs, 2]]));

    const timeline = buildTimeline(input, schedule);
    expect(timeline.nowIndex).toBeNull();
    expect(timeline.hours[0]?.readout.primary).toMatch(/^\d{2}:\d{2}–\d{2}:\d{2} · 1\.00 kr\/kWh/);

    const trajectory = buildTrajectory(input, schedule);
    expect(trajectory.shortfall).toBeNull();
    expect(trajectory.plannedPoints).toContainEqual([fallbackEndMs, 22]);
    expect(trajectory.runBands).toContainEqual({ fromMs: nowMs, toMs: fallbackEndMs, label: 'Heating' });
  });

  it('shows available-power work inside a priced period while costing only the priced bookings', () => {
    const hourMs = 3_600_000;
    const start = new Date(2026, 0, 1, 13);
    const nowMs = start.getTime() + hourMs / 2;
    const deadline = atLocalHour(start, 4);
    const plan = buildHeaterActivePlan({ now: start, deadline, plannedHourOffsets: [1], plannedKWhPerHour: 2 });
    plan.latest.partialPriceSchedule = {
      fallbackStartsAtMs: nowMs,
      fallbackWindows: [{ startsAtMs: nowMs, endsAtMs: start.getTime() + hourMs, plannedKWh: 1 }],
    };
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), plan),
      deviceId: 'heater',
      devices: heaterDevices({ temperature: heaterTemperature(19, 20), planningPowerKw: 2 }),
      prices: pricesPayload(hourlyPrices(start, [100, 200])),
      nowMs,
    }));

    expect(payload.timeline.hours[0]?.planned).toBe(false);
    expect(payload.timeline.hours[1]).toMatchObject({
      startsAtMs: nowMs,
      planned: true,
      readout: {
        primary: 'Now · 1.00 kr/kWh · Heating 1.0 kWh planned',
        secondary: 'Planned on available power',
      },
    });
    expect(payload.timeline.cheapestHoursCaption).toBe('Scheduled 1h · avg 2.00 kr/kWh');
  });

  it('buildTimeline shows the planning price for the schedule while cost stays on import', async () => {
    const { buildTimeline } = await import('../src/ui/deadlinePlanTimeline.ts');
    const hourStartMs = new Date(2026, 0, 1, 13, 0, 0, 0).getTime();
    const HOUR = 60 * 60 * 1000;
    // Import 100 øre, planning 20 øre (a surplus hour). The displayed price must
    // follow planning; a non-diverging control hour keeps import === planning.
    const hours = [
      { startsAtMs: hourStartMs, endsAtMs: (hourStartMs) + 3_600_000, endMs: hourStartMs + HOUR, price: 100, planningPrice: 20 },
      { startsAtMs: hourStartMs + HOUR, endsAtMs: (hourStartMs + HOUR) + 3_600_000, endMs: hourStartMs + 2 * HOUR, price: 80, planningPrice: 80 },
    ];
    const plan = buildHeaterActivePlan({
      now: new Date(hourStartMs), deadline: new Date(hourStartMs + 2 * HOUR), plannedHourOffsets: [0], plannedKWhPerHour: 2,
    });
    const timeline = buildTimeline(
      readyHeaterPayload(plan, hours, hourStartMs, heatingProgress(18)),
      heaterSchedule(new Map([[hourStartMs, 2]])),
    );
    // Planning price scaled by the øre→kr divisor: 20/100 = 0.20, not 1.00.
    expect(timeline.hours[0].priceValue).toBeCloseTo(0.2, 5);
    expect(timeline.hours[0].price).toBe('0.20');
    // The non-diverging hour is byte-identical (planning === import).
    expect(timeline.hours[1].priceValue).toBeCloseTo(0.8, 5);
    // A prosumer hour diverges visibly → the "using your solar" bridge appears.
    expect(timeline.planningPriceNote).toBe('using your solar');
  });

  it('buildTimeline emits no planning note when every hour is on the import price', async () => {
    const { buildTimeline } = await import('../src/ui/deadlinePlanTimeline.ts');
    const hourStartMs = new Date(2026, 0, 1, 13, 0, 0, 0).getTime();
    const HOUR = 60 * 60 * 1000;
    // Non-prosumer: planning === import on every hour (byte-identical).
    const hours = [
      { startsAtMs: hourStartMs, endsAtMs: (hourStartMs) + 3_600_000, endMs: hourStartMs + HOUR, price: 100, planningPrice: 100 },
      { startsAtMs: hourStartMs + HOUR, endsAtMs: (hourStartMs + HOUR) + 3_600_000, endMs: hourStartMs + 2 * HOUR, price: 80, planningPrice: 80 },
    ];
    const plan = buildHeaterActivePlan({
      now: new Date(hourStartMs), deadline: new Date(hourStartMs + 2 * HOUR), plannedHourOffsets: [0], plannedKWhPerHour: 2,
    });
    const timeline = buildTimeline(
      readyHeaterPayload(plan, hours, hourStartMs, heatingProgress(18)),
      heaterSchedule(new Map([[hourStartMs, 2]])),
    );
    expect(timeline.planningPriceNote).toBeNull();
  });

  // `currentValue` already includes the progress made so far in the
  // in-progress hour, so the staircase must credit only the still-ahead
  // fraction of that hour's booked energy (covered-span proration, mirroring
  // the history chart), and the measured line's timestamp dedupe must keep
  // the LIVE reading on a collision. Exercised against `buildTrajectory`
  // directly with `progressPerKWh = 1` so kWh map 1:1 onto °C.
  describe('buildTrajectory staircase proration + measured-line dedupe', () => {
    const hourStart = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(hourStart, 4);
    const hourMs = (offset: number) => atLocalHour(hourStart, offset).getTime();
    const hours = Array.from({ length: 4 }, (_, offset) => ({
      startsAtMs: hourMs(offset), endsAtMs: (hourMs(offset)) + 3_600_000,
      endMs: hourMs(offset + 1),
      price: 100 + offset,
      planningPrice: 100 + offset,
    }));
    const buildParams = (overrides: {
      nowMs: number;
      currentChargeByStartMs: Map<number, number>;
      coversFromMs?: number;
      currentValue?: number;
      progressSamples?: Array<{ atMs: number; value: number | null }>;
    }): [ObjectivePayloadReady, DeadlinePlanSchedule] => {
      const plan = buildHeaterActivePlan({
        now: hourStart,
        deadline,
        plannedHourOffsets: [0],
        plannedKWhPerHour: 2,
      });
      plan.latest.hours = [...overrides.currentChargeByStartMs].map(([startsAtMs, plannedKWh]) => ({
        startsAtMs, endsAtMs: startsAtMs + 3_600_000, plannedKWh,
        ...(startsAtMs === hourMs(0) && overrides.coversFromMs !== undefined
          ? { coversFromMs: overrides.coversFromMs } : {}),
      }));
      const input = readyHeaterPayload(plan, hours, overrides.nowMs, heatingProgress(overrides.currentValue ?? 18));
      if (overrides.progressSamples) input.ctx.activePlan.progressSamples = overrides.progressSamples;
      return [input, heaterSchedule(overrides.currentChargeByStartMs)];
    };

    it('keeps the live now reading when a stored sample collides at exactly nowMs', async () => {
      const { buildTrajectory } = await import('../src/ui/deadlinePlanTrajectory.ts');
      const nowMs = hourMs(0) + 30 * 60 * 1000;
      const trajectory = buildTrajectory(...buildParams({
        nowMs,
        currentChargeByStartMs: new Map([[hourMs(0), 2]]),
        currentValue: 19.8,
        progressSamples: [
          { atMs: hourMs(0) + 10 * 60 * 1000, value: 18.5 },
          { atMs: nowMs, value: 19.4 },
        ],
      }));
      // One point per timestamp; the live reading wins the collision so the
      // measured line ends at the same value the now-dot displays.
      expect(trajectory.measuredPoints).toEqual([
        [hourMs(0) + 10 * 60 * 1000, 18.5],
        [nowMs, 19.8],
      ]);
    });

    it('prorates an untrimmed in-progress hour by its remaining fraction', async () => {
      const { buildTrajectory } = await import('../src/ui/deadlinePlanTrajectory.ts');
      const nowMs = hourMs(0) + 30 * 60 * 1000;
      const trajectory = buildTrajectory(...buildParams({
        nowMs,
        currentChargeByStartMs: new Map([[hourMs(0), 2]]),
      }));
      // Half the hour remains → only 1 of the 2 booked kWh is still ahead.
      expect(trajectory.plannedPoints).toEqual([
        [nowMs, 18],
        [nowMs, 18], [nowMs, 19],
        [trajectory.xMaxMs, 19],
      ]);
      expect(trajectory.shortfall?.fromValue).toBe(19);
    });

    it('adds a bucket already trimmed at this instant whole — no double-trim', async () => {
      const { buildTrajectory } = await import('../src/ui/deadlinePlanTrajectory.ts');
      const nowMs = hourMs(0) + 30 * 60 * 1000;
      const trajectory = buildTrajectory(...buildParams({
        nowMs,
        currentChargeByStartMs: new Map([[hourMs(0), 2]]),
        // The planner trimmed this bucket to `[13:30, 14:00]` at a 13:30
        // revision — its 2 kWh are all still ahead of now.
        coversFromMs: nowMs,
      }));
      expect(trajectory.plannedPoints).toEqual([
        [nowMs, 18],
        [nowMs, 18], [nowMs, 20],
        [trajectory.xMaxMs, 20],
      ]);
    });

    it('prorates a trimmed bucket over its covered span once time passes the trim point', async () => {
      const { buildTrajectory } = await import('../src/ui/deadlinePlanTrajectory.ts');
      const trimMs = hourMs(0) + 30 * 60 * 1000;
      const nowMs = hourMs(0) + 45 * 60 * 1000;
      const trajectory = buildTrajectory(...buildParams({
        nowMs,
        currentChargeByStartMs: new Map([[hourMs(0), 2]]),
        coversFromMs: trimMs,
      }));
      // Covered span 13:30–14:00; 15 of those 30 minutes remain → 1 kWh ahead.
      expect(trajectory.plannedPoints).toEqual([
        [nowMs, 18],
        [nowMs, 18], [nowMs, 19],
        [trajectory.xMaxMs, 19],
      ]);
    });

    // A reading already at/within the 0.05 °C display tolerance of the target
    // with nothing booked leaves the staircase flat (`readyAtMs` stays null) —
    // that must read as ready NOW, never as a "0 °C short" danger line.
    it('treats an already-at-target reading with no booked hours as ready now, not short', async () => {
      const { buildTrajectory } = await import('../src/ui/deadlinePlanTrajectory.ts');
      const nowMs = hourMs(0) + 30 * 60 * 1000;
      const trajectory = buildTrajectory(...buildParams({
        nowMs,
        currentChargeByStartMs: new Map(),
        currentValue: 21.96,
      }));
      expect(trajectory.deadlineDanger).toBe(false);
      expect(trajectory.shortfall).toBeNull();
      expect(trajectory.deadlineMarkLabel).toBe('deadline');
      expect(trajectory.stateline.tone).toBe('ok');
      expect(trajectory.stateline.emphasis).toBe('22.0 °C now');
      // Ready time resolves to now — the verdict stays in the existing ready
      // grammar rather than inventing a satisfied-only variant. The stateline
      // caption is the trimmed "on track" (hero carries the projection).
      expect(trajectory.stateline.rest).toBe('on track');
      expect(trajectory.stateline.verdict?.supporting).toContain('projected ready ≈');
      expect(trajectory.stateline.verdict?.supporting).not.toContain('short');
    });

    it('still books risers and a real ready time when the reading is within tolerance', async () => {
      const { buildTrajectory } = await import('../src/ui/deadlinePlanTrajectory.ts');
      const nowMs = hourMs(0) + 30 * 60 * 1000;
      const trajectory = buildTrajectory(...buildParams({
        nowMs,
        currentChargeByStartMs: new Map([[hourMs(0), 2]]),
        currentValue: 21.96,
      }));
      // The riser still fires (capped at the target) and `readyAtMs` lands at
      // the booked hour's end — 3 hours before the hour-4 deadline — instead
      // of collapsing to "ready now".
      expect(trajectory.plannedPoints).toEqual([
        [nowMs, 21.96],
        [nowMs, 21.96], [nowMs, 22],
        [trajectory.xMaxMs, 22],
      ]);
      expect(trajectory.deadlineDanger).toBe(false);
      expect(trajectory.shortfall).toBeNull();
      expect(trajectory.stateline.verdict?.supporting).toContain('3 hours before the deadline');
    });

    it('skips a fully elapsed hour and adds a fully ahead hour whole', async () => {
      const { buildTrajectory } = await import('../src/ui/deadlinePlanTrajectory.ts');
      const nowMs = hourMs(1) + 30 * 60 * 1000;
      const trajectory = buildTrajectory(...buildParams({
        nowMs,
        currentChargeByStartMs: new Map([[hourMs(0), 2], [hourMs(2), 2]]),
      }));
      // 13:00 fully elapsed → contributes nothing; 15:00 fully ahead → whole
      // 2 kWh riser at its start.
      expect(trajectory.plannedPoints).toEqual([
        [nowMs, 18],
        [hourMs(2), 18], [hourMs(2), 20],
        [trajectory.xMaxMs, 20],
      ]);
    });
  });

  // Wiring check for the proration above: `coversFromMs` persisted on the
  // active plan's current-hour bucket must reach the trajectory staircase
  // through `resolveRenderInput` (via `buildCoverStartByStartMs`).
  it('threads coversFromMs from the active plan into the trajectory staircase', () => {
    const hourStart = new Date(2026, 0, 1, 13, 0, 0, 0);
    const now = new Date(2026, 0, 1, 13, 30, 0, 0);
    const deadline = atLocalHour(hourStart, 4);
    const basePlan = buildHeaterActivePlan({
      now: hourStart,
      deadline,
      plannedHourOffsets: [0, 1],
      plannedKWhPerHour: 2,
    });
    // Mark the current-hour bucket as already trimmed at a 13:30 revision.
    const plan = {
      ...basePlan,
      latest: {
        ...basePlan.latest!,
        hours: basePlan.latest!.hours.map((hour, index) => (
          index === 0 ? { ...hour, coversFromMs: now.getTime() } : hour
        )),
      },
    };
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(hourStart, [100, 101, 102, 103]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), plan),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));
    const h14 = atLocalHour(hourStart, 1).getTime();
    // The trimmed current-hour bucket is added whole (2 kWh → +2 °C at
    // 13:30); without `coversFromMs` it would prorate to +1 °C and flip the
    // verdict to a 1 °C shortfall.
    expect(payload.trajectory.plannedPoints).toEqual([
      [now.getTime(), 18],
      [now.getTime(), 18], [now.getTime(), 20],
      [h14, 20], [h14, 22],
      [payload.trajectory.xMaxMs, 22],
    ]);
    expect(payload.trajectory.shortfall).toBeNull();
  });

  // Single planned-hour predicate: a zero-kWh allocation must not count as
  // planned anywhere — hero start time, timeline bars, readout, or trajectory
  // bands. `buildChargeByStartMs` drops it at construction so `has` and `> 0`
  // consumers can't disagree.
  it('treats a zero-kWh hour as unplanned on every surface', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const plan = buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [1, 2],
      plannedKWhPerHour: 2,
    });
    // Zero out the first allocated hour (offset 1); offset 2 keeps 2 kWh.
    plan.latest.hours[0] = { ...plan.latest.hours[0], plannedKWh: 0 };
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), plan),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));
    const plannedStart = atLocalHour(now, 2);
    const expectedStartLabel = `${String(plannedStart.getHours()).padStart(2, '0')}:00`;
    // Hero names the first hour with real energy, not the zero-kWh hour.
    expect(payload.hero.headline).toBe(`Heating from ${expectedStartLabel}`);
    // Timeline: zero-kWh hour renders unplanned; the readout agrees.
    expect(payload.timeline.hours[1]?.planned).toBe(false);
    expect(payload.timeline.hours[1]?.readout.primary).toContain('Not scheduled');
    expect(payload.timeline.hours[2]?.planned).toBe(true);
    // Trajectory: the run band starts at the real hour too.
    expect(payload.trajectory.runBands).toEqual([
      { fromMs: plannedStart.getTime(), toMs: atLocalHour(now, 3).getTime(), label: 'Heating' },
    ]);
  });

  // `invalid` is neither "on track" nor "at risk" — the ready stateline must
  // not fabricate a status word for it.
  it('omits the stateline status word when the plan status is invalid', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [1, 2],
        plannedKWhPerHour: 2,
        planStatus: 'invalid',
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));
    // Fully booked → ready variant; no status word, no "at risk".
    expect(payload.trajectory.stateline.tone).toBe('ok');
    expect(payload.trajectory.stateline.rest).toMatch(/^projected ready ≈/);
    expect(payload.trajectory.stateline.rest).not.toContain('at risk');
  });

  // Producer-side price comparison for the queued "why" line: "Cheaper than
  // now" only when the planned hours' average beats the current hour's price;
  // otherwise the neutral, always-true phrasing.
  it('verifies the "Cheaper than now" claim against the actual prices', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const buildPrices = (totalsByOffset: (offset: number) => number): SettingsUiPricesPayload => pricesPayload({
      prices: Array.from({ length: 6 }, (_, offset) => ({
        startsAt: atLocalHour(now, offset).toISOString(),
        total: totalsByOffset(offset),
      })),
    });
    const roster = heaterObjectiveSettings(deadline, 22);
    const buildPayload = (prices: SettingsUiPricesPayload) => expectReady(resolveRenderInput({
      bootstrap: buildBootstrap(roster, buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [5],
        plannedKWhPerHour: 4,
      })),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    }));

    // Planned hour (offset 5) at 10 øre vs the current hour at 100 → cheaper.
    const cheaper = buildPayload(buildPrices((offset) => (offset === 5 ? 10 : 100)));
    expect(cheaper.hero.headlineReason).toMatch(/^Cheaper than now — starts at \d{2}:\d{2}\.$/);

    // Current hour is the cheapest bar → the claim would be false; the
    // non-comparative "cheapest times it can use" line renders instead.
    const nowCheapest = buildPayload(buildPrices((offset) => (offset === 0 ? 10 : 100)));
    expect(nowCheapest.hero.headlineReason).toMatch(
      /^Scheduled for the cheapest times it can use — starts at \d{2}:\d{2}\.$/,
    );
  });
});

describe('resolveDeadlineHeroTone', () => {
  it('maps cannot_meet to alert so the rim agrees with the Cannot-finish chip', async () => {
    const { resolveDeadlineHeroTone } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveDeadlineHeroTone('cannot_meet')).toBe('alert');
  });

  it('maps at_risk to warn so an amber rim flags a recoverable shortfall', async () => {
    const { resolveDeadlineHeroTone } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveDeadlineHeroTone('at_risk')).toBe('warn');
  });

  it('maps on_track and satisfied to good so a healthy plan reads green', async () => {
    const { resolveDeadlineHeroTone } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveDeadlineHeroTone('on_track')).toBe('good');
    expect(resolveDeadlineHeroTone('satisfied')).toBe('good');
  });

  it('maps invalid to info — the planner could not produce a valid plan, neutral rim', async () => {
    const { resolveDeadlineHeroTone } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveDeadlineHeroTone('invalid')).toBe('info');
  });
});

describe('buildHeroChips', () => {
  const labels = deadlineLabels('temperature');

  it('omits any live-state chip — the active hero no longer renders state on the chip row', async () => {
    const { buildHeroChips } = await import('../src/ui/deadlinePlanHero.ts');
    const chips = buildHeroChips(
      labels,
      null,
      null,
    );
    // No chip text should equal any of the live-state labels: the
    // headline already says "Heating from HH:MM" / "On track …" / etc.
    const liveStateTexts = Object.values(labels.liveStateChipLabel);
    for (const text of liveStateTexts) {
      expect(chips.some((chip) => chip.text === text)).toBe(false);
    }
    expect(chips.map((chip) => chip.text)).toEqual([labels.kindChipLabel]);
  });

  it('adds the Cannot-finish chip when cannotMeet is true and keeps it in canonical order', async () => {
    const { buildHeroChips } = await import('../src/ui/deadlinePlanHero.ts');
    const chips = buildHeroChips(
      labels,
      { text: labels.cannotMeetChipLabel, tone: 'alert' },
      null,
    );
    expect(chips.some((chip) => chip.text === labels.cannotMeetChipLabel && chip.tone === 'alert')).toBe(true);
    expect(chips.map((chip) => chip.text)).toEqual([
      labels.kindChipLabel,
      labels.cannotMeetChipLabel,
    ]);
  });

  it('keeps the canonical chip order kind → status → confidence when all are present', async () => {
    const { buildHeroChips } = await import('../src/ui/deadlinePlanHero.ts');
    const chips = buildHeroChips(
      labels,
      { text: labels.cannotMeetChipLabel, tone: 'alert' },
      'Estimating',
    );
    expect(chips.map((chip) => chip.text)).toEqual([
      labels.kindChipLabel,
      labels.cannotMeetChipLabel,
      'Estimating',
    ]);
  });

  it('honours the supplied status chip text and tone', async () => {
    const { buildHeroChips } = await import('../src/ui/deadlinePlanHero.ts');
    const alertChips = buildHeroChips(
      labels,
      { text: labels.cannotMeetChipLabel, tone: 'alert' },
      null,
    );
    expect(alertChips.find((chip) => chip.text === labels.cannotMeetChipLabel)?.tone).toBe('alert');
    const warnChips = buildHeroChips(
      labels,
      { text: labels.atRiskChipLabel, tone: 'warn' },
      null,
    );
    expect(warnChips.find((chip) => chip.text === labels.atRiskChipLabel)?.tone).toBe('warn');
  });
});

describe('resolveHeroStatusChip', () => {
  const labels = deadlineLabels('temperature');

  it('uses Cannot finish for true cannot-meet heroes', async () => {
    const { resolveHeroStatusChip } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveHeroStatusChip({ labels, planStatus: 'cannot_meet' })).toEqual({
      text: labels.cannotMeetChipLabel,
      tone: 'alert',
    });
  });

  it('uses At risk for recoverable at-risk heroes so detail and list agree', async () => {
    const { resolveHeroStatusChip } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveHeroStatusChip({ labels, planStatus: 'at_risk' })).toEqual({
      text: labels.atRiskChipLabel,
      tone: 'warn',
    });
  });

  it('suppresses the status chip for healthy live heroes', async () => {
    const { resolveHeroStatusChip } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveHeroStatusChip({ labels, planStatus: 'on_track' })).toBeNull();
  });
});

describe('resolveConfidenceChipText', () => {
  it('suppresses the chip for high confidence — the common case carries no signal', async () => {
    const { resolveConfidenceChipText } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveConfidenceChipText('high')).toBeNull();
  });

  it('maps low confidence to the action-oriented `Estimating`', async () => {
    const { resolveConfidenceChipText } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveConfidenceChipText('low')).toBe('Estimating');
  });

  it('maps medium confidence to the action-oriented `Refining`', async () => {
    const { resolveConfidenceChipText } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveConfidenceChipText('medium')).toBe('Refining');
  });

  it('returns null when no confidence is available so the chip is suppressed', async () => {
    const { resolveConfidenceChipText } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveConfidenceChipText(null)).toBeNull();
  });
});

describe('energy estimate range (expected…planned, end-to-end through resolveRenderInput)', () => {
  const setup = (options: {
    energyExpectedKWh?: number;
    planStatus?: 'at_risk' | 'cannot_meet' | 'invalid' | 'on_track' | 'satisfied';
    // Drives the cold-start chip via the active-plan provenance snapshot —
    // mirrors how the producer pipeline gates the `Estimating` / `Refining`
    // chip on `resolveSmartTaskLearning(plan.kwhPerUnitProvenance)`.
    coldStartProvenance?: boolean;
  } = {}) => {
    const { energyExpectedKWh, planStatus = 'on_track', coldStartProvenance = false } = options;
    const now = new Date(2026, 0, 1, 12, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2, targets: waterHeaterTargets() });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105, 106, 107, 108, 109]));
    const activePlan = buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0, 1, 2, 3, 4],
      plannedKWhPerHour: 2,
      targetTemperatureC: 65,
      energyNeededKWh: 10,
      ...(energyExpectedKWh !== undefined ? { energyExpectedKWh } : {}),
      planStatus,
      revisionReadingC: 18,
    });
    if (coldStartProvenance) {
      // Bootstrap-sourced provenance with zero accepted samples is the
      // textbook cold-start state — `resolveSmartTaskLearning` returns true
      // and the `Estimating` chip will be emitted for at-risk / queued
      // heroes alongside `low` confidence.
      activePlan.kwhPerUnitProvenance = {
        source: 'bootstrap',
        kWhPerUnit: null,
        acceptedSamples: 0,
        confidence: 'low',
        lastAcceptedAtMs: null,
      };
    }
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 65), activePlan);
    return expectReady(resolveRenderInput({
      bootstrap, deviceId: 'heater', devices, prices, nowMs: now.getTime(),
    }));
  };

  const needsStatValue = (payload: { hero: { stats: Array<{ label: string; value: string }> } }): string | undefined =>
    payload.hero.stats.find((stat) => stat.label === 'Needs')?.value;

  it('renders the expected…planned range when a buffer is booked', () => {
    const payload = setup({ energyExpectedKWh: 8 }); // expected 8, planned (booked) 10
    expect(needsStatValue(payload)).toContain('8.0–10.0 kWh');
  });

  it('collapses to a single figure when expected equals planned (or is absent)', () => {
    const collapsed = setup({ energyExpectedKWh: 10 });
    expect(needsStatValue(collapsed)).toContain('10.0 kWh');
    expect(needsStatValue(collapsed)).not.toContain('–');

    const legacy = setup({}); // pre-buffer plan: no expected figure
    expect(needsStatValue(legacy)).toContain('10.0 kWh');
  });
});

describe('resolveLiveHeroConfidenceChipText', () => {
  it('suppresses low-confidence copy for true cannot-meet heroes', async () => {
    const { resolveLiveHeroConfidenceChipText } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveLiveHeroConfidenceChipText(
      'low',
      'cannot_meet',
      true,
    )).toBeNull();
  });

  it('keeps low-confidence copy for at-risk heroes that are still learning', async () => {
    const { resolveLiveHeroConfidenceChipText } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveLiveHeroConfidenceChipText(
      'low',
      'at_risk',
      true,
    )).toBe('Estimating');
  });

  it('stays silent on on_track even while learning (the steady case carries no signal)', async () => {
    const { resolveLiveHeroConfidenceChipText } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveLiveHeroConfidenceChipText(
      'low',
      'on_track',
      true,
    )).toBeNull();
  });

  it('suppresses the chip for a learned (not cold-start) rate even at low confidence', async () => {
    const { resolveLiveHeroConfidenceChipText } = await import('../src/ui/deadlinePlanHero.ts');
    // A learned thermal rate sits at `low` confidence forever from inherent
    // variance — that is not an "estimating" state and must not nag.
    expect(resolveLiveHeroConfidenceChipText(
      'low',
      'at_risk',
      false,
    )).toBeNull();
  });
});

// `resolveHeroHeadline` gates the live hero headline on rim tone (not on
// the broader cannot-meet flag): at-risk heroes keep their live-state
// headline when a scheduled hour exists, `tone === 'alert'` collapses to
// null, and an at-risk plan with no scheduled hour (`feasible_above_floor`)
// also collapses to null so it can't read "On track" above an amber card.
// See `notes/ui-terminology.md` and the comment above the function in
// `deadlinePlanHero.ts`.
describe('resolveHeroHeadline', () => {
  const labels = deadlineLabels('temperature');
  const HOUR_MS = 60 * 60 * 1000;
  // Use local-time construction so the formatter (which renders local HH:MM)
  // matches a deterministic 16:00 regardless of host timezone.
  const queuedHourStartsAtMs = new Date(2026, 0, 1, 16, 0, 0, 0).getTime();
  const queuedHour = {
    startsAtMs: queuedHourStartsAtMs, endsAtMs: (queuedHourStartsAtMs) + 3_600_000,
    endMs: queuedHourStartsAtMs + HOUR_MS,
    price: 0,
    planningPrice: 0,
  };

  it('suppresses the headline only on alert (cannot-finish) heroes', async () => {
    const { resolveHeroHeadline } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveHeroHeadline(
      labels,
      queuedHour,
      queuedHour.startsAtMs - 60_000,
      'alert',
      null,
      'running',
    )).toBeNull();
  });

  it('preserves the "from HH:MM" live-state headline on at-risk heroes', async () => {
    const { resolveHeroHeadline } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveHeroHeadline(
      labels,
      queuedHour,
      queuedHour.startsAtMs - 60_000,
      'warn',
      null,
      'running',
    )).toBe('Heating from 16:00');
  });

  it('returns "Heating now" when the first scheduled hour has already started', async () => {
    const { resolveHeroHeadline } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveHeroHeadline(
      labels,
      queuedHour,
      queuedHour.startsAtMs + 60_000,
      'good',
      null,
      'running',
    )).toBe('Heating now');
  });

  it('says the booked hour is planned, not running, while the device is not running', async () => {
    // An energy task read "Running now" beside a charger PELS had paused at
    // 0 kW for the hard cap.
    const { resolveHeroHeadline } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveHeroHeadline(
      labels,
      queuedHour,
      queuedHour.startsAtMs + 60_000,
      'good',
      null,
      'planned',
    )).toBe('Planned to run now');
  });

  it('returns the on-track sentinel when no hour is scheduled', async () => {
    const { resolveHeroHeadline } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveHeroHeadline(
      labels,
      undefined,
      queuedHour.startsAtMs,
      'good',
      null,
      'running',
    )).toBe('On track — no action needed yet');
  });

  it('suppresses the headline on an at-risk plan with no scheduled hour (feasible_above_floor)', async () => {
    const { resolveHeroHeadline } = await import('../src/ui/deadlinePlanHero.ts');
    // The `feasible_above_floor` verdict yields an at-risk (warn) plan with an
    // empty floor schedule — there is no live state to announce, so the
    // headline must NOT claim "On track" above the amber At-risk card.
    expect(resolveHeroHeadline(
      labels,
      undefined,
      queuedHour.startsAtMs,
      'warn',
      null,
      'running',
    )).toBeNull();
  });

  // "Heating now" from the booked hour would contradict a reason line saying the
  // device has stopped taking power.
  it('suppresses the live-state headline under a live cause', async () => {
    const { resolveHeroHeadline } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveHeroHeadline(
      labels,
      queuedHour,
      queuedHour.startsAtMs + 60_000,
      'warn',
      resolveSmartTaskLiveCause('objective_not_accepting_energy'),
      'running',
    )).toBeNull();
  });

  it('keeps the live-state headline on a satisfied or healthy hero with a stale cause', async () => {
    const { resolveHeroHeadline } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveHeroHeadline(
      labels,
      queuedHour,
      queuedHour.startsAtMs + 60_000,
      'good',
      resolveSmartTaskLiveCause('objective_not_accepting_energy'),
      'running',
    )).toBe('Heating now');
  });
});

// `resolveQueuedHeadlineReason` answers "why does my smart task start at HH:MM
// instead of now?" — the line below the queued headline. The resolver
// suppresses itself outside the queued state so the on-track / cannot-meet
// heroes don't render an unrelated reason; the queued cases pick from the
// three primary branches (waiting on prices, daily budget used up, cheaper
// window).
describe('resolveQueuedHeadlineReason', () => {
  const labels = deadlineLabels('temperature');
  const HOUR_MS = 60 * 60 * 1000;
  const firstHourStart = Date.UTC(2026, 0, 1, 8, 0);
  const baseHour = {
    startsAtMs: firstHourStart, endsAtMs: (firstHourStart) + 3_600_000,
    endMs: firstHourStart + HOUR_MS,
    price: 0,
    planningPrice: 0,
  };
  const deadlineAtMs = Date.UTC(2026, 0, 1, 16, 0);

  it('returns null when the plan cannot meet (subline is suppressed on cannot-meet heroes)', async () => {
    const { resolveQueuedHeadlineReason } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveQueuedHeadlineReason(
      labels,
      baseHour,
      baseHour.startsAtMs - 60_000,
      true,
      deadlineAtMs,
      deadlineAtMs,
      'cheaper',
    )).toBeNull();
  });

  it('returns null when no charging hour is queued (only "active now" cases reach here)', async () => {
    const { resolveQueuedHeadlineReason } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveQueuedHeadlineReason(
      labels,
      undefined,
      baseHour.startsAtMs - 60_000,
      false,
      deadlineAtMs,
      deadlineAtMs,
      'cheaper',
    )).toBeNull();
  });

  it('surfaces "Waiting for tomorrow\'s prices through HH:MM" when prices don\'t reach the deadline', async () => {
    const { resolveQueuedHeadlineReason } = await import('../src/ui/deadlinePlanHero.ts');
    const out = resolveQueuedHeadlineReason(
      labels,
      baseHour,
      baseHour.startsAtMs - 60_000,
      false,
      deadlineAtMs,
      deadlineAtMs - 60 * 60 * 1000,
      'cheaper',
    );
    expect(out).toMatch(/Waiting for tomorrow.s prices/);
  });

  it('says "Cheaper than now — starts at HH:MM" only when the price comparison verified it', async () => {
    const { resolveQueuedHeadlineReason } = await import('../src/ui/deadlinePlanHero.ts');
    const out = resolveQueuedHeadlineReason(
      labels,
      baseHour,
      baseHour.startsAtMs - 60_000,
      false,
      deadlineAtMs,
      deadlineAtMs,
      'cheaper',
    );
    expect(out).toMatch(/^Cheaper than now — starts at \d{2}:\d{2}\.$/);
  });

  it('falls back to the non-comparative cheapest-hours line when the current hour is the cheapest', async () => {
    // The schedule chart renders the disproof when the current hour is the
    // cheapest bar — the resolver must not claim "Cheaper than now" then.
    // The fallback ("cheapest times it can use") makes no comparison to now,
    // so no bar arrangement can contradict it.
    const { resolveQueuedHeadlineReason } = await import('../src/ui/deadlinePlanHero.ts');
    const out = resolveQueuedHeadlineReason(
      labels,
      baseHour,
      baseHour.startsAtMs - 60_000,
      false,
      deadlineAtMs,
      deadlineAtMs,
      'scheduled',
    );
    expect(out).toMatch(
      /^Scheduled for the cheapest times it can use — starts at \d{2}:\d{2}\.$/,
    );
  });
});

// `resolveCannotMeetRecourse` picks the action button surfaced under the
// cannot-finish hero body. Daily-budget cause → Budget tab; every other
// cannot-meet cause → Overview tab. The producer resolves the slug so the
// view never branches on raw cause codes.
describe('resolveCannotMeetRecourse', () => {
  const labels = deadlineLabels('temperature');
  const stoppedTakingPower = resolveSmartTaskLiveCause('objective_not_accepting_energy');

  it('returns null when the hero is not cannot-meet', async () => {
    const { resolveCannotMeetRecourse } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveCannotMeetRecourse(
      labels,
      'on_track' as const,
      'none' as const,
      null,
      'heater',
    )).toBeNull();
  });

  it('routes daily-budget-exhausted to "Open Budget" without a deviceId (no overlay to open)', async () => {
    const { resolveCannotMeetRecourse } = await import('../src/ui/deadlinePlanHero.ts');
    const out = resolveCannotMeetRecourse(
      labels,
      'cannot_meet' as const,
      'sole' as const,
      null,
      'heater',
    );
    expect(out?.label).toBe('Open Budget');
    expect(out?.targetTab).toBe('budget');
    // Budget branch has no device-settings overlay — `deviceId` stays absent
    // so the click dispatcher's `length > 0` guard keeps the click on Budget.
    expect(out?.deviceId).toBeUndefined();
  });

  it('routes every other cannot-meet cause to "Adjust device" with the active task deviceId', async () => {
    const { resolveCannotMeetRecourse } = await import('../src/ui/deadlinePlanHero.ts');
    const out = resolveCannotMeetRecourse(
      labels,
      'cannot_meet' as const,
      'none' as const,
      null,
      'heater',
    );
    expect(out?.label).toBe('Adjust device');
    expect(out?.targetTab).toBe('overview');
    // Device-side branch carries the deviceId so the click dispatcher can
    // deep-link the device-settings overlay after landing on Overview.
    expect(out?.deviceId).toBe('heater');
  });

  // No recourse for the contributing case: the sentence names a toggle rendered
  // in THIS panel, and the button would close the panel and open the device
  // overlay, whose only budget control is the different standing per-device
  // exemption. Navigating away from the named control is worse than no button.
  it('offers no recourse for a contributing budget cause — the toggle is on this panel', async () => {
    const { resolveCannotMeetRecourse, resolveCannotMeetMeta } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveCannotMeetRecourse(
      labels,
      'cannot_meet' as const,
      'contributing' as const,
      null,
      'heater',
    )).toBeNull();

    const meta = resolveCannotMeetMeta(
      labels,
      'cannot_meet' as const,
      'contributing' as const,
      null,
      'time_capacity',
    );
    expect(meta).toBe(labels.cannotMeetDailyBudgetContributed);
    // Distinct from the sole-cause line, which promises a fix this case lacks.
    expect(meta).not.toBe(labels.cannotMeetDailyBudgetExhausted);
    // Names the real toggle verbatim so the owner can find it on the panel.
    expect(meta).toContain('May go over daily budget');
    // Names the path, because the toggle is behind Edit → Extra permissions and
    // is not visible from the hero.
    expect(meta).toContain('Extra permissions');
  });

  it('offers no recourse for a device that stopped taking power', async () => {
    // The fix is on the device itself; neither the Budget tab nor the device
    // settings hold it, and "Adjust device" would send the user looking for a
    // setting to change.
    const { resolveCannotMeetRecourse } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveCannotMeetRecourse(
      labels,
      'cannot_meet' as const,
      'sole' as const,
      stoppedTakingPower,
      'heater',
    )).toBeNull();
  });

  it('explains a cannot-finish hero without a live cause by the time or the budget', async () => {
    const { resolveCannotMeetMeta } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveCannotMeetMeta(labels, 'cannot_meet' as const, 'none' as const, null, 'time_capacity'))
      .toContain('Not enough time');
    expect(resolveCannotMeetMeta(labels, 'cannot_meet' as const, 'sole' as const, null, 'budget'))
      .toContain('daily budget');
  });

  it.each([
    ['objective_not_accepting_energy', 'The device stopped taking power while PELS allowed it to run.'],
    ['objective_device_limit', 'Your car stopped at its own charge limit'],
    ['objective_device_schedule', 'Your car is delaying charging'],
  ] as const)('explains a confirmed %s with its own reason and no settings button', async (code, reason) => {
    const { resolveCannotMeetRecourse, resolveCannotMeetMeta } = await import('../src/ui/deadlinePlanHero.ts');
    const liveCause = resolveSmartTaskLiveCause(code);
    expect(resolveCannotMeetMeta(labels, 'cannot_meet' as const, 'sole' as const, liveCause, 'budget')).toContain(reason);
    expect(resolveCannotMeetRecourse(
      labels,
      'at_risk' as const,
      'none' as const,
      liveCause,
      'heater',
    )).toBeNull();
  });

  // A time-only at-risk task is hedged and matches the widget row: no "Lower the
  // target" sentence and no device button for a task that can still land. A
  // budget cause keeps its own sentence and the Open Budget button.
  it('explains a time-only at-risk hero with the widget\'s hedged line and no button', async () => {
    const { resolveCannotMeetRecourse, resolveCannotMeetMeta } = await import('../src/ui/deadlinePlanHero.ts');
    expect(resolveCannotMeetMeta(labels, 'at_risk', 'none', null, 'time_capacity'))
      .toBe('Limited time left before the deadline.');
    // Higher-priority load holding a task with time to spare is not a time claim.
    expect(resolveCannotMeetMeta(labels, 'at_risk', 'none', null, 'higher_priority_load'))
      .toBe('Other devices use the power your limit allows before the deadline.');
    expect(resolveCannotMeetRecourse(
      labels,
      'at_risk',
      'none',
      null,
      'heater',
    )).toBeNull();
    expect(resolveCannotMeetRecourse(
      labels,
      'at_risk',
      'sole',
      null,
      'heater',
    )?.label).toBe('Open Budget');
  });

  it('emits an empty deviceId when none is available (cold-start / history-detail-only state)', async () => {
    // Defensive: the dispatcher's `length > 0` guard already degrades to a
    // tab-only landing in this case, but the producer must not synthesise a
    // bogus id either. Empty string is the agreed degraded value, mirroring
    // the history-detail `recourse.deviceId ?? ''` JSX expression.
    const { resolveCannotMeetRecourse } = await import('../src/ui/deadlinePlanHero.ts');
    const out = resolveCannotMeetRecourse(
      labels,
      'cannot_meet' as const,
      'none' as const,
      null,
      '',
    );
    expect(out?.label).toBe('Adjust device');
    expect(out?.targetTab).toBe('overview');
    expect(out?.deviceId).toBe('');
  });
});

describe('schedule + trajectory chart option builders', () => {
  const stubPalette = {
    picked: '#0f0', forecast: '#0af',
    accent: '#0ff', muted: '#aaa', grid: '#444', text: '#fff', danger: '#f33',
  };
  const stubTypography = { labelFontSize: 11 };

  const buildMinimalTrajectory = (
    overrides: Partial<import('../src/ui/views/DeadlinePlan.tsx').DeadlineTrajectoryPayload> = {},
  ): import('../src/ui/views/DeadlinePlan.tsx').DeadlineTrajectoryPayload => ({
    cardTitle: 'Will it reach 80% in time?',
    ariaLabel: 'Smart task progress trajectory for Garage EV',
    measuredPoints: [[0, 40], [3_600_000, 45]],
    nowPoint: [3_600_000, 45],
    plannedPoints: [[3_600_000, 45], [7_200_000, 45], [7_200_000, 80], [10_800_000, 80]],
    runBands: [{ fromMs: 7_200_000, toMs: 10_800_000, label: 'Charging' }],
    targetValue: 80,
    targetLabel: 'Target 80%',
    deadlineAtMs: 10_800_000,
    deadlineMarkLabel: 'deadline',
    deadlineDanger: false,
    xMinMs: 0,
    xMaxMs: 12_600_000,
    yMin: 35,
    yMax: 85,
    yFloorLabel: '35%',
    stateline: {
      emphasis: '45% now',
      rest: 'on track — projected ready ≈ Mon 03:00, 1 hour before the deadline',
      tone: 'ok',
      verdict: { label: 'On track', supporting: 'projected ready ≈ Mon 03:00, 1 hour before the deadline' },
    },
    shortfall: null,
    ...overrides,
  });

  const buildMinimalPayload = (
    hours: Array<{ planned: boolean; changed?: boolean }>,
    priceValues: number[] = [],
  ): import('../src/ui/views/DeadlinePlan.tsx').DeadlinePlanPayload => {
    const labels = deadlineLabels('ev_soc');
    return {
      kind: 'ev_soc',
      labels,
      priceUnitLabel: 'øre/kWh',
      hero: {
        chips: [],
        tone: 'good',
        headline: 'On track',
        headlineReason: null,
        subline: '',
        stats: [],
        metaLine: null,
        deliveredSoFarLine: null,
        recourse: null,
      },
      timeline: {
        ariaLabel: 'EV smart task',
        hours: hours.map((h, i) => ({
          startsAtMs: i * 3_600_000, endsAtMs: (i * 3_600_000) + 3_600_000,
          time: `${13 + i}:00`,
          price: (priceValues[i] ?? 100).toFixed(2),
          priceValue: priceValues[i] ?? 100,
          planned: h.planned,
          changed: h.changed ?? false,
          readout: { primary: `${13 + i}:00 · 1.00 øre/kWh · Not scheduled`, secondary: null },
        })),
        nowIndex: 0,
        nowAxisX: 0,
        deadlineAxisX: hours.length * 3_600_000,
        deadlineMarkLabel: 'deadline Mon 06:00',
        cheapestHoursCaption: null,
        planningPriceNote: null,
      },
      trajectory: buildMinimalTrajectory(),
      planInputs: {
        perUnitRateLabel: null,
        perUnitRateNote: null,
        maxPowerLabel: null,
        maxPowerNote: null,
        measuredPowerLabel: null,
        priorityLabel: null,
        priorityNote: null,
        extraPermissionsValue: null,
        provenanceRows: [],
      },
      revisionLog: [], revisionSummary: { text: null, count: 0, shouldShowPanel: false },
    };
  };

  type ScheduleOptionShape = {
    legend?: unknown;
    tooltip?: unknown;
    xAxis: { type: string; min: number; max: number; splitNumber: number; axisLabel?: { hideOverlap?: boolean } };
    yAxis: {
      min?: number;
      max?: number;
      interval?: number;
      name?: string;
      axisLabel?: { formatter?: (value: number) => string };
    };
    series: Array<{
      type: string;
      data: Array<{ value: [number, number, number]; itemStyle: { color?: string; opacity?: number; borderWidth?: number } }>;
      markArea?: { data: Array<Array<{ name?: string; xAxis: number }>> };
      markPoint: { data: Array<{ coord: [number, number] }> };
      markLine: { data: Array<{ xAxis: number; label?: { formatter?: string } }> };
    }>;
  };

  it('renders one single-question bar series with no legend and no tooltip', async () => {
    const { buildScheduleChartOption } = await import('../src/ui/views/DeadlinePlan.tsx');
    const payload = buildMinimalPayload([{ planned: true }, { planned: false }]);
    const option = buildScheduleChartOption(payload, stubPalette, stubTypography) as ScheduleOptionShape;
    expect(option.legend).toBeUndefined();
    expect(option.tooltip).toBeUndefined();
    expect(option.series).toHaveLength(1);
    expect(option.series[0]?.type).toBe('custom');
    expect(option.series[0]?.data[0]?.value).toEqual([payload.timeline.hours[0]!.startsAtMs, payload.timeline.hours[0]!.endsAtMs, 100]);
  });

  it('encodes picked hours as filled mint and other hours as the same hue dimmed/outlined', async () => {
    const { buildScheduleChartOption } = await import('../src/ui/views/DeadlinePlan.tsx');
    const payload = buildMinimalPayload([{ planned: true }, { planned: false }]);
    const option = buildScheduleChartOption(payload, stubPalette, stubTypography) as ScheduleOptionShape;
    const bars = option.series[0]?.data ?? [];
    // One hue, two states: both bars bind the picked token; only the state
    // channel (fill vs dimmed outline) differs.
    expect(bars[0]?.itemStyle.color).toBe(stubPalette.picked);
    expect(bars[0]?.itemStyle.opacity).toBe(1);
    expect(bars[1]?.itemStyle.color).toBe(stubPalette.picked);
    expect(bars[1]?.itemStyle.opacity).toBeLessThan(1);
    expect(bars[1]?.itemStyle.borderWidth).toBe(1);
    // The ambiguous background band is gone — the bars carry chosen-ness.
    expect(option.series[0]?.markArea).toBeUndefined();
  });

  it('anchors the axis unit to the top tick and spaces hour ticks evenly from Now', async () => {
    const { buildScheduleChartOption } = await import('../src/ui/views/DeadlinePlan.tsx');
    const payload = buildMinimalPayload(
      Array.from({ length: 12 }, () => ({ planned: false })),
      Array.from({ length: 12 }, (_unused, i) => (i === 3 ? 1.31 : 0.5)),
    );
    const option = buildScheduleChartOption(payload, stubPalette, stubTypography) as ScheduleOptionShape;
    // `1.3 øre/kWh` is ONE label — no floating axis-name unit.
    expect(option.yAxis.name).toBeUndefined();
    expect(option.yAxis.axisLabel?.formatter?.(1.31)).toBe('1.3 øre/kWh');
    // Halved interval ⇒ a mid gridline between the zero baseline and the max.
    expect(option.yAxis.interval).toBeCloseTo(0.655, 5);
    // Actual timestamps preserve the width of quarters and hours on one axis.
    expect(option.xAxis.type).toBe('time');
    expect(option.xAxis.min).toBe(payload.timeline.hours[0]!.startsAtMs);
    expect(option.xAxis.max).toBe(payload.timeline.hours[11]!.endsAtMs);
    expect(option.xAxis.splitNumber).toBe(4);
    expect(option.xAxis.axisLabel?.hideOverlap).toBe(true);
  });

  it('marks changed hours with a dot markPoint instead of a border', async () => {
    const { buildScheduleChartOption } = await import('../src/ui/views/DeadlinePlan.tsx');
    const payload = buildMinimalPayload(
      [{ planned: true }, { planned: false, changed: true }],
      [0.5, 0.8],
    );
    const option = buildScheduleChartOption(payload, stubPalette, stubTypography) as ScheduleOptionShape;
    const dots = option.series[0]?.markPoint.data ?? [];
    expect(dots).toHaveLength(1);
    expect(dots[0]?.coord[0]).toBe((payload.timeline.hours[1]!.startsAtMs + payload.timeline.hours[1]!.endsAtMs) / 2);
    expect(dots[0]?.coord[1]).toBeGreaterThan(0.8);
  });

  it('draws the deadline markLine at the producer-resolved fractional x with its label', async () => {
    const { buildScheduleChartOption } = await import('../src/ui/views/DeadlinePlan.tsx');
    const payload = buildMinimalPayload([{ planned: true }, { planned: false }]);
    const option = buildScheduleChartOption(payload, stubPalette, stubTypography) as ScheduleOptionShape;
    const lines = option.series[0]?.markLine.data ?? [];
    expect(lines.map((line) => line.xAxis)).toEqual([0, 2 * 3_600_000]);
    expect(lines[1]?.label?.formatter).toBe('deadline Mon 06:00');
  });

  it('zero-anchors the price axis even when all prices are above zero', async () => {
    const { buildScheduleChartOption } = await import('../src/ui/views/DeadlinePlan.tsx');
    const payload = buildMinimalPayload([{ planned: true }, { planned: true }], [0.72, 1.31]);
    const option = buildScheduleChartOption(payload, stubPalette, stubTypography) as ScheduleOptionShape;
    expect(option.yAxis.min).toBe(0);
    expect(option.yAxis.max).toBe(1.31);
    expect(option.yAxis.axisLabel?.formatter?.(0.72)).toBe('');
  });

  it('keeps negative price hours visible below zero', async () => {
    const { buildScheduleChartOption } = await import('../src/ui/views/DeadlinePlan.tsx');
    const payload = buildMinimalPayload([{ planned: true }, { planned: true }], [-0.23, 0.41]);
    const option = buildScheduleChartOption(payload, stubPalette, stubTypography) as ScheduleOptionShape;
    expect(option.yAxis.min).toBe(-0.23);
    expect(option.yAxis.max).toBe(0.41);
    expect(option.yAxis.axisLabel?.formatter?.(-0.23)).toBe('-0.2');
  });

  type TrajectoryOptionShape = {
    tooltip?: unknown;
    series: Array<{
      id?: string;
      data?: unknown[];
      lineStyle?: { color?: string; type?: string };
      markLine?: { lineStyle?: { color?: string }; label?: { formatter?: string } };
      markPoint?: { label?: { formatter?: string; position?: string } };
      markArea?: { data: Array<Array<{ name?: string }>> };
    }>;
  };

  // The trajectory scrub maps a time-axis ms position onto the REAL hour
  // list — never a synthetic contiguous grid from the first hour's start —
  // because the producer tolerates gapped price buckets. A gap must not
  // desynchronise readout + hairline.
  it('resolveScrubHourIndex resolves against the actual hour list, including gaps', async () => {
    const { resolveScrubHourIndex } = await import('../src/ui/deadlineChartScrub.ts');
    const HOUR = 3_600_000;
    // Gapped grid: 00:00, 01:00, then 03:00 (the 02:00 bucket is missing).
    const hours = [{ startsAtMs: 0, endsAtMs: (0) + 3_600_000 }, { startsAtMs: HOUR, endsAtMs: (HOUR) + 3_600_000 }, { startsAtMs: 3 * HOUR, endsAtMs: (3 * HOUR) + 3_600_000 }];
    // Containing bucket wins — with the old contiguous arithmetic a position
    // inside the 03:00 bucket would have resolved to index 3 (out of range).
    expect(resolveScrubHourIndex(hours, 30 * 60 * 1000)).toBe(0);
    expect(resolveScrubHourIndex(hours, HOUR + 1)).toBe(1);
    expect(resolveScrubHourIndex(hours, 3 * HOUR + 30 * 60 * 1000)).toBe(2);
    // Inside the gap: snaps to the nearest bucket on either side.
    expect(resolveScrubHourIndex(hours, 2 * HOUR + 10)).toBe(1);
    expect(resolveScrubHourIndex(hours, 3 * HOUR - 10)).toBe(2);
    // Outside the listed hours: clamps to the ends.
    expect(resolveScrubHourIndex(hours, -HOUR)).toBe(0);
    expect(resolveScrubHourIndex(hours, 10 * HOUR)).toBe(2);
    // Empty hour list (defensive): nothing to select.
    expect(resolveScrubHourIndex([], 0)).toBeNull();
  });

  it('trajectory: target label anchors at the line start and the run band carries the kind verb', async () => {
    const { buildTrajectoryChartOption } = await import('../src/ui/views/DeadlinePlan.tsx');
    const option = buildTrajectoryChartOption(
      buildMinimalTrajectory(), stubPalette, stubTypography, '#111', 480,
    ) as TrajectoryOptionShape;
    expect(option.tooltip).toBeUndefined();
    const target = option.series.find((entry) => entry.id === 'target-line');
    expect(target?.markPoint?.label?.formatter).toBe('Target 80%');
    // Anchored top-LEFT near the line start — never an end label (end labels
    // collide when the staircase converges on the target at the deadline).
    expect(target?.markPoint?.label?.position).toBe('top');
    const bands = option.series.find((entry) => entry.id === 'run-bands');
    // The kind verb lives on this chart's labelled run band (the schedule
    // chart's band was retired — its filled bars carry chosen-ness).
    expect(bands?.markArea?.data?.[0]?.[0]?.name).toBe('Charging');
    expect(option.series.find((entry) => entry.id === 'shortfall')).toBeUndefined();
    // Stroke semantics: measured = mint accent, projected staircase = the
    // ice forecast ink (never the muted reference grey the target/deadline
    // lines own).
    expect(option.series.find((entry) => entry.id === 'measured')?.lineStyle?.color).toBe(stubPalette.accent);
    expect(option.series.find((entry) => entry.id === 'planned-staircase')?.lineStyle?.color)
      .toBe(stubPalette.forecast);
    expect(target?.lineStyle?.color).toBe(stubPalette.muted);
  });

  it('trajectory: danger variant adds the shortfall segment and tones the deadline line', async () => {
    const { buildTrajectoryChartOption } = await import('../src/ui/views/DeadlinePlan.tsx');
    const option = buildTrajectoryChartOption(
      buildMinimalTrajectory({
        deadlineDanger: true,
        deadlineMarkLabel: 'deadline 16:00',
        shortfall: { fromValue: 58, toValue: 65, label: '7 °C short' },
      }),
      stubPalette,
      stubTypography,
      '#111',
      480,
    ) as TrajectoryOptionShape;
    const target = option.series.find((entry) => entry.id === 'target-line');
    expect(target?.markLine?.lineStyle?.color).toBe('#f33');
    expect(target?.markLine?.label?.formatter).toBe('deadline 16:00');
    const shortfall = option.series.find((entry) => entry.id === 'shortfall');
    expect(shortfall?.data).toEqual([[10_800_000, 58], [10_800_000, 65]]);
    expect(shortfall?.markPoint?.label?.formatter).toBe('7 °C short');
  });
});

// Cost + delivered-so-far hero lines (v2.7.2 PR 2). Four branches cover the
// chip-row state surface — queued (firstHour in future), on-track (no
// delivery yet), at-risk (`tone === 'warn'`), cannot-meet (`tone === 'alert'`).
// Each branch asserts the planned cost meta line shape and the delivered-so-
// far line shape, plus the `≈` glyph convention.
describe('cost + delivered-so-far hero lines', () => {
  // Stub combined prices keep the cost-display divisor at 100 (`kr` scheme),
  // so raw `total` values in øre/kWh divide to kr/kWh for the cost sums.
  const buildStubPrices = (now: Date, hourCount: number, totalOre: number): SettingsUiPricesPayload => pricesPayload({
    priceScheme: 'norway',
    priceUnit: 'kr',
    prices: Array.from({ length: hourCount }, (_, offset) => ({
      startsAt: atLocalHour(now, offset).toISOString(),
      total: totalOre,
    })),
  });

  const buildStubBootstrap = (
    now: Date,
    deadline: Date,
    plan: DeferredObjectiveActivePlanV1,
    targetTemperatureC: number,
    deviceBuckets?: Record<string, number>,
  ): SettingsUiBootstrap => {
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, targetTemperatureC), plan);
    if (deviceBuckets) {
      bootstrap.power.tracker = { ...bootstrap.power.tracker, deviceBuckets: { heater: deviceBuckets } };
    }
    return bootstrap;
  };

  const buildHeaterDevice = (currentTemperature: number): PlanPageDevice[] => heaterDevices({
    temperature: heaterTemperature(currentTemperature, 20), planningPowerKw: 2, targets: waterHeaterTargets(),
  });

  it('queued: no delivery yet — cost line shows planned-only, delivered-so-far shows now/target', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const prices = buildStubPrices(now, 6, 150); // 150 øre/kWh → 1.50 kr/kWh
    const plan = buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [3, 4], // future hours — queued
      plannedKWhPerHour: 2,
      targetTemperatureC: 22,
      planStatus: 'on_track',
    });
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildStubBootstrap(now, deadline, plan, 22),
      deviceId: 'heater',
      devices: buildHeaterDevice(18),
      prices,
      nowMs: now.getTime(),
    }));
    // 2 hours × 2 kWh × 1.50 kr/kWh = 6.00 kr planned, no delivery.
    expect(payload.hero.stats.find((stat) => stat.label === 'Estimated cost')?.value).toBe('≈ 6.00 kr');
    expect(payload.hero.deliveredSoFarLine).toBe('Delivered 0.0 kWh · now 18.0 °C of 22.0 °C target');
  });

  it('on-track: partial delivery — cost line shows so-far + planned, delivered shows start → current', () => {
    // Plan revised an hour ago so the horizon window starts before `now` and
    // includes the past hour where delivery already happened. Mirrors the
    // real-world lifecycle: a smart task placed earlier, "now" mid-run.
    const planAnchor = new Date(2026, 0, 1, 12, 0, 0, 0);
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(planAnchor, 6); // 18:00 local
    // 6 hours of prices anchored at planAnchor (12:00, 13:00, …, 17:00) so
    // both past (12:00) and future (13:00+) hours land in the horizon.
    const prices = buildStubPrices(planAnchor, 6, 200);
    const plan = buildHeaterActivePlan({
      now: planAnchor,
      deadline,
      plannedHourOffsets: [0, 1, 2, 3], // 12:00, 13:00, 14:00, 15:00 from planAnchor
      plannedKWhPerHour: 1,
      targetTemperatureC: 22,
      energyNeededKWh: 4,
      planStatus: 'on_track',
    });
    // 1 kWh delivered an hour ago (the 12:00 bucket).
    const pastBucketKey = planAnchor.toISOString();
    const bootstrap = buildStubBootstrap(planAnchor, deadline, plan, 22, { [pastBucketKey]: 1 });
    const activePlan = bootstrap.deferredObjectiveActivePlans!.plansByDeviceId.heater;
    activePlan.startProgressValue = 17;
    const payload = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices: buildHeaterDevice(19),
      prices,
      nowMs: now.getTime(),
    }));
    // Est. cost stat carries the planned total only: 4 kWh × 2.00 = 8.00 kr.
    // (The delivered-so-far cost split moved off the hero with the metadata
    // wall; the delivered-kWh line below still shows delivery progress.)
    expect(payload.hero.stats.find((stat) => stat.label === 'Estimated cost')?.value).toBe('≈ 8.00 kr');
    // The observed run start wins over a learned-rate reconstruction (18.25 °C).
    expect(payload.hero.deliveredSoFarLine).toBe('Delivered 1.0 kWh · 17.0 °C → 19.0 °C of 22.0 °C target');
    // Zero is also a real observed start, and must not be mistaken for absence.
    activePlan.startProgressValue = 0;
    const zeroStart = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices: buildHeaterDevice(19),
      prices,
      nowMs: now.getTime(),
    }));
    expect(zeroStart.hero.deliveredSoFarLine).toBe('Delivered 1.0 kWh · 0.0 °C → 19.0 °C of 22.0 °C target');
    // No trajectory is a real degraded-boot state, not an invitation to estimate.
    delete activePlan.startProgressValue;
    const withoutTrajectory = expectReady(resolveRenderInput({
      bootstrap,
      deviceId: 'heater',
      devices: buildHeaterDevice(19),
      prices,
      nowMs: now.getTime(),
    }));
    expect(withoutTrajectory.hero.deliveredSoFarLine).toBe('Delivered 1.0 kWh · now 19.0 °C of 22.0 °C target');
  });

  it('brings the revision\'s energy forward to the live reading between revisions', () => {
    // The revision was recorded at 18 °C: 4 °C to go at 1 kWh/°C. An hour on,
    // 2 kWh went in and the tank reads 20 °C, with no revision since. The page
    // must read what is still needed now, not the revision's 4 kWh.
    const planAnchor = new Date(2026, 0, 1, 12, 0, 0, 0);
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(planAnchor, 6);
    const prices = buildStubPrices(planAnchor, 6, 200);
    const plan = buildHeaterActivePlan({
      now: planAnchor,
      deadline,
      plannedHourOffsets: [0, 1, 2],
      plannedKWhPerHour: 2,
      targetTemperatureC: 22,
      energyNeededKWh: 4,
      planStatus: 'on_track',
      revisionReadingC: 18,
    });
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildStubBootstrap(planAnchor, deadline, plan, 22, { [planAnchor.toISOString()]: 2 }),
      deviceId: 'heater',
      devices: buildHeaterDevice(20),
      prices,
      nowMs: now.getTime(),
    }));
    expect(payload.hero.stats.find((stat) => stat.label === 'Needs')?.value).toBe('2.0 kWh');
    expect(payload.hero.deliveredSoFarLine).toBe('Delivered 2.0 kWh · now 20.0 °C of 22.0 °C target');
    // The staircase converts planned kWh at the live rate: the two booked hours
    // still ahead reach the target. At the revision's 4 kWh it read 0.5 °C per
    // kWh and drew a shortfall.
    expect(payload.trajectory.shortfall).toBeNull();
  });

  it('states delivered energy with no total beside the live Needs while the reading steps', () => {
    // The revision was recorded at 18 °C: 4 °C to go at 1 kWh/°C. The reading
    // moves in 0.5 °C steps while the meter counts every Wh, so a total of
    // delivered plus needed climbed with delivery and fell back at each step
    // (4.4, then 4.1 kWh). What is still needed is the Needs stat alone.
    const planAnchor = new Date(2026, 0, 1, 12, 0, 0, 0);
    const deadline = atLocalHour(planAnchor, 6);
    const prices = buildStubPrices(planAnchor, 6, 200);
    const plan = buildHeaterActivePlan({
      now: planAnchor,
      deadline,
      plannedHourOffsets: [0, 1, 2],
      plannedKWhPerHour: 2,
      targetTemperatureC: 22,
      energyNeededKWh: 4,
      planStatus: 'on_track',
      revisionReadingC: 18,
    });
    const heroAt = (minutes: number, deliveredKWh: number, readingC: number) => expectReady(resolveRenderInput({
      bootstrap: buildStubBootstrap(planAnchor, deadline, plan, 22, { [planAnchor.toISOString()]: deliveredKWh }),
      deviceId: 'heater',
      devices: buildHeaterDevice(readingC),
      prices,
      nowMs: planAnchor.getTime() + minutes * 60_000,
    })).hero;
    // Just before the reading steps to 18.5 °C, and just after.
    const before = heroAt(14, 0.4, 18);
    const after = heroAt(16, 0.6, 18.5);
    expect(before.deliveredSoFarLine).toBe('Delivered 0.4 kWh · now 18.0 °C of 22.0 °C target');
    expect(after.deliveredSoFarLine).toBe('Delivered 0.6 kWh · now 18.5 °C of 22.0 °C target');
    expect(before.stats.find((stat) => stat.label === 'Needs')?.value).toBe('4.0 kWh');
    expect(after.stats.find((stat) => stat.label === 'Needs')?.value).toBe('3.5 kWh');
  });

  it('prorates the plan-start hour bucket so pre-plan usage does not inflate delivered totals', () => {
    // Regression: device buckets are full-hour aggregates. If a plan starts
    // mid-hour (e.g. 12:30) and the 12:00 bucket has 1.0 kWh, all of that
    // kWh would otherwise count as "delivered so far" — but half of it
    // happened before the plan existed. The resolver now prorates the
    // bucket that contains `startedAtMs` by the post-start fraction, and
    // skips buckets fully before the plan start.
    const planAnchor = new Date(2026, 0, 1, 12, 30, 0, 0); // plan starts 12:30
    const hourBucket = new Date(2026, 0, 1, 12, 0, 0, 0); // bucket key is hour-start
    const now = new Date(2026, 0, 1, 13, 30, 0, 0);
    const deadline = atLocalHour(planAnchor, 6);
    const prices = buildStubPrices(hourBucket, 7, 200); // 2.00 kr/kWh, anchored at 12:00
    const plan = buildHeaterActivePlan({
      now: planAnchor,
      deadline,
      plannedHourOffsets: [0, 1, 2, 3], // 12:30 → 16:30, but planned hours align to top-of-hour
      plannedKWhPerHour: 1,
      targetTemperatureC: 22,
      energyNeededKWh: 4,
      planStatus: 'on_track',
      revisionReadingC: 19,
    });
    // 1.0 kWh recorded in the 12:00 bucket. Half occurred before plan start
    // at 12:30, so only 0.5 kWh should count as delivered.
    const bucketKey = hourBucket.toISOString();
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildStubBootstrap(planAnchor, deadline, plan, 22, { [bucketKey]: 1 }),
      deviceId: 'heater',
      devices: buildHeaterDevice(19),
      prices,
      nowMs: now.getTime(),
    }));
    // Est. cost stat carries the planned total only (8.00 kr); the prorated
    // delivered figure is still verified via the delivered-kWh line below.
    expect(payload.hero.stats.find((stat) => stat.label === 'Estimated cost')?.value).toBe('≈ 8.00 kr');
    expect(payload.hero.deliveredSoFarLine).toMatch(/Delivered 0\.5 kWh/);
  });

  it('at-risk: keeps on-track-shape delivered line — the chip warns, the line stays hopeful', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 4);
    const prices = buildStubPrices(now, 4, 100);
    const plan = buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0, 1, 2, 3],
      plannedKWhPerHour: 2,
      targetTemperatureC: 30,
      energyNeededKWh: 8,
      planStatus: 'at_risk',
    });
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildStubBootstrap(now, deadline, plan, 30),
      deviceId: 'heater',
      devices: buildHeaterDevice(18),
      prices,
      nowMs: now.getTime(),
    }));
    expect(payload.hero.tone).toBe('warn');
    expect(payload.hero.chips.some((chip) => chip.text === 'At risk' && chip.tone === 'warn')).toBe(true);
    expect(payload.hero.chips.some((chip) => chip.text === 'Cannot finish')).toBe(false);
    expect(payload.hero.stats.find((stat) => stat.label === 'Estimated cost')?.value).toBe('≈ 8.00 kr');
    // No "won't reach by" copy — at-risk still uses the hopeful shape.
    expect(payload.hero.deliveredSoFarLine).not.toMatch(/won.t reach/i);
    expect(payload.hero.deliveredSoFarLine).toMatch(/now 18.0 °C of 30.0 °C target/);
    // No observed device status accompanies this booking.
    expect(payload.hero.headline).toBe('Planned to run now');
  });

  it('at-risk: queued first hour preserves the "Heating from HH:MM" live-state headline', () => {
    // Regression for at-risk smart-task heroes losing their live-state
    // headline. Producer must split the cannot-meet gate from the at-risk
    // status so the headline collapses only on `tone === 'alert'`.
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const prices = buildStubPrices(now, 6, 100);
    const plan = buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [3, 4], // queued — first hour starts at 16:00 local
      plannedKWhPerHour: 2,
      targetTemperatureC: 30,
      energyNeededKWh: 4,
      planStatus: 'at_risk',
    });
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildStubBootstrap(now, deadline, plan, 30),
      deviceId: 'heater',
      devices: buildHeaterDevice(18),
      prices,
      nowMs: now.getTime(),
    }));
    expect(payload.hero.tone).toBe('warn');
    // Queued at-risk hero keeps the kind-shaped "from HH:MM" live state.
    expect(payload.hero.headline).toBe('Heating from 16:00');
  });

  it('at-risk: a time-only at-risk hero hedges like the widget and offers no device button', () => {
    // An at-risk task can still land: "Not enough time … Lower the target" and
    // "Adjust device" belong to Cannot finish. The hero says what the widget
    // row says for the same task.
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 4);
    const prices = buildStubPrices(now, 4, 100);
    const plan = buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0, 1, 2, 3],
      plannedKWhPerHour: 2,
      targetTemperatureC: 30,
      energyNeededKWh: 8,
      planStatus: 'at_risk',
    });
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildStubBootstrap(now, deadline, plan, 30),
      deviceId: 'heater',
      devices: buildHeaterDevice(18),
      prices,
      nowMs: now.getTime(),
    }));
    expect(payload.hero.recourse).toBeNull();
    expect(payload.hero.metaLine).toBe('Limited time left before the deadline.');
  });

  it('cannot-meet: delivered line uses the magnitude-only `still …` stem (no verdict restatement)', () => {
    // Per the 2026-05-16 live walk: the alarm verdict is already
    // announced by the alert chip ("Cannot finish") and the meta line ("Not
    // enough time for this target. …"), so the magnitude line drops the
    // `· won't reach by HH:MM` tail it previously carried. The `still` stem
    // (vs the on-track `now`) keeps the tonal pairing with the alert chip
    // without re-asserting the failure a third time. Pairs with the at-risk
    // regression above (which still uses `now …`) to lock the two branches.
    const now = new Date(2026, 0, 1, 14, 0, 0, 0);
    const deadline = atLocalHour(now, 2);
    const prices = buildStubPrices(now, 2, 100);
    const plan = buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0, 1],
      plannedKWhPerHour: 2,
      targetTemperatureC: 65,
      energyNeededKWh: 16, // far more than 4 kWh allocated → won't reach
      planStatus: 'cannot_meet',
      revisionReadingC: 40,
    });
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildStubBootstrap(now, deadline, plan, 65),
      deviceId: 'heater',
      devices: buildHeaterDevice(40),
      prices,
      nowMs: now.getTime(),
    }));
    expect(payload.hero.tone).toBe('alert');
    expect(payload.hero.stats.find((stat) => stat.label === 'Estimated cost')?.value).toBe('≈ 4.00 kr'); // 2 hours × 2 kWh × 1.00 kr
    expect(payload.hero.deliveredSoFarLine).toMatch(/Delivered 0\.0 kWh/);
    expect(payload.hero.deliveredSoFarLine).toMatch(/still 40\.0 °C of 65\.0 °C target/);
    // No "won't reach by" tail — the chip + meta line already say the verdict;
    // repeating it on a third line read as alarm spam in the live walk.
    expect(payload.hero.deliveredSoFarLine).not.toMatch(/won.t reach/i);
    // Cannot-meet keeps the headline suppressed — the Cannot-finish chip and
    // body postmortem already carry the signal; the headline must not duplicate
    // it. Pairs with the at-risk regression above to prove the split gate
    // didn't regress cannot-meet behaviour.
    expect(payload.hero.headline).toBeNull();
  });

  it('suppresses the cost line when the cost unit is empty (Flow / Homey scheme without priceUnit)', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 4);
    const prices = pricesPayload({
      priceScheme: 'flow',
      priceUnit: 'price units',
      prices: Array.from({ length: 4 }, (_, offset) => ({
        startsAt: atLocalHour(now, offset).toISOString(),
        total: 1,
      })),
    });
    const plan = buildHeaterActivePlan({
      now,
      deadline,
      plannedHourOffsets: [0, 1],
      plannedKWhPerHour: 2,
      targetTemperatureC: 22,
      planStatus: 'on_track',
    });
    const payload = expectReady(resolveRenderInput({
      bootstrap: buildStubBootstrap(now, deadline, plan, 22),
      deviceId: 'heater',
      devices: buildHeaterDevice(18),
      prices,
      nowMs: now.getTime(),
    }));
    expect(payload.hero.stats.find((stat) => stat.label === 'Estimated cost')).toBeUndefined();
    // Delivered-so-far is independent of cost unit and still surfaces.
    expect(payload.hero.deliveredSoFarLine).toMatch(/Delivered 0\.0 kWh/);
  });
});

// Pure-resolver tests for `formatEstimatedCostStatValue` /
// `formatDeadlineDeliveredSoFarLine` in shared-domain. The integration tests
// above cover the full producer-to-payload wiring; these guard the resolver
// edges in isolation (empty unit, non-finite planned, negative Nordpool cost).
describe('shared-domain hero-line formatters', () => {
  it('formatEstimatedCostStatValue uses ≈ (U+2248), never ~ or "approx"', async () => {
    const { formatEstimatedCostStatValue } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    const out = formatEstimatedCostStatValue({ plannedTotalCost: 6.5, costUnit: 'kr' });
    expect(out).toBe('≈ 6.50 kr');
    expect(out).toContain('≈');
    expect(out).not.toContain('~');
    expect(out).not.toMatch(/approx/i);
  });

  it('formatEstimatedCostStatValue returns null when the unit is empty', async () => {
    const { formatEstimatedCostStatValue } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    expect(formatEstimatedCostStatValue({ plannedTotalCost: 6.5, costUnit: '' })).toBeNull();
    expect(formatEstimatedCostStatValue({ plannedTotalCost: 6.5, costUnit: '   ' })).toBeNull();
  });

  it('formatEstimatedCostStatValue returns null when planned cost is non-finite', async () => {
    const { formatEstimatedCostStatValue } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    expect(formatEstimatedCostStatValue({ plannedTotalCost: Number.NaN, costUnit: 'kr' })).toBeNull();
    expect(formatEstimatedCostStatValue({ plannedTotalCost: Number.POSITIVE_INFINITY, costUnit: 'kr' })).toBeNull();
  });

  it('formatEstimatedCostStatValue renders zero and negative planned cost (Nordpool can be negative)', async () => {
    // A zero/negative total is a real outcome the owner should see during
    // negative-price oversupply windows — the guard rejects only non-finite
    // values, never a genuine "you got paid to charge" figure.
    const { formatEstimatedCostStatValue } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    expect(formatEstimatedCostStatValue({ plannedTotalCost: 0, costUnit: 'kr' })).toBe('≈ 0.00 kr');
    expect(formatEstimatedCostStatValue({ plannedTotalCost: -0.30, costUnit: 'kr' })).toBe('≈ -0.30 kr');
  });

  // `formatDeadlineCostMetaLine` is the full-sentence cost line still consumed
  // by the create_smart_task / starvation_rescue widgets, so it keeps its own
  // coverage alongside the hero's value-only stat helper above.
  it('formatDeadlineCostMetaLine renders the planned-only and composite forms', async () => {
    const { formatDeadlineCostMetaLine } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    expect(formatDeadlineCostMetaLine(6.5, null, 'kr'))
      .toBe('Cost ≈ 6.50 kr');
    expect(formatDeadlineCostMetaLine(6.5, 0.3, 'kr'))
      .toBe('Cost ≈ 0.30 kr so far · 6.50 kr planned');
  });

  it('formatDeadlineCostMetaLine suppresses on missing unit / non-finite total, renders negative cost', async () => {
    const { formatDeadlineCostMetaLine } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    expect(formatDeadlineCostMetaLine(6.5, null, '  ')).toBeNull();
    expect(formatDeadlineCostMetaLine(Number.NaN, null, 'kr')).toBeNull();
    expect(formatDeadlineCostMetaLine(-0.30, null, 'kr'))
      .toBe('Cost ≈ -0.30 kr');
  });

  it('formatDeadlineDeliveredSoFarLine surfaces the start → current arrow when start is known', async () => {
    const { formatDeadlineDeliveredSoFarLine } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    const out = formatDeadlineDeliveredSoFarLine(
      'on_track_or_queued',
      1.8,
      42,
      35,
      65,
      '°C',
      null,
    );
    expect(out).toBe('Delivered 1.8 kWh · 35.0 °C → 42.0 °C of 65.0 °C target');
  });

  it('formatDeadlineDeliveredSoFarLine states an energy task once, from its own count', async () => {
    const { formatDeadlineDeliveredSoFarLine } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    const out = formatDeadlineDeliveredSoFarLine(
      'on_track_or_queued',
      3.2,
      3,
      null,
      6,
      'kWh',
      null,
    );
    expect(out).toBe('Delivered 3.0 of 6.0 kWh');
  });

  it('resolveEnergyProgress reads an energy task\'s progress off its plan, not the device', async () => {
    const { resolveEnergyProgress } = await import('../src/ui/deadlinePlanResolvers.ts');
    const task = {
      enabled: true, kind: 'energy' as const, enforcement: 'soft' as const, targetEnergyKWh: 6, deadlineAtMs: 1,
    };
    const stored: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'relay', deviceName: 'Relay', objectiveKind: 'energy', targetValue: 6, deadlineAtMs: 1,
      startedAtMs: 0, pending: false, objectiveSignature: 'sig', original: null, latest: null,
    };
    const plan = toResolvedActivePlan(stored, () => 2.5, null);
    expect(resolveEnergyProgress(task, plan)).toEqual({
      currentValue: 2.5, progressDirection: 'increasing', remainingUnits: 3.5, targetValue: 6,
      unit: 'kWh',
    });
    // A plan still standing from the device's previous task of another kind:
    // no progress to show for this one, never a zero.
    const previousTask = toResolvedActivePlan({ ...stored, objectiveKind: 'temperature' }, () => 2.5, null);
    expect(resolveEnergyProgress(task, previousTask)).toBeNull();
  });

  it('formatDeadlineDeliveredSoFarLine collapses to `now …` when start equals current', async () => {
    const { formatDeadlineDeliveredSoFarLine } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    const out = formatDeadlineDeliveredSoFarLine(
      'on_track_or_queued',
      0,
      42,
      null,
      65,
      '°C',
      null,
    );
    expect(out).toBe('Delivered 0.0 kWh · now 42.0 °C of 65.0 °C target');
  });

  it('formatDeadlineDeliveredSoFarLine suppresses the redundant arrow when start and current round to the same label', async () => {
    // Regression: previously the helper used a numeric `Math.abs(...) > 0.05`
    // gate to decide whether to render `start → current`. For percent
    // (`Math.round`), two readings within ~0.5 percentage points still render
    // identically — producing a meaningless "45% → 45%" arrow. The helper
    // now compares the formatted labels post-rounding and falls through to
    // "now X" when they match.
    const { formatDeadlineDeliveredSoFarLine } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    const out = formatDeadlineDeliveredSoFarLine(
      'on_track_or_queued',
      0.4,
      45.4,
      45.1,
      80,
      '%',
      null,
    );
    expect(out).toBe('Delivered 0.4 kWh · now 45% of 80% target');
    expect(out).not.toMatch(/45%\s*→\s*45%/);
  });

  it('formatDeadlineDeliveredSoFarLine renders the magnitude-only `still …` stem on cannot-meet', async () => {
    // Per the 2026-05-16 live walk: the chip ("Cannot finish") + meta
    // line ("Not enough time for this target …") already carry the verdict, so
    // the magnitude line drops the `· won't reach by HH:MM` tail and stays
    // information-only. The `still` stem (vs the on-track `now`) keeps the
    // tonal pairing with the alert chip without re-asserting the failure.
    const { formatDeadlineDeliveredSoFarLine } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    const out = formatDeadlineDeliveredSoFarLine(
      'cannot_meet',
      1.8,
      35,
      null,
      65,
      '°C',
      null,
    );
    expect(out).toBe('Delivered 1.8 kWh · still 35.0 °C of 65.0 °C target');
    expect(out).not.toMatch(/won.t reach/i);
  });

  it('formatDeadlineDeliveredSoFarLine returns null without a progress reading', async () => {
    const { formatDeadlineDeliveredSoFarLine } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    expect(formatDeadlineDeliveredSoFarLine(
      'on_track_or_queued',
      0,
      Number.NaN,
      null,
      22,
      '°C',
      null,
    )).toBeNull();
  });

  it('formatDeadlineDeliveredSoFarLine formats EV percent without decimals', async () => {
    const { formatDeadlineDeliveredSoFarLine } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    const out = formatDeadlineDeliveredSoFarLine(
      'on_track_or_queued',
      5,
      45.6,
      30,
      80,
      '%',
      null,
    );
    expect(out).toBe('Delivered 5.0 kWh · 30% → 46% of 80% target');
  });

  it('formatDeadlineDeliveredSoFarLine counts to the car’s own limit while it caps the task', async () => {
    const { formatDeadlineDeliveredSoFarLine } = await import('../../shared-domain/src/smartTaskCopy/liveDetailCopy.ts');
    const cap = { limitValue: 70, targetValue: 80, reached: false };
    expect(formatDeadlineDeliveredSoFarLine('on_track_or_queued', 5, 55, 40, 80, '%', cap))
      .toBe('Delivered 5.0 kWh · 40% → 55% of the car’s 70% limit');
    expect(formatDeadlineDeliveredSoFarLine('cannot_meet', 5, 55, null, 80, '%', cap))
      .toBe('Delivered 5.0 kWh · still 55% of the car’s 70% limit');
  });
});

// Pure-resolver tests for the pending-hero `headlineReason` + `recourse`
// fields. Mirrors the "shared-domain hero-line formatters" describe block
// above — guards each per-pending-reason branch in isolation so producer
// wiring and resolver copy can be reviewed separately.
describe('shared-domain pending-hero copy', () => {
  it('temperature awaiting_horizon_plan surfaces the deadline horizon in headlineReason and emits no recourse', async () => {
    const { deadlineLabels } = await import('../../shared-domain/src/smartTaskCopy/deadlineLabels.ts');
    const copy = deadlineLabels('temperature').pendingHeroByReason.awaiting_horizon_plan({
      priceSource: 'managed',
      hasCurrentPrice: true,
      lastFetchedShort: null,
      deviceId: 'dev_heater',
      deviceName: 'Connected 300',
      deadlineTime: '07:00',
    });
    expect(copy.headlineReason).toBe('Need prices through 07:00 before the smart task can start.');
    expect(copy.recourse).toBeNull();
  });

  it('says PELS has no prices at all, and where to set them up, rather than waiting for tomorrow', async () => {
    // No price for the current hour is no prices at all: tomorrow's arriving
    // will not fix a source that is not set up.
    const { deadlineLabels } = await import('../../shared-domain/src/smartTaskCopy/deadlineLabels.ts');
    const copy = deadlineLabels('temperature').pendingHeroByReason.awaiting_horizon_plan({
      priceSource: 'managed',
      hasCurrentPrice: false,
      lastFetchedShort: null,
      deviceId: 'dev_heater',
      deviceName: 'Connected 300',
      deadlineTime: '07:00',
    });
    expect(copy.headline).toBe('PELS has no electricity prices');
    expect(copy.recourse).toEqual({ label: 'Check prices', targetTab: 'electricity-prices' });
  });

  it('tells no prices at all apart from tomorrow not published yet', async () => {
    const { resolvePendingPriceContext } = await import('../src/ui/deadlinePlanPending.ts');
    const nowMs = Date.parse('2026-10-11T12:30:00Z');
    const pricesCovering = (startsAt: string) => ({
      combinedPrices: { priceScheme: 'homey', prices: [{ startsAt, total: 0.2 }] }, taskPricePeriods: taskPricePeriodsFixture({ priceScheme: 'homey', prices: [{ startsAt, total: 0.2 }] }),
    }) as unknown as Parameters<typeof resolvePendingPriceContext>[0];

    expect(resolvePendingPriceContext(pricesCovering('2026-10-11T12:00:00Z'), nowMs).hasCurrentPrice).toBe(true);
    expect(resolvePendingPriceContext(pricesCovering('2026-10-10T12:00:00Z'), nowMs).hasCurrentPrice).toBe(false);
    expect(resolvePendingPriceContext(
      { combinedPrices: null, taskPricePeriods: taskPricePeriodsFixture(null) } as unknown as Parameters<typeof resolvePendingPriceContext>[0],
      nowMs,
    ).hasCurrentPrice).toBe(false);
  });

  it('temperature awaiting_horizon_plan keeps the same headlineReason in external-flow price mode', async () => {
    // Headline + body branch on the price source, but the panic-visitor's
    // "how long am I waiting?" answer is the deadline horizon regardless —
    // hence headlineReason stays stable across the two body shapes.
    const { deadlineLabels } = await import('../../shared-domain/src/smartTaskCopy/deadlineLabels.ts');
    const copy = deadlineLabels('temperature').pendingHeroByReason.awaiting_horizon_plan({
      priceSource: 'external_flow',
      hasCurrentPrice: true,
      lastFetchedShort: '14:32',
      deviceId: 'dev_heater',
      deviceName: 'Connected 300',
      deadlineTime: '07:00',
    });
    expect(copy.headline).toBe('Waiting for tomorrow’s prices from your Flow');
    expect(copy.headlineReason).toBe('Need prices through 07:00 before the smart task can start.');
    expect(copy.recourse).toBeNull();
  });

  it('temperature device_data_missing names the device in headlineReason and emits an Overview recourse', async () => {
    const { deadlineLabels } = await import('../../shared-domain/src/smartTaskCopy/deadlineLabels.ts');
    const copy = deadlineLabels('temperature').pendingHeroByReason.device_data_missing({
      priceSource: 'managed',
      hasCurrentPrice: true,
      lastFetchedShort: null,
      deviceId: 'dev_heater',
      deviceName: 'Connected 300',
      deadlineTime: '07:00',
    });
    expect(copy.headlineReason).toBe('PELS can’t read the current temperature from Connected 300.');
    expect(copy.recourse?.targetTab).toBe('overview');
    expect(copy.recourse?.label).toBe('Open device in Overview');
  });

  it('temperature device_data_missing falls back to "the heater" when the device snapshot has no name', async () => {
    // Empty deviceName covers the pre-load race where the device snapshot
    // hasn't landed yet; the copy must still parse cleanly.
    const { deadlineLabels } = await import('../../shared-domain/src/smartTaskCopy/deadlineLabels.ts');
    const copy = deadlineLabels('temperature').pendingHeroByReason.device_data_missing({
      priceSource: 'managed',
      hasCurrentPrice: true,
      lastFetchedShort: null,
      deviceId: 'dev_heater',
      deviceName: '',
      deadlineTime: '07:00',
    });
    expect(copy.headlineReason).toBe('PELS can’t read the current temperature from the heater.');
    expect(copy.recourse?.targetTab).toBe('overview');
  });

  it('exports the canonical one-line missing_capacity copy with an em-dash separator', async () => {
    const { PENDING_REASON_MISSING_CAPACITY_COPY } = await import(
      '../../shared-domain/src/smartTaskCopy/pendingReasons.ts'
    );
    expect(PENDING_REASON_MISSING_CAPACITY_COPY).toBe(
      'Learning energy use — PELS learns how much energy each degree takes from this device’s power '
        + 'and temperature readings while it runs.',
    );
    // Em-dash is the proper Unicode character (U+2014), not two hyphens.
    expect(PENDING_REASON_MISSING_CAPACITY_COPY).toContain('—');
    expect(PENDING_REASON_MISSING_CAPACITY_COPY).not.toContain('--');
  });

  it('temperature missing_capacity collapses to a one-line learning-energy-use copy', async () => {
    const { deadlineLabels } = await import('../../shared-domain/src/smartTaskCopy/deadlineLabels.ts');
    const { PENDING_REASON_MISSING_CAPACITY_COPY } = await import(
      '../../shared-domain/src/smartTaskCopy/pendingReasons.ts'
    );
    const copy = deadlineLabels('temperature').pendingHeroByReason.missing_capacity({
      priceSource: 'managed',
      hasCurrentPrice: true,
      lastFetchedShort: null,
      deviceId: 'dev_heater',
      deviceName: 'Connected 300',
      deadlineTime: '07:00',
    });
    // Headline + body parse together as the canonical one-line copy
    // (`PENDING_REASON_MISSING_CAPACITY_COPY`) so the user reads the
    // pending hero as a single coherent sentence.
    // The body fragment opens with `PELS`, so re-capitalising it is a no-op.
    expect(`${copy.headline} — ${copy.body}`).toBe(PENDING_REASON_MISSING_CAPACITY_COPY);
    expect(copy.headline).toBe('Learning energy use');
    // A heater drawing power whose temperature has not moved yet is still
    // learning: the body must not claim power readings are missing.
    expect(copy.body).not.toContain('Needs power readings');
    // headlineReason suppressed — the one-line copy is self-contained, so
    // the resolver declines to fabricate extra subline copy that would
    // duplicate the body.
    expect(copy.headlineReason).toBeNull();
    // Recourse lands on Overview where the user can verify the heater is
    // running — per `feedback_hard_cap_is_physical.md` we never suggest
    // raising the global capacity hard cap as a remedy.
    expect(copy.recourse?.targetTab).toBe('overview');
    expect(copy.recourse?.label).not.toMatch(/peak demand target/i);
  });

  it('temperature invalid_session falls back to device_data_missing copy (thermal can’t go invalid)', async () => {
    const { deadlineLabels } = await import('../../shared-domain/src/smartTaskCopy/deadlineLabels.ts');
    const copy = deadlineLabels('temperature').pendingHeroByReason.invalid_session({
      priceSource: 'managed',
      hasCurrentPrice: true,
      lastFetchedShort: null,
      deviceId: 'dev_heater',
      deviceName: 'Connected 300',
      deadlineTime: '07:00',
    });
    expect(copy.headlineReason).toBe('PELS can’t read the current temperature from Connected 300.');
    expect(copy.recourse?.targetTab).toBe('overview');
  });

  it('ev_soc awaiting_horizon_plan surfaces the deadline horizon in headlineReason', async () => {
    const { deadlineLabels } = await import('../../shared-domain/src/smartTaskCopy/deadlineLabels.ts');
    const copy = deadlineLabels('ev_soc').pendingHeroByReason.awaiting_horizon_plan({
      priceSource: 'managed',
      hasCurrentPrice: true,
      lastFetchedShort: null,
      deviceId: 'dev_ev',
      deviceName: 'Garage EV',
      deadlineTime: '07:00',
    });
    expect(copy.headlineReason).toBe('Need prices through 07:00 before the smart task can start.');
    expect(copy.recourse).toBeNull();
  });

  it('ev_soc device_data_missing names the device and reads "state of charge"', async () => {
    const { deadlineLabels } = await import('../../shared-domain/src/smartTaskCopy/deadlineLabels.ts');
    const copy = deadlineLabels('ev_soc').pendingHeroByReason.device_data_missing({
      priceSource: 'managed',
      hasCurrentPrice: true,
      lastFetchedShort: null,
      deviceId: 'dev_ev',
      deviceName: 'Garage EV',
      deadlineTime: '07:00',
    });
    expect(copy.headlineReason).toBe('PELS can’t read the state of charge from Garage EV.');
    expect(copy.recourse?.targetTab).toBe('overview');
  });

  it('ev_soc invalid_session restates the charger signal at headline height and emits no recourse', async () => {
    // EV plug-out is a physical action; no in-app tab maps to it, so
    // recourse stays null and the body alone names the unblocking condition.
    const { deadlineLabels } = await import('../../shared-domain/src/smartTaskCopy/deadlineLabels.ts');
    const copy = deadlineLabels('ev_soc').pendingHeroByReason.invalid_session({
      priceSource: 'managed',
      hasCurrentPrice: true,
      lastFetchedShort: null,
      deviceId: 'dev_ev',
      deviceName: 'Garage EV',
      deadlineTime: '07:00',
    });
    expect(copy.headline).toBe('Charging paused — EV unplugged');
    expect(copy.headlineReason).toBe('Charger reports the car isn’t plugged in.');
    expect(copy.recourse).toBeNull();
  });
});

// Producer integration: per-pending-reason render path checks that
// `buildPendingPayload` threads deviceName + deadlineTime through to the
// shared-domain resolver and that the view-facing payload carries the new
// fields.
describe('pending hero producer wiring', () => {
  it('lets a separate-meter diagnostic override a committed cached revision', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const relocatedPlan: DeferredObjectiveActivePlanV1 = {
      ...buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [1, 2],
        plannedKWhPerHour: 2,
      }),
      diagnosticReasonCode: 'objective_device_in_sub_home',
    };
    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), relocatedPlan),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });

    expect(renderInput.status).toBe('pending');
    if (renderInput.status !== 'pending') return;
    expect(renderInput.pending.actionMode).toBe('clear_only');
    expect(renderInput.pending.hero.chips.map((chip) => chip.text))
      .toEqual(['Temperature', 'Unavailable']);
    expect(renderInput.pending.hero.headline).toBe('Smart task unavailable');
    expect(renderInput.pending.hero.metaLine).toBe(SMART_TASK_SUB_HOME_UNAVAILABLE);
  });

  it('shows a temperature hold instead of claiming the cached plan runs now', () => {
    const now = new Date(2026, 0, 1, 13);
    const deadline = atLocalHour(now, 6);
    const bootstrap = buildBootstrap(heaterObjectiveSettings(deadline, 22), buildHeaterActivePlan({
      now, deadline, plannedHourOffsets: [0, 1], plannedKWhPerHour: 2,
    }));
    const heater = bootstrap.deferredObjectiveActivePlans!.plansByDeviceId.heater!;
    heater.report = { ...heater.report, pause: 'temperature_hold' };
    expect(resolveRenderInput({
      bootstrap, deviceId: 'heater', nowMs: now.getTime(),
      devices: heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 }),
      prices: pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105])),
    })).toMatchObject({
      status: 'pending',
      pending: {
        actionMode: 'edit_and_clear',
        hero: { headline: 'Smart task paused', metaLine: 'A temperature hold takes priority over this task.' },
      },
    });
  });

  it('lets an un-managed diagnostic override a committed cached revision', () => {
    // Mid-plan un-manage is the primary scenario: the recorder keeps
    // `pending: false` and the cached `latest`, refreshing only the reason
    // code. Without the exclusion short-circuit the list chip says
    // "Paused — not managed" and tapping it opens a green on-track hero.
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
    const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
    const unmanagedPlan: DeferredObjectiveActivePlanV1 = {
      ...buildHeaterActivePlan({
        now,
        deadline,
        plannedHourOffsets: [1, 2],
        plannedKWhPerHour: 2,
      }),
      diagnosticReasonCode: 'objective_device_unmanaged',
    };
    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), unmanagedPlan),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });

    expect(renderInput.status).toBe('pending');
    if (renderInput.status !== 'pending') return;
    // Still editable and clearable: unlike a relocated device, nothing about
    // the write lane refuses an un-managed one.
    expect(renderInput.pending.actionMode).toBe('edit_and_clear');
    expect(renderInput.pending.hero.chips.map((chip) => chip.text))
      .toEqual(['Temperature', 'Paused — not managed']);
    expect(renderInput.pending.hero.headline).toBe('Smart task paused');
  });

  it('threads deviceName + deadlineTime into the pending hero so headlineReason resolves', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = heaterDevices({ planningPowerKw: 2 });
    const prices = pricesPayload({ prices: [] });
    const pendingPlan: DeferredObjectiveActivePlanV1 = {
      ...buildHeaterActivePlan({ now, deadline, plannedHourOffsets: [], plannedKWhPerHour: 0 }),
      pending: true,
      pendingReason: 'device_data_missing',
      original: null,
      latest: null,
    };
    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), pendingPlan),
      deviceId: 'heater',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.hero.headlineReason).toBe(
      'PELS can’t read the current temperature from Connected 300.',
    );
    expect(renderInput.pending.hero.recourse?.targetTab).toBe('overview');
  });

  it('emits no recourse on the EV unplugged pending hero — plugging in is a physical action', () => {
    const now = new Date(2026, 0, 1, 13, 0, 0, 0);
    const deadline = atLocalHour(now, 6);
    const devices = evDevices({ planningPowerKw: 7 });
    const prices = pricesPayload({ prices: [] });
    const pendingPlan: DeferredObjectiveActivePlanV1 = {
      liveCompletion: { kind: 'unavailable' as const },
      deviceId: 'ev',
      deviceName: 'Garage EV',
      objectiveKind: 'ev_soc',
      targetValue: 80,
      deadlineAtMs: deadline.getTime(),
      startedAtMs: now.getTime(),
      pending: true,
      pendingReason: 'invalid_session',
      objectiveSignature: 'sig',
      original: null,
      latest: null,
    };
    const renderInput = resolveRenderInput({
      bootstrap: buildBootstrap(evObjectiveSettings(deadline, 80), pendingPlan),
      deviceId: 'ev',
      devices,
      prices,
      nowMs: now.getTime(),
    });
    expect(renderInput?.status).toBe('pending');
    if (renderInput?.status !== 'pending') return;
    expect(renderInput.pending.hero.headlineReason).toBe('Charger reports the car isn’t plugged in.');
    expect(renderInput.pending.hero.recourse).toBeNull();
  });
});

it('shows the price-response pause instead of a cached committed plan', () => {
  const now = new Date(2026, 0, 1, 13, 0, 0, 0);
  const deadline = atLocalHour(now, 6);
  const devices = heaterDevices({ temperature: heaterTemperature(18, 20), planningPowerKw: 2 });
  const prices = pricesPayload(hourlyPrices(now, [100, 101, 102, 103, 104, 105]));
  const pausedPlan: DeferredObjectiveActivePlanV1 = {
    ...buildHeaterActivePlan({ now, deadline, plannedHourOffsets: [1, 2], plannedKWhPerHour: 2 }),
    diagnosticReasonCode: 'objective_price_feature_disabled',
  };
  const renderInput = resolveRenderInput({
    bootstrap: buildBootstrap(heaterObjectiveSettings(deadline, 22), pausedPlan),
    deviceId: 'heater', devices, prices, nowMs: now.getTime(),
  });
  expect(renderInput.status).toBe('pending');
  if (renderInput.status !== 'pending') return;
  expect(renderInput.pending.hero.headline).toBe('Respond to prices is off');
  expect(renderInput.pending.hero.chips.map((chip) => chip.text)).toContain('Paused — prices off');
  expect(renderInput.pending.hero.metaLine)
    .toContain('Turn on Respond to prices in Settings → Price-aware devices to build a');
  expect(renderInput.pending.hero.recourse?.targetTab).toBe('price-aware-devices');
});

describe('pendingChipTone parity with the Smart-tasks list', () => {
  // The Smart-tasks list card (`DeadlinesList.tsx` via
  // `SMART_TASK_LIST_STATUS_CHIP_VARIANT`) and the plan-detail pending hero
  // (`DeadlinePlan.tsx` via `pendingChipTone`) must agree on the chip tone for
  // every pending state. Both now route through the same shared-domain
  // resolvers (`resolveBuildingPlanChipTone` / `resolvePausedUnpluggedChipTone`)
  // so this assertion pins the consumer wiring — if either surface ever
  // recomputes its own tone the test fails before drift reaches users.
  it('emits the list-variant tone for Building plan…', () => {
    expect(pendingChipTone('building_plan'))
      .toBe(SMART_TASK_LIST_STATUS_CHIP_VARIANT.building_plan);
  });

  it('emits the list-variant tone for Paused — unplugged', () => {
    expect(pendingChipTone('paused_unplugged'))
      .toBe(SMART_TASK_LIST_STATUS_CHIP_VARIANT.paused_unplugged);
  });
});
