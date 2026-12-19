import { taskSourceDefaults } from '../helpers/taskEvaluationDefaults';
import { describe, expect, it } from 'vitest';
import { createContinuousBatteryPlanSource, type ContinuousBatteryHorizonSources } from '../../lib/battery/continuousBatteryHorizon';
import { ManagedLoadForecaster } from '../../lib/loadForecast/managedLoadForecast';
import { DeviceHourlyEnergyHistory } from '../../lib/power/deviceHourlyEnergy';
import type { ManagedLoadForecastSource } from '../../lib/ports/managedLoadForecast';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { BatteryControlOwner, BatteryLeverRead } from '../../lib/ports/batteryControlOwner';
import type { ContinuousBatteryPlanConfig } from '../../packages/contracts/src/continuousBatteryPlan';
import type { ContinuousBatteryHorizonRead } from '../../lib/ports/continuousBatteryPlan';
import type { DeferredObjectiveActivePlanRevisionV1 } from '../../packages/contracts/src/deferredObjectiveActivePlans';
import { actionHours, actionSegments, bindDeviceAuthority, planningGoalKey,
  type DeviceAllocation, type RecordedDevicePlan, type RecordedDevicePlans,
} from '../../lib/objectives/deferredObjectives/deviceCommitment';
import { withTaskAllocationContexts } from '../../lib/objectives/deferredObjectives/priorityAllocation';
import type { DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import { planningCeilingSchedule, resolveScheduledPowerLimits, type ScheduledPowerLimits } from '../../lib/power/heldCapacityLimit';
import { ObjectiveTaskReservationSource } from '../../lib/objectives/deferredObjectives/taskReservationSource';
import { buildObjectiveSignatureForEntry } from '../../lib/objectives/deferredObjectives/activePlanSignature';
import type { ObjectiveDeviceSource } from '../../lib/objectives/types';
import { partialDouble } from '../helpers/partialDouble';
import { TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import { noDeviceExclusion } from '../helpers/deferredObjectiveWiringFixtures';

const NOW = Date.parse('2026-10-27T00:00:00Z');
const HOUR_MS = 3_600_000;
const config: ContinuousBatteryPlanConfig = {
  enabled: true, usableCapacityKWh: 10, minimumReservePercent: 20,
  roundTripEfficiency: 0.9, wearCostPerKWh: 0.03, priceUnit: 'EUR/kWh',
  exportPolicy: { kind: 'household_only' },
};
const control: BatteryLeverRead = {
  kind: 'setpoint', range: { minW: -2500, maxW: 2500, stepW: 5, excludeMinW: 0, excludeMaxW: 0 },
  deliveryCeilingW: 2500, chargeCeiling: { everyLevelW: 2500, taper: [], planningTaper: [] }, claimHeld: false, handBackDeferred: false,
  claimEngaged: false, keepAliveFor: () => ({ kind: 'none' }), pacing: { kind: 'unpaced' }, response: { kind: 'delivers_setpoint' }, ownModeBalancesMeter: false, gridCharge: { kind: 'any' }, ownModeGridCharge: { kind: 'observed' }, admissible: true, sent: { kind: 'none' as const }, verdict: 'responding',
};

const taskObjective = (deadlineAtMs: number): DeferredObjectiveSettingsEntry => ({
  kind: 'energy', enabled: true, targetEnergyKWh: 1, enforcement: 'soft', deadlineAtMs,
});

const taskPowerLimits: ScheduledPowerLimits = { limitKw: 5, marginKw: 0, periodMinutes: 60, capacityEnabled: true, gridImportLimitKw: null };

const sources = (overrides: Partial<ContinuousBatteryHorizonSources> & {
  getActiveTasks?: () => RecordedDevicePlans;
} = {}): ContinuousBatteryHorizonSources => ({
  getNowMs: () => NOW,
  getDevices: () => [partialDouble<DeviceSurfaces>({
    id: 'battery', managed: true, available: true, isBatteryOrSolar: true,
    batteryLevel: { percent: 40, observedAtMs: NOW }, batteryPower: { signedW: 0, observedAtMs: NOW },
  }), partialDouble<DeviceSurfaces>({ id: 'ev', managed: true, isBatteryOrSolar: false })],
  getControl: () => partialDouble<BatteryControlOwner>({ readControl: () => control }),
  isBatteryPowerLimitEnabled: () => true,
  getPrioritiesForDevices: (deviceIds) => ({ getPriority: (deviceId) => deviceIds.indexOf(deviceId) }),
  getPriceTimeline: () => ({
    state: 'ready', priceUnit: 'EUR/kWh', hasExportPrice: false,
    lines: { average: 0.2, cheapAtOrBelow: 0.1, expensiveFrom: 0.3 },
    periods: [{ startsAt: new Date(NOW).toISOString(), durationMinutes: 60, importPrice: 0.2, level: 'normal' }],
  }),
  getPlanningCeiling: () => ({ fingerprint: undefined, transitions: () => [], at: () => 5 }),
  taskReservations: new ObjectiveTaskReservationSource({
    ...taskSourceDefaults,
    getChargingPhaseEnvelopes: () => new Map(),
    getDeferredObjectiveActivePlans: () => overrides.getActiveTasks?.() ?? { version: 2, plansByDeviceId: {} },
    getCapacitySettings: () => taskPowerLimits,
    getThermalDirection: () => 'heating',
    resolveDeviceExclusion: noDeviceExclusion,
    getPrioritiesForDevices: (deviceIds) => ({ getPriority: (deviceId) => deviceIds.indexOf(deviceId) + 1 }),
    state: { allocationRoster: new TaskAllocationRoster(() => new Date(NOW)) },
    readTrustedObjectiveSettings: () => ({
      objectivesByDeviceId: Object.fromEntries(Object.entries(overrides.getActiveTasks?.().plansByDeviceId ?? {})
        .map(([deviceId, plan]) => [deviceId, taskObjective(plan.deadlineAtMs)])),
    }),
  }, () => [], (device: ObjectiveDeviceSource) => device),
  managedLoad: new ManagedLoadForecaster({ read: () => ({ kind: 'insufficient_history' }) }, { read: () => new Map() }),
  solarScope: { mainDevices: () => [], allDevices: () => [] },
  getSolarForecast: () => ({ forecast: () => [] }),
  getBackgroundForecast: () => ({ meanKWh: 0.5, positiveErrorKWh: 0 }),
  ...overrides,
});

const task = (
  plannedKWh: number, startMs = NOW, endMs = NOW + HOUR_MS,
  { deviceId = 'ev', deadlineMs = endMs }: { deviceId?: string; deadlineMs?: number } = {},
): RecordedDevicePlan => {
  const objective = taskObjective(deadlineMs);
  const [quoted] = withTaskAllocationContexts([{
    deviceId, objective, priority: 1,
    reservationEligible: true, higherRankedDeviceIds: [], lowerRankedDeviceIds: [],
  }], { version: 2, plansByDeviceId: {} }, 0, undefined, taskPowerLimits);
  const allocation: DeviceAllocation = {
    context: quoted.allocationContext, goals: [planningGoalKey(objective)],
    actions: [{ startMs, endMs, sourceBucketId: 'synthetic-slot', plannedKWh,
      plannedAdmissionPowerKw: 7, stepId: 'charge', sponsor: 0 }],
  };
  const hours = actionHours(allocation);
  const latest = partialDouble<DeferredObjectiveActivePlanRevisionV1>({
    revision: 1, revisedAtMs: NOW, allocationContext: allocation.context,
    hours, reservationSegments: actionSegments(allocation),
  });
  return partialDouble<RecordedDevicePlan>({
    deviceId, deadlineAtMs: deadlineMs, pending: false, objectiveKind: 'energy',
    objectiveSignature: buildObjectiveSignatureForEntry(objective, 'increasing'),
    commitment: { committedAtMs: NOW, hours }, liveCompletion: { kind: 'unmet', status: 'on_track' },
    latest, authority: bindDeviceAuthority(deviceId, latest, allocation),
  });
};

/** One battery's horizon, read the way the plan owner reads every enabled battery. */
const horizonSource = (input: ContinuousBatteryHorizonSources) => {
  const source = createContinuousBatteryPlanSource(input);
  return {
    readHorizon: (deviceId: string, batteryConfig: ContinuousBatteryPlanConfig): ContinuousBatteryHorizonRead => {
      const read = source.readHorizons(source.getNowMs(), [{ deviceId, config: batteryConfig }]).get(deviceId);
      if (read === undefined) throw new Error('Expected a horizon read');
      return read;
    },
  };
};

describe('continuous battery horizon projection', () => {
  it('cannot plan a battery whose power-limit control is disabled', () => {
    expect(horizonSource(sources({ isBatteryPowerLimitEnabled: (id) => id !== 'battery' })).readHorizon('battery', config))
      .toEqual({ kind: 'waiting', reason: 'control_unavailable' });
  });

  it('cannot plan a battery excluded by the main-home membership owner', () => {
    expect(horizonSource(sources({ getDevices: () => [] })).readHorizon('battery', config))
      .toEqual({ kind: 'waiting', reason: 'control_unavailable' });
  });

  it.each(['not_responding', 'sign_inverted'] as const)(
    'leaves a battery out of the plan once its control is judged %s, so the others plan for the house',
    (verdict) => {
      const judged: BatteryLeverRead = { ...control, verdict };
      expect(horizonSource(sources({
        getControl: () => partialDouble<BatteryControlOwner>({ readControl: () => judged }),
      })).readHorizon('battery', config)).toEqual({ kind: 'waiting', reason: 'control_unavailable' });
    },
  );

  it('plans a home without solar from resolved absence, without inventing a solar forecast', () => {
    const result = horizonSource(sources()).readHorizon('battery', config);
    expect(result.kind).toBe('ready');
    if (result.kind !== 'ready') throw new Error('Expected horizon');
    expect(result.horizon.periods[0].solarKWh).toBe(0);
    expect(result.horizon.periods[0].householdDemandKWh).toBe(0.5);
    expect(result.exportPricing).toBe('incomplete');
  });

  it('splits a price span at every tariff transition and carries the schedule fingerprint', () => {
    const up = NOW + HOUR_MS / 4;
    const down = NOW + 3 * HOUR_MS / 4;
    const result = horizonSource(sources({
      getPlanningCeiling: () => ({
        fingerprint: 'synthetic-tariff',
        at: (atMs) => atMs < up || atMs >= down ? 3 : 6,
        transitions: (start, end) => [up, down].filter((atMs) => atMs > start && atMs < end),
      }),
    })).readHorizon('battery', config);
    if (result.kind !== 'ready') throw new Error('Expected horizon');
    expect(result.horizon.capacityScheduleFingerprint).toBe('synthetic-tariff');
    expect(result.horizon.periods.map((period) => [period.startsAtMs, period.gridImportLimitKW]))
      .toEqual([[NOW, 3], [up, 6], [down, 3]]);
  });

  it('fits a Smart Task booking under the held peak and returns to the configured cap at month-end', () => {
    const nowMs = Date.parse('2026-09-30T21:45:00Z');
    const monthEndMs = Date.parse('2026-09-30T22:00:00Z');
    const base = sources();
    const result = horizonSource(sources({
      getNowMs: () => nowMs,
      getActiveTasks: () => ({ version: 2, plansByDeviceId: { ev: task(1.5, nowMs, monthEndMs) } }),
      getPriceTimeline: () => {
        const timeline = base.getPriceTimeline();
        if (timeline.state !== 'ready') throw new Error('Expected fixture prices');
        return { ...timeline, periods: [{ ...timeline.periods[0], startsAt: new Date(nowMs).toISOString() }] };
      },
      getPlanningCeiling: (atMs) => planningCeilingSchedule(resolveScheduledPowerLimits({
        limitKw: 5, marginKw: 0.5, periodMinutes: 15, capacityEnabled: true, gridImportLimitKw: null,
        dryRun: false, followMonthPeak: true,
      }, () => ({ state: 'recorded', peakKw: 8, source: 'meter' }), 'Europe/Brussels', atMs)),
    })).readHorizon('battery', config);
    if (result.kind !== 'ready') throw new Error('Expected horizon');
    expect(result.horizon.periods).toEqual([
      expect.objectContaining({ startsAtMs: nowMs, gridImportLimitKW: 7.5, otherManagedDemandKWh: 1.5 }),
      expect.objectContaining({ startsAtMs: monthEndMs, gridImportLimitKW: 4.5, otherManagedDemandKWh: 0 }),
    ]);
  });

  it('carries the planning taper as stored-energy steps, not the live one', () => {
    const tapered: BatteryLeverRead = {
      ...control,
      chargeCeiling: {
        everyLevelW: 2000,
        taper: [],
        planningTaper: [{ fromPercent: 90, ceilingW: 3000 }, { fromPercent: 95, ceilingW: 600 }],
      },
    };
    const result = horizonSource(sources({
      getControl: () => partialDouble<BatteryControlOwner>({ readControl: () => tapered }),
    })).readHorizon('battery', config);
    if (result.kind !== 'ready') throw new Error('Expected horizon');
    expect(result.horizon.battery.maxChargeKW).toBe(2);
    expect(result.horizon.battery.chargeTaper).toEqual([
      { fromEnergyKWh: 9, maxChargeKW: 2.5 },
      { fromEnergyKWh: 9.5, maxChargeKW: 0.6 },
    ]);
  });

  it.each([0, -0.1, 0.1])('recognizes an actual export quote of %s without solar', (exportPrice) => {
    const base = sources();
    const result = horizonSource(sources({
      getPriceTimeline: () => {
        const timeline = base.getPriceTimeline();
        if (timeline.state !== 'ready') throw new Error('Expected fixture prices');
        return { ...timeline, periods: timeline.periods.map(period => ({ ...period, exportPrice })) };
      },
    })).readHorizon('battery', config);
    expect(result).toMatchObject({ kind: 'ready', exportPricing: 'complete' });
  });

  it('requires export quotes throughout the actual contiguous horizon, ignoring expired periods', () => {
    const base = sources();
    let quotePublished = false;
    const source = horizonSource(sources({
      getNowMs: () => NOW + HOUR_MS / 8,
      getPriceTimeline: () => {
        const timeline = base.getPriceTimeline();
        if (timeline.state !== 'ready') throw new Error('Expected fixture prices');
        const first = timeline.periods[0];
        return { ...timeline, periods: [
          { ...first, startsAt: new Date(NOW - HOUR_MS).toISOString() },
          { ...first, durationMinutes: 15, exportPrice: 0.2 },
          { ...first, startsAt: new Date(NOW + HOUR_MS / 4).toISOString(), durationMinutes: 15,
            ...(quotePublished ? { exportPrice: 0 } : {}) },
          // A gap terminates the existing horizon. This later quote cannot extend it.
          { ...first, startsAt: new Date(NOW + HOUR_MS).toISOString(), exportPrice: 1 },
        ] };
      },
    }));
    const incomplete = source.readHorizon('battery', config);
    expect(incomplete).toMatchObject({ kind: 'ready', exportPricing: 'incomplete' });
    quotePublished = true;
    const complete = source.readHorizon('battery', config);
    if (complete.kind !== 'ready') throw new Error('Expected horizon');
    expect(complete.exportPricing).toBe('complete');
    expect(complete.horizon.periods.map(period => period.durationMs)).toEqual([HOUR_MS / 8, HOUR_MS / 4]);
    expect(complete.horizon.periods.map(period => period.exportPrice)).toEqual([0.2, 0]);
  });

  it('ignores PV outside Main and waits when an aggregate cannot separate Main and foreign PV', () => {
    const pv = { id: 'pv', deviceClass: 'solarpanel' };
    const foreign = { id: 'foreign-pv', deviceClass: 'solarpanel' };
    const getSolarForecast = () => { throw new Error('A foreign aggregate must not be consumed'); };
    const withoutMain = horizonSource(sources({
      solarScope: { mainDevices: () => [], allDevices: () => [foreign] }, getSolarForecast,
    })).readHorizon('battery', config);
    if (withoutMain.kind !== 'ready') throw new Error('Main has no solar');
    expect(withoutMain.horizon.periods[0].solarKWh).toBe(0);
    expect(horizonSource(sources({
      solarScope: { mainDevices: () => [pv], allDevices: () => [pv, foreign] }, getSolarForecast,
    })).readHorizon('battery', config)).toEqual({ kind: 'waiting', reason: 'solar_scope_shared' });
  });

  it('keeps economic EV energy separate from the physical charging reservation', () => {
    const result = horizonSource(sources({
      getActiveTasks: () => ({ version: 2, plansByDeviceId: { ev: task(0.5) } }),
    })).readHorizon('battery', config);
    if (result.kind !== 'ready') throw new Error('Expected horizon');
    expect(result.horizon.periods[0].otherManagedDemandKWh).toBe(0.5);
    expect(result.horizon.periods[0].maxChargeKW).toBe(0);
    expect(result.horizon.periods[0].gridImportLimitKW).toBe(5);
  });

  it('waits for a legacy booking without exact reservation evidence', () => {
    const { authority: _legacy, ...committed } = task(0.5, NOW + HOUR_MS / 4, NOW + HOUR_MS / 2);
    expect(horizonSource(sources({
      getActiveTasks: () => ({ version: 2, plansByDeviceId: { ev: committed } }),
    })).readHorizon('battery', config)).toEqual({ kind: 'waiting', reason: 'smart_tasks_planning' });
  });

  it.each(['unmanaged', 'other_home'])('ignores committed and pending tasks outside the participating roster: %s', (scope) => {
    const original = sources();
    const devices = original.getDevices();
    for (const pending of [false, true]) {
      const result = horizonSource(sources({
        getDevices: () => scope === 'other_home' ? devices.filter(device => device.id !== 'ev')
          : devices.map(device => device.id === 'ev' ? { ...device, managed: false } : device),
        getActiveTasks: () => ({ version: 2, plansByDeviceId: { ev: { ...task(0.5), pending } } }),
      })).readHorizon('battery', config);
      if (result.kind !== 'ready') throw new Error('An excluded task must not block battery planning');
      expect(result.horizon.periods[0].otherManagedDemandKWh).toBe(0);
      expect(result.horizon.periods[0].maxChargeKW).toBe(4.5);
    }
  });

  it('waits for a participating smart task that has not settled its plan', () => {
    expect(horizonSource(sources({
      getActiveTasks: () => ({ version: 2, plansByDeviceId: { ev: { ...task(0.5), pending: true } } }),
    })).readHorizon('battery', config)).toEqual({ kind: 'waiting', reason: 'smart_tasks_planning' });
  });

  it('splits a fractional-offset price period at UTC forecast boundaries', () => {
    const result = horizonSource(sources({
      getNowMs: () => NOW + HOUR_MS / 2,
      getPriceTimeline: () => ({
        state: 'ready', priceUnit: 'EUR/kWh', hasExportPrice: false,
        lines: { average: 0.2, cheapAtOrBelow: 0.1, expensiveFrom: 0.3 },
        periods: [{ startsAt: new Date(NOW + HOUR_MS / 2).toISOString(), durationMinutes: 60, importPrice: 0.2, level: 'normal' }],
      }),
      getBackgroundForecast: hour => ({ meanKWh: hour === NOW ? 1 : 2, positiveErrorKWh: 0 }),
    })).readHorizon('battery', config);
    if (result.kind !== 'ready') throw new Error('Expected horizon');
    expect(result.horizon.periods.map(period => period.durationMs)).toEqual([HOUR_MS / 2, HOUR_MS / 2]);
    expect(result.horizon.periods.map(period => period.householdDemandKWh)).toEqual([0.5, 1]);
  });

  it('does not spread a short EV reservation over the rest of the price period', () => {
    const result = horizonSource(sources({
      getActiveTasks: () => ({ version: 2, plansByDeviceId: { ev: task(0.5, NOW + HOUR_MS / 4, NOW + HOUR_MS * 3 / 4) } }),
    })).readHorizon('battery', config);
    if (result.kind !== 'ready') throw new Error('Expected horizon');
    expect(result.horizon.periods.map(period => period.otherManagedDemandKWh)).toEqual([0, 0.5, 0]);
    expect(result.horizon.periods.map(period => period.maxChargeKW)).toEqual([4.5, 0, 4.5]);
  });

  it('raises background demand only above the duration-weighted median and within reserved headroom', () => {
    const base = sources();
    const result = horizonSource(sources({
      getNowMs: () => NOW + HOUR_MS / 2,
      getDevices: () => [...base.getDevices(), partialDouble<DeviceSurfaces>({
        id: 'standing', managed: true, isBatteryOrSolar: false, measuredPowerKw: 0.25,
      })],
      getPriceTimeline: () => ({
        state: 'ready', priceUnit: 'EUR/kWh', hasExportPrice: false,
        lines: { average: 0.35, cheapAtOrBelow: 0.2, expensiveFrom: 0.6 },
        periods: [
          { startsAt: new Date(NOW).toISOString(), durationMinutes: 90, importPrice: 0.2, level: 'cheap' },
          { startsAt: new Date(NOW + 1.5 * HOUR_MS).toISOString(), durationMinutes: 45, importPrice: 0.6, level: 'expensive' },
        ],
      }),
      getActiveTasks: () => ({
        version: 2, plansByDeviceId: { ev: task(0.25, NOW + 1.75 * HOUR_MS, NOW + 2 * HOUR_MS) },
      }),
      getPlanningCeiling: () => ({ fingerprint: undefined, transitions: () => [], at: () => 8 }),
      getBackgroundForecast: () => ({ meanKWh: 0.5, positiveErrorKWh: 0.75 }),
    })).readHorizon('battery', config);
    if (result.kind !== 'ready') throw new Error('Expected horizon');
    const periods = result.horizon.periods;
    expect(periods.map(period => period.durationMs / HOUR_MS)).toEqual([0.5, 0.5, 0.25, 0.25, 0.25]);
    expect(periods.map(period => period.extraBackgroundDemandKWh)).toEqual([
      undefined, undefined, 0.1875, 0.0625, 0.1875,
    ]);
    expect(periods.map(period => period.householdDemandKWh)).toEqual([0.25, 0.25, 0.125, 0.125, 0.125]);
    expect(periods.map(period => period.otherManagedDemandKWh)).toEqual([0.125, 0.125, 0.0625, 0.3125, 0.0625]);
    expect(periods.map(period => period.gridImportLimitKW)).toEqual([8, 8, 8, 8, 8]);
  });

  const hourlyPrices = (hours: number): ReturnType<ContinuousBatteryHorizonSources['getPriceTimeline']> => ({
    state: 'ready', priceUnit: 'EUR/kWh', hasExportPrice: false,
    lines: { average: 0.2, cheapAtOrBelow: 0.1, expensiveFrom: 0.3 },
    periods: Array.from({ length: hours }, (_, hour) => ({
      startsAt: new Date(NOW + hour * HOUR_MS).toISOString(), durationMinutes: 60, importPrice: 0.2, level: 'normal' as const,
    })),
  });
  const withCar = (base: ContinuousBatteryHorizonSources) => [...base.getDevices(), partialDouble<DeviceSurfaces>({
    id: 'car', managed: true, isBatteryOrSolar: false, measuredPowerKw: 7,
  })];

  it('keeps a measured managed draw for every hour while the load has too little history', () => {
    const base = sources();
    const result = horizonSource(sources({
      getDevices: () => withCar(base),
      getPriceTimeline: () => hourlyPrices(3),
      getPlanningCeiling: () => ({ fingerprint: undefined, transitions: () => [], at: () => 10 }),
    })).readHorizon('battery', config);
    if (result.kind !== 'ready') throw new Error('Expected horizon');
    const periods = result.horizon.periods;
    expect(periods.map(period => period.otherManagedDemandKWh)).toEqual([7, 7, 7]);
    expect(periods.map(period => period.maxChargeKW)).toEqual([2.5, 2.5, 2.5]);
    expect(periods.map(period => period.gridImportLimitKW)).toEqual([10, 10, 10]);
  });

  it('plans a car charging now at 7 kW only in the hours its history says it charges', () => {
    // Two weeks of a car charging at 7 kW from 01:00 to 04:00 and drawing nothing otherwise,
    // and a price change at 00:30 that cuts the hour containing now.
    const carHours = Object.fromEntries(Array.from({ length: 14 * 24 }, (_, index) => {
      const startMs = NOW - 14 * 24 * HOUR_MS + index * HOUR_MS;
      const hour = new Date(startMs).getUTCHours();
      return [new Date(startMs).toISOString(), hour >= 1 && hour < 4 ? 7 : 0];
    }));
    const history = new DeviceHourlyEnergyHistory({
      getState: () => ({ deviceBuckets: { car: carHours } }), getHistoryRevision: () => 0, isHistoryRead: () => true,
    }, () => 'UTC');
    const base = sources();
    const result = horizonSource(sources({
      getDevices: () => withCar(base),
      getPriceTimeline: () => {
        const hourly = hourlyPrices(6);
        if (hourly.state !== 'ready') throw new Error('Expected prices');
        const [first, ...rest] = hourly.periods;
        if (first === undefined) throw new Error('Expected prices');
        return { ...hourly, periods: [
          { ...first, durationMinutes: 30 },
          { ...first, startsAt: new Date(NOW + HOUR_MS / 2).toISOString(), durationMinutes: 30, importPrice: 0.25 },
          ...rest,
        ] };
      },
      getPlanningCeiling: () => ({ fingerprint: undefined, transitions: () => [], at: () => 10 }),
      managedLoad: new ManagedLoadForecaster(history, { read: () => new Map() }),
    })).readHorizon('battery', config);
    if (result.kind !== 'ready') throw new Error('Expected horizon');
    const periods = result.horizon.periods;
    // The hour containing now keeps the car's measured draw; later hours follow its history.
    expect(periods.map(period => period.otherManagedDemandKWh)).toEqual([3.5, 3.5, 7, 7, 7, 0, 0]);
    expect(periods.map(period => period.maxChargeKW)).toEqual([2.5, 2.5, 2.5, 2.5, 2.5, 9.5, 9.5]);
  });

  it('takes a Smart task car from its bookings until the deadline and from its history after it', () => {
    // 22:00: the car's task is due 07:00 tomorrow and books 10.5 kWh from 00:30 to 04:00. Two weeks of
    // history show it charging 7 kWh at 18:00 and 5 kWh at 02:00, under earlier tasks.
    const now = NOW - 2 * HOUR_MS;
    const deadline = NOW + 7 * HOUR_MS;
    const carHours = Object.fromEntries(Array.from({ length: 14 * 24 }, (_, index) => {
      const startMs = now - 14 * 24 * HOUR_MS + index * HOUR_MS;
      const kWhByHour: Record<number, number> = { 2: 5, 18: 7 };
      return [new Date(startMs).toISOString(), kWhByHour[new Date(startMs).getUTCHours()] ?? 0];
    }));
    const history = new DeviceHourlyEnergyHistory({
      getState: () => ({ deviceBuckets: { car: carHours } }), getHistoryRevision: () => 0, isHistoryRead: () => true,
    }, () => 'UTC');
    const base = sources();
    const result = horizonSource(sources({
      getNowMs: () => now,
      getDevices: () => [...base.getDevices(), partialDouble<DeviceSurfaces>({
        id: 'car', managed: true, isBatteryOrSolar: false, measuredPowerKw: 1,
      })],
      getPriceTimeline: () => ({
        state: 'ready', priceUnit: 'EUR/kWh', hasExportPrice: false,
        lines: { average: 0.2, cheapAtOrBelow: 0.1, expensiveFrom: 0.3 },
        periods: Array.from({ length: 22 }, (_, hour) => ({
          startsAt: new Date(now + hour * HOUR_MS).toISOString(), durationMinutes: 60, importPrice: 0.2,
          level: 'normal' as const,
        })),
      }),
      getActiveTasks: () => ({ version: 2, plansByDeviceId: {
        car: task(10.5, NOW + HOUR_MS / 2, NOW + 4 * HOUR_MS, { deviceId: 'car', deadlineMs: deadline }),
      } }),
      getPlanningCeiling: () => ({ fingerprint: undefined, transitions: () => [], at: () => 10 }),
      managedLoad: new ManagedLoadForecaster(history, { read: () => new Map() }),
    })).readHorizon('battery', config);
    if (result.kind !== 'ready') throw new Error('Expected horizon');
    const demand = new Map(result.horizon.periods.map(period => [
      new Date(period.startsAtMs).toISOString().slice(11, 16), period.otherManagedDemandKWh,
    ]));
    // Before 07:00 only the bookings count: not the car's 1 kW now, nor its 5 kWh at 02:00.
    expect([...demand].filter(([time]) => time >= '22:00' || time < '07:00')).toEqual([
      ['22:00', 0], ['23:00', 0], ['00:00', 0], ['00:30', 1.5], ['01:00', 3], ['02:00', 3], ['03:00', 3],
      ['04:00', 0], ['05:00', 0], ['06:00', 0],
    ]);
    // From 07:00 its history: charging at 18:00 tomorrow and nothing else.
    expect([...demand].filter(([time]) => time >= '07:00' && time < '22:00')).toEqual([
      ['07:00', 0], ['08:00', 0], ['09:00', 0], ['10:00', 0], ['11:00', 0], ['12:00', 0], ['13:00', 0],
      ['14:00', 0], ['15:00', 0], ['16:00', 0], ['17:00', 0], ['18:00', 7], ['19:00', 0],
    ]);
  });

  it.each(['insufficient_history', 'unavailable'] as const)(
    'plans exactly as the flat standing draw did while every load\'s history reads %s',
    (kind) => {
      const base = sources();
      const devices = [...base.getDevices(), ...[0.7, 1.3, 0.1, 2.9].map((measuredPowerKw, index) => (
        partialDouble<DeviceSurfaces>({ id: `load${index}`, managed: true, isBatteryOrSolar: false, measuredPowerKw })
      ))];
      const scenario: Parameters<typeof sources>[0] = {
        getNowMs: () => NOW + HOUR_MS / 3,
        getDevices: () => devices,
        getPriceTimeline: () => ({
          state: 'ready', priceUnit: 'EUR/kWh', hasExportPrice: false,
          lines: { average: 0.35, cheapAtOrBelow: 0.2, expensiveFrom: 0.6 },
          periods: [
            { startsAt: new Date(NOW).toISOString(), durationMinutes: 90, importPrice: 0.2, level: 'cheap' },
            { startsAt: new Date(NOW + 1.5 * HOUR_MS).toISOString(), durationMinutes: 45, importPrice: 0.6, level: 'expensive' },
          ],
        }),
        getActiveTasks: () => ({ version: 2, plansByDeviceId: { ev: task(0.25, NOW + 1.75 * HOUR_MS, NOW + 2 * HOUR_MS) } }),
        getPlanningCeiling: () => ({ fingerprint: undefined, transitions: () => [], at: () => 7.3 }),
        getBackgroundForecast: () => ({ meanKWh: 0.45, positiveErrorKWh: 0.3 }),
      };
      // The standing draw the horizon held flat before the forecast existed.
      const standing: ManagedLoadForecastSource = {
        read: (_nowMs, members, taskDeadlines) => {
          const standingKW = members.reduce((total, device) => (
            device.managed && !device.isBatteryOrSolar && !taskDeadlines.has(device.id) && hasObservedMeasuredPower(device)
              ? total + Math.max(0, device.measuredPowerKw) : total
          ), 0);
          return { drawKW: () => standingKW, energyKWh: (startMs, endMs) => standingKW * ((endMs - startMs) / HOUR_MS) };
        },
      };
      const before = horizonSource(sources({ ...scenario, managedLoad: standing })).readHorizon('battery', config);
      const after = horizonSource(sources({
        ...scenario, managedLoad: new ManagedLoadForecaster({ read: () => ({ kind }) }, { read: () => new Map() }),
      })).readHorizon('battery', config);
      expect(before.kind).toBe('ready');
      expect(after).toStrictEqual(before);
    },
  );

  describe('a 2 kW "Run on solar surplus" pump ranked above the battery', () => {
    // Two weeks of history: the pump ran 2 kWh at 10:00-14:00 on every other day, the sunny ones.
    const pumpHours = Object.fromEntries(Array.from({ length: 14 * 24 }, (_, index) => {
      const startMs = NOW - 14 * 24 * HOUR_MS + index * HOUR_MS;
      const hour = new Date(startMs).getUTCHours();
      return [new Date(startMs).toISOString(), hour >= 10 && hour < 14 && index % 48 < 24 ? 2 : 0];
    }));
    const history = new DeviceHourlyEnergyHistory({
      getState: () => ({ deviceBuckets: { pump: pumpHours } }), getHistoryRevision: () => 0, isHistoryRead: () => true,
    }, () => 'UTC');
    const pumpDemand = (
      solarKWhAt: (hour: number) => number, surplusOnly: ReadonlyMap<string, number>, pumpFirst = true,
    ): number[] => {
      const base = sources();
      const pump = partialDouble<DeviceSurfaces>({ id: 'pump', managed: true, isBatteryOrSolar: false, measuredPowerKw: 0 });
      const result = horizonSource(sources({
        getDevices: () => [...base.getDevices(), pump],
        // Modes order: the pump above the battery, or below it.
        getPrioritiesForDevices: () => ({
          getPriority: (deviceId) => (deviceId === 'pump') === pumpFirst ? 1 : 2,
        }),
        solarScope: {
          mainDevices: () => [{ id: 'pv', deviceClass: 'solarpanel' }],
          allDevices: () => [{ id: 'pv', deviceClass: 'solarpanel' }],
        },
        getSolarForecast: () => ({ forecast: hours => hours.map(hourStartMs => ({
          hourStartMs, generationKwh: solarKWhAt(new Date(hourStartMs).getUTCHours()),
        })) }),
        getPriceTimeline: () => hourlyPrices(16),
        getPlanningCeiling: () => ({ fingerprint: undefined, transitions: () => [], at: () => 10 }),
        managedLoad: new ManagedLoadForecaster(history, { read: () => surplusOnly }),
      })).readHorizon('battery', config);
      if (result.kind !== 'ready') throw new Error('Expected horizon');
      return result.horizon.periods.slice(9, 15).map(period => period.otherManagedDemandKWh);
    };
    const sunny = (hour: number) => (hour >= 10 && hour < 14 ? 4 : 0);
    const cloudy = (hour: number) => (hour >= 10 && hour < 14 ? 0.3 : 0);
    const runsOnSurplus = new Map([['pump', 2]]);

    it('follows the forecast sun: its draw on a sunny day, nothing on a cloudy one', () => {
      // 09:00-14:00. The background takes 0.5 kW of the 4 kW sun, which leaves the pump its 2 kW.
      expect(pumpDemand(sunny, runsOnSurplus)).toEqual([0, 2, 2, 2, 2, 0]);
      expect(pumpDemand(cloudy, runsOnSurplus)).toEqual([0, 0, 0, 0, 0, 0]);
    });

    it('takes what the battery leaves, 0, when ranked below it', () => {
      expect(pumpDemand(sunny, runsOnSurplus, false)).toEqual([0, 0, 0, 0, 0, 0]);
    });

    it('keeps its history mean, whatever the sun, when it does not run only on surplus', () => {
      expect(pumpDemand(sunny, new Map())).toEqual([0, 1, 1, 1, 1, 0]);
      expect(pumpDemand(cloudy, new Map())).toEqual([0, 1, 1, 1, 1, 0]);
    });
  });

  it('keeps the mean at flat prices even with a learned error', () => {
    const result = horizonSource(sources({
      getBackgroundForecast: () => ({ meanKWh: 0.5, positiveErrorKWh: 0.75 }),
    })).readHorizon('battery', config);
    if (result.kind !== 'ready') throw new Error('Expected horizon');
    expect(result.horizon.periods[0].extraBackgroundDemandKWh).toBeUndefined();
  });

  it('allows spare forecast solar to charge the battery while a physical EV step occupies grid room', () => {
    const result = horizonSource(sources({
      solarScope: {
        mainDevices: () => [{ id: 'pv', deviceClass: 'solarpanel' }],
        allDevices: () => [{ id: 'pv', deviceClass: 'solarpanel' }],
      },
      getSolarForecast: () => ({ forecast: hours => hours.map(hourStartMs => ({ hourStartMs, generationKwh: 4 })) }),
      getPriceTimeline: () => ({
        state: 'ready', priceUnit: 'EUR/kWh', hasExportPrice: true,
        lines: { average: 0.2, cheapAtOrBelow: 0.1, expensiveFrom: 0.3 },
        periods: [{ startsAt: new Date(NOW).toISOString(), durationMinutes: 60, importPrice: 0.2, exportPrice: 0.05, level: 'normal' }],
      }),
      getActiveTasks: () => ({ version: 2, plansByDeviceId: { ev: task(0.5) } }),
    })).readHorizon('battery', config);
    if (result.kind !== 'ready') throw new Error('Expected horizon');
    expect(result.horizon.periods[0].otherManagedDemandKWh).toBe(0.5);
    expect(result.horizon.periods[0].maxChargeKW).toBe(1.5);
  });

  it('plans forecast solar without an export price, valuing its export at 0 and never as a quote', () => {
    const solarHome = (exportPrice?: number) => horizonSource(sources({
      solarScope: {
        mainDevices: () => [{ id: 'pv', deviceClass: 'solarpanel' }],
        allDevices: () => [{ id: 'pv', deviceClass: 'solarpanel' }],
      },
      getSolarForecast: () => ({ forecast: hours => hours.map(hourStartMs => ({
        hourStartMs, generationKwh: hourStartMs === NOW ? 4 : 0,
      })) }),
      getPriceTimeline: () => ({
        state: 'ready', priceUnit: 'EUR/kWh', hasExportPrice: exportPrice !== undefined,
        lines: { average: 0.2, cheapAtOrBelow: 0.1, expensiveFrom: 0.3 },
        // The sunny hour comes first; the dark hour after it must not hide its missing quote.
        periods: [0, 1].map(hour => ({
          startsAt: new Date(NOW + hour * HOUR_MS).toISOString(), durationMinutes: 60, importPrice: 0.2, level: 'normal' as const,
          ...(exportPrice === undefined ? {} : { exportPrice }),
        })),
      }),
    })).readHorizon('battery', config);
    const unpriced = solarHome();
    if (unpriced.kind !== 'ready') throw new Error('Expected a plan without an export price');
    expect(unpriced.exportPricing).toBe('unpriced_solar');
    expect(unpriced.horizon.periods.map(period => [period.solarKWh, period.exportPrice])).toEqual([[4, 0], [0, 0]]);
    expect(solarHome(0)).toMatchObject({ kind: 'ready', exportPricing: 'complete' });
  });

  it.each([
    ['background_unavailable', { getBackgroundForecast: () => undefined }],
    ['forecast_unavailable', { solarScope: {
      mainDevices: () => [{ id: 'pv', deviceClass: 'solarpanel' }],
      allDevices: () => [{ id: 'pv', deviceClass: 'solarpanel' }],
    } }],
  ] as const)('waits for %s instead of treating an unavailable read as zero', (reason, overrides) => {
    expect(horizonSource(sources(overrides)).readHorizon('battery', config))
      .toEqual({ kind: 'waiting', reason });
  });

  it('plans on Flow prices, which carry no currency, in the unit the owner saved the plan in', () => {
    const flowPrices = sources({
      getPriceTimeline: () => ({
        state: 'ready', priceUnit: 'price units', hasExportPrice: false,
        lines: { average: 0.2, cheapAtOrBelow: 0.1, expensiveFrom: 0.3 },
        periods: [{ startsAt: new Date(NOW).toISOString(), durationMinutes: 60, importPrice: 0.2, level: 'normal' }],
      }),
    });
    expect(horizonSource(flowPrices).readHorizon('battery', { ...config, priceUnit: 'price units' }))
      .toMatchObject({ kind: 'ready', priceUnit: 'price units' });
    expect(horizonSource(flowPrices).readHorizon('battery', config))
      .toEqual({ kind: 'waiting', reason: 'price_unit_changed' });
  });

  it('requires a review of battery wear when the source price unit changes', () => {
    expect(horizonSource(sources()).readHorizon('battery', { ...config, priceUnit: 'øre/kWh' }))
      .toEqual({ kind: 'waiting', reason: 'price_unit_changed' });
  });
});
