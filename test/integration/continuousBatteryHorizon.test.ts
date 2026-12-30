import { taskSourceDefaults } from '../helpers/taskEvaluationDefaults';
import { describe, expect, it } from 'vitest';
import { createContinuousBatteryPlanSource, type ContinuousBatteryHorizonSources } from '../../lib/battery/continuousBatteryHorizon';
import { ManagedLoadForecaster } from '../../lib/loadForecast/managedLoadForecast';
import { DeviceHourlyEnergyHistory } from '../../lib/power/deviceHourlyEnergy';
import type { DeviceHourlyEnergySource } from '../../lib/ports/deviceHourlyEnergy';
import type { EvChargeRead } from '../../lib/ports/evChargeEnergy';
import type { SurplusOnlyLoad, SurplusOnlyLoadSource } from '../../lib/ports/managedLoadForecast';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { BatteryControlOwner, BatteryLeverRead } from '../../lib/ports/batteryControlOwner';
import type { ContinuousBatteryPlanConfig } from '../../packages/contracts/src/continuousBatteryPlan';
import type { ContinuousBatteryHorizonRead } from '../../lib/ports/continuousBatteryPlan';
import type { DeferredObjectiveActivePlanRevisionV1 } from '../../packages/contracts/src/deferredObjectiveActivePlans';
import { actionHours, bindDeviceAuthority, planningGoalKey,
  type DeviceAllocation, type RecordedDevicePlan, type RecordedDevicePlans,
} from '../../lib/objectives/deferredObjectives/deviceCommitment';
import { withTaskAllocationContexts } from '../../lib/objectives/deferredObjectives/priorityAllocation';
import type { DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import { planningCeilingSchedule, resolveScheduledPowerLimits, type ScheduledPowerLimits } from '../../lib/power/heldCapacityLimit';
import { ObjectiveTaskReservationSource } from '../../lib/objectives/deferredObjectives/taskReservationSource';
import { buildObjectiveSignatureForEntry } from '../../lib/objectives/deferredObjectives/activePlanSignature';
import type { ObjectiveDeviceSource } from '../../lib/objectives/types';
import { partialDouble } from '../helpers/partialDouble';
import { getZonedParts } from '../../packages/shared-domain/src/utils/dateUtils';
import { TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import { noDeliveredEnergy, noDeviceExclusion, noStallEvidence } from '../helpers/deferredObjectiveWiringFixtures';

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

const taskPowerLimits: ScheduledPowerLimits = { limitKw: 5, marginKw: 0, periodMinutes: 60, capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' } };

type ScenarioOverrides = Partial<ContinuousBatteryHorizonSources> & {
  getActiveTasks?: () => RecordedDevicePlans;
  /** The forecast's per-device history and the devices that run only on solar surplus. */
  history?: DeviceHourlyEnergySource;
  surplusOnly?: SurplusOnlyLoadSource;
  /** Called on each read of the Smart task reservations. */
  onTaskRead?: () => void;
};

const UTC_DAY_MS = 24 * HOUR_MS;

const sources = ({ history, surplusOnly, onTaskRead, ...overrides }: ScenarioOverrides = {}): ContinuousBatteryHorizonSources => {
  const taskReservations = new ObjectiveTaskReservationSource({
    ...taskSourceDefaults,
    getChargingPhaseEnvelopes: () => new Map(),
    getDeferredObjectiveActivePlans: () => overrides.getActiveTasks?.() ?? { version: 2, plansByDeviceId: {} },
    getCapacitySettings: () => taskPowerLimits,
    getThermalDirection: () => 'heating',
    getPowerTracker: () => ({}),
    evSmartTaskSettings: () => undefined,
    getDeliveredEnergyKWh: noDeliveredEnergy,
    hasObservedTask: () => false,
    getStallClassification: noStallEvidence,
    getPriceOptimizationEnabled: () => true,
    resolveDeviceExclusion: noDeviceExclusion,
    getPrioritiesForDevices: (deviceIds) => ({ getPriority: (deviceId) => deviceIds.indexOf(deviceId) + 1 }),
    state: { allocationRoster: new TaskAllocationRoster(() => new Date(NOW)) },
    readTrustedObjectiveSettings: () => ({
      objectivesByDeviceId: Object.fromEntries(Object.entries(overrides.getActiveTasks?.().plansByDeviceId ?? {})
        .map(([deviceId, plan]) => [deviceId, taskObjective(plan.deadlineAtMs)])),
    }),
  }, () => [], (device: ObjectiveDeviceSource) => device);
  return {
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
    managedLoad: new ManagedLoadForecaster(
      history ?? {
        read: () => ({ kind: 'insufficient_history' }),
        dayStartAt: (atMs) => Math.floor(atMs / UTC_DAY_MS) * UTC_DAY_MS,
        dateKeyAt: (atMs) => new Date(atMs).toISOString().slice(0, 10),
      },
      { read: (nowMs, deviceIds) => { onTaskRead?.(); return taskReservations.read(nowMs, deviceIds); } },
      surplusOnly ?? { read: () => new Map() },
    ),
    solarScope: { mainDevices: () => [], allDevices: () => [] },
    getSolarForecast: () => ({ forecast: () => [] }),
    getBackgroundForecast: () => ({ meanKWh: 0.5, positiveErrorKWh: 0 }),
    ...overrides,
  };
};

const task = (
  plannedKWh: number, startMs = NOW, endMs = NOW + HOUR_MS,
  { deviceId = 'ev', deadlineMs = endMs }: { deviceId?: string; deadlineMs?: number } = {},
): RecordedDevicePlan => {
  const objective = taskObjective(deadlineMs);
  const [quoted] = withTaskAllocationContexts([{
    deviceId, objective, goals: [objective], priority: 1,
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
    hours,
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
        limitKw: 5, marginKw: 0.5, periodMinutes: 15, capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' },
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

  it('reads the Smart task reservations once for the horizons of every battery at an instant', () => {
    let taskReads = 0;
    const base = sources();
    const second = partialDouble<DeviceSurfaces>({
      id: 'battery-2', managed: true, available: true, isBatteryOrSolar: true,
      batteryLevel: { percent: 40, observedAtMs: NOW }, batteryPower: { signedW: 0, observedAtMs: NOW },
    });
    const source = createContinuousBatteryPlanSource(sources({
      getDevices: () => [...base.getDevices(), second],
      getActiveTasks: () => ({ version: 2, plansByDeviceId: { ev: task(0.5, NOW + HOUR_MS / 4, NOW + HOUR_MS / 2) } }),
      onTaskRead: () => { taskReads += 1; },
    }));
    const reads = source.readHorizons(NOW, [{ deviceId: 'battery', config }, { deviceId: 'battery-2', config }]);
    expect([...reads.values()].map(read => read.kind)).toEqual(['ready', 'ready']);
    expect(taskReads).toBe(1);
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
      history,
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
      history,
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

  describe('devices that run only on solar surplus', () => {
    /** Two weeks of hourly history before NOW: `kWhAt(utcHour)` each hour. */
    const hourlyHistory = (kWhAt: (utcHour: number, dayIndex: number) => number) => Object.fromEntries(
      Array.from({ length: 14 * 24 }, (_, index) => {
        const startMs = NOW - 14 * 24 * HOUR_MS + index * HOUR_MS;
        return [new Date(startMs).toISOString(), kWhAt(new Date(startMs).getUTCHours(), Math.floor(index / 24))];
      }),
    );
    const historyOf = (
      deviceBuckets: Record<string, Record<string, number>>, timeZone = 'UTC',
    ) => new DeviceHourlyEnergyHistory({
      getState: () => ({ deviceBuckets }), getHistoryRevision: () => 0, isHistoryRead: () => true,
    }, () => timeZone);
    const surplusOnlyOf = (loads: Record<string, SurplusOnlyLoad>): SurplusOnlyLoadSource => ({
      read: (deviceIds) => new Map(Object.entries(loads).filter(([id]) => deviceIds.has(id))),
    });
    const dailyHistory = (drawKW: number): SurplusOnlyLoad => ({ kind: 'daily_history', drawKW });
    const load = (id: string, measuredPowerKw = 0) => partialDouble<DeviceSurfaces>({
      id, managed: true, isBatteryOrSolar: false, measuredPowerKw,
    });
    const sunny = (hour: number) => (hour >= 10 && hour < 14 ? 4 : 0);
    const cloudy = (hour: number) => (hour >= 10 && hour < 14 ? 0.3 : 0);
    /** The horizon's periods, keyed by UTC day and hour, from NOW over `hours` hourly prices. */
    const solarScenario = (
      solarKWhAt: (hour: number) => number, overrides: ScenarioOverrides, hours = 16,
    ): ScenarioOverrides => ({
      solarScope: {
        mainDevices: () => [{ id: 'pv', deviceClass: 'solarpanel' }],
        allDevices: () => [{ id: 'pv', deviceClass: 'solarpanel' }],
      },
      getSolarForecast: () => ({ forecast: starts => starts.map(hourStartMs => ({
        hourStartMs, generationKwh: solarKWhAt(new Date(hourStartMs).getUTCHours()),
      })) }),
      getPriceTimeline: () => hourlyPrices(hours),
      getPlanningCeiling: () => ({ fingerprint: undefined, transitions: () => [], at: () => 10 }),
      ...overrides,
    });
    const periodsOf = (scenario: ScenarioOverrides) => {
      const result = horizonSource(sources(scenario)).readHorizon('battery', config);
      if (result.kind !== 'ready') throw new Error('Expected horizon');
      return result.horizon.periods;
    };
    const demandAt = (scenario: ScenarioOverrides, fromHour: number, toHour: number) => (
      periodsOf(scenario).slice(fromHour, toHour).map(period => period.otherManagedDemandKWh)
    );

    describe('a 2 kW "Run on solar surplus" pump ranked above the battery', () => {
      // The pump ran 2 kWh at 10:00-14:00 on every other day, the sunny ones: 4 kWh a day on average.
      const history = historyOf({ pump: hourlyHistory((hour, day) => (hour >= 10 && hour < 14 && day % 2 === 0 ? 2 : 0)) });
      const pumpDemand = (
        solarKWhAt: (hour: number) => number, loads: Record<string, SurplusOnlyLoad>, pumpFirst = true,
        pumpHistory: DeviceHourlyEnergySource = history,
      ): number[] => {
        const base = sources();
        return demandAt(solarScenario(solarKWhAt, {
          getDevices: () => [...base.getDevices(), load('pump')],
          // Modes order: the pump above the battery, or below it.
          getPrioritiesForDevices: () => ({ getPriority: (deviceId) => (deviceId === 'pump') === pumpFirst ? 1 : 2 }),
          history: pumpHistory,
          surplusOnly: surplusOnlyOf(loads),
        }), 9, 15);
      };
      const runsOnSurplus = { pump: dailyHistory(2) };

      it('takes its daily energy from the first sunny hour on, and nothing on a cloudy day', () => {
        // 09:00-14:00. The background takes 0.5 kW of the 4 kW sun, which leaves the pump its 2 kW
        // until its 4 kWh day is spent.
        expect(pumpDemand(sunny, runsOnSurplus)).toEqual([0, 2, 2, 0, 0, 0]);
        expect(pumpDemand(cloudy, runsOnSurplus)).toEqual([0, 0, 0, 0, 0, 0]);
      });

      it('takes its draw in every sunny hour while its history has no learned day', () => {
        expect(pumpDemand(sunny, runsOnSurplus, true, historyOf({}))).toEqual([0, 2, 2, 2, 2, 0]);
      });

      it('takes what the battery leaves, 0, when ranked below it', () => {
        expect(pumpDemand(sunny, runsOnSurplus, false)).toEqual([0, 0, 0, 0, 0, 0]);
      });

      it('keeps its history mean, whatever the sun, when it does not run only on surplus', () => {
        expect(pumpDemand(sunny, {})).toEqual([0, 1, 1, 1, 1, 0]);
        expect(pumpDemand(cloudy, {})).toEqual([0, 1, 1, 1, 1, 0]);
      });
    });

    it('starts a water heater on a new daily budget at each local midnight', () => {
      // The heater drew 1.5 kWh at 11:00 and 12:00 each day: 3 kWh a day. Two sunny days ahead.
      const base = sources();
      const periods = periodsOf(solarScenario(sunny, {
        getDevices: () => [...base.getDevices(), load('heater')],
        getPrioritiesForDevices: () => ({ getPriority: (deviceId) => (deviceId === 'heater' ? 1 : 2) }),
        history: historyOf({ heater: hourlyHistory((hour) => (hour === 11 || hour === 12 ? 1.5 : 0)) }),
        surplusOnly: surplusOnlyOf({ heater: dailyHistory(2) }),
      }, 40));
      const demand = periods.map(period => period.otherManagedDemandKWh);
      // 10:00 and 11:00 today and tomorrow: 2 kWh, then the last 1 kWh of the day, then nothing.
      expect(demand.slice(9, 15)).toEqual([0, 2, 1, 0, 0, 0]);
      expect(demand.slice(33, 39)).toEqual([0, 2, 1, 0, 0, 0]);
    });

    it('takes only what a Smart task booking leaves of a sunny hour, never grid import', () => {
      // 4 kW of sun at 10:00 less 0.5 kW of background; the car's task books 2.5 kWh of it.
      const base = sources();
      const periods = periodsOf(solarScenario(sunny, {
        getDevices: () => [...base.getDevices(), load('pump')],
        getPrioritiesForDevices: () => ({ getPriority: (deviceId) => (deviceId === 'pump' ? 1 : 2) }),
        getActiveTasks: () => ({ version: 2, plansByDeviceId: {
          ev: task(2.5, NOW + 10 * HOUR_MS, NOW + 11 * HOUR_MS, { deadlineMs: NOW + 12 * HOUR_MS }),
        } }),
        history: historyOf({}),
        surplusOnly: surplusOnlyOf({ pump: dailyHistory(2) }),
      }));
      const tenOClock = periods[10];
      // The pump takes the 1 kW left, not its 2 kW: demand stays within the hour's solar.
      expect(tenOClock?.otherManagedDemandKWh).toBe(3.5);
      expect(tenOClock?.householdDemandKWh).toBe(0.5);
      expect(tenOClock?.solarKWh).toBe(4);
      expect(periods[11]?.otherManagedDemandKWh).toBe(2);
    });

    describe('an EV charger on solar surplus', () => {
      const charger = (charge: EvChargeRead, drawKW = 3) => {
        const base = sources();
        let reads = 0;
        const demand = demandAt(solarScenario(sunny, {
          getDevices: () => [...base.getDevices(), load('charger')],
          getPrioritiesForDevices: () => ({ getPriority: (deviceId) => (deviceId === 'charger' ? 1 : 2) }),
          // The charger's history has it charging 3 kWh at every sunny hour: 12 kWh a day.
          history: historyOf({ charger: hourlyHistory((hour) => (hour >= 10 && hour < 14 ? 3 : 0)) }),
          surplusOnly: surplusOnlyOf({
            charger: { kind: 'car', drawKW, charge: { read: () => { reads += 1; return charge; } } },
          }),
        }), 9, 15);
        return { demand, reads };
      };

      it('charges the car to its stop once over the horizon', () => {
        // The objective owner sizes 5 kWh from the car's level to its stop.
        expect(charger({ kind: 'toward_stop', energyKWh: 5 })).toEqual({ demand: [0, 3, 2, 0, 0, 0], reads: 1 });
      });

      it('falls back to its daily history without a known stop', () => {
        expect(charger({ kind: 'no_stop' }).demand).toEqual([0, 3, 3, 3, 3, 0]);
      });

      it('takes nothing with no car plugged in', () => {
        const base = sources();
        expect(demandAt(solarScenario(sunny, {
          getDevices: () => [...base.getDevices(), load('charger')],
          getPrioritiesForDevices: () => ({ getPriority: (deviceId) => (deviceId === 'charger' ? 1 : 2) }),
          history: historyOf({}),
          surplusOnly: surplusOnlyOf({ charger: dailyHistory(0) }),
        }), 9, 15)).toEqual([0, 0, 0, 0, 0, 0]);
      });
    });

    it('shares quarter-hour spans in Modes order, each taker within its budget and from its deadline on', () => {
      // 15-minute prices. The dryer's Smart task books 1 kWh at 10:00-10:30 and is due 10:40, which
      // cuts its quarter; the dryer has no learned day. The pump drew 1 kWh at 10:00 and 11:00: a 2 kWh day.
      const base = sources();
      const quarterPrices = (): ReturnType<ContinuousBatteryHorizonSources['getPriceTimeline']> => ({
        state: 'ready', priceUnit: 'EUR/kWh', hasExportPrice: false,
        lines: { average: 0.2, cheapAtOrBelow: 0.1, expensiveFrom: 0.3 },
        periods: Array.from({ length: 14 * 4 }, (_, quarter) => ({
          startsAt: new Date(NOW + quarter * HOUR_MS / 4).toISOString(), durationMinutes: 15, importPrice: 0.2,
          level: 'normal' as const,
        })),
      });
      const quarters = (order: readonly string[]) => {
        const periods = periodsOf(solarScenario(sunny, {
          getDevices: () => [...base.getDevices(), load('dryer'), load('pump')],
          getPrioritiesForDevices: () => ({ getPriority: (deviceId) => [...order, 'battery'].indexOf(deviceId) }),
          getPriceTimeline: quarterPrices,
          getActiveTasks: () => ({ version: 2, plansByDeviceId: {
            dryer: task(1, NOW + 10 * HOUR_MS, NOW + 10.5 * HOUR_MS, {
              deviceId: 'dryer', deadlineMs: NOW + 10 * HOUR_MS + 40 * 60_000,
            }),
          } }),
          history: historyOf({ pump: hourlyHistory((hour) => (hour === 10 || hour === 11 ? 1 : 0)) }),
          surplusOnly: surplusOnlyOf({ dryer: dailyHistory(3), pump: dailyHistory(2) }),
        }));
        // Each quarter is the sum of its periods.
        return Array.from({ length: 6 }, (_, quarter) => {
          const startMs = NOW + 10 * HOUR_MS + quarter * HOUR_MS / 4;
          return Number(periods.filter(period => period.startsAtMs >= startMs && period.startsAtMs < startMs + HOUR_MS / 4)
            .reduce((total, period) => total + period.otherManagedDemandKWh, 0).toFixed(9));
        });
      };
      // 3.5 kW of sun over the background. Until 10:30 the booking takes 2 kW of it and the pump 1.5 kW;
      // until 10:40 the pump takes 2 kW. From 10:40 both take, 3.5 kW between them, until the pump's day is spent.
      // The dryer first: it takes 3 kW and the pump the 0.5 kW left, so the pump lasts past 11:30.
      expect(quarters(['dryer', 'pump'])).toEqual([0.875, 0.875, 0.625, 0.875, 0.875, 0.875]);
      // The pump first: it takes 2 kW and spends its day by 11:15; then the dryer takes its 3 kW alone.
      expect(quarters(['pump', 'dryer'])).toEqual([0.875, 0.875, 0.625, 0.875, 0.875, 0.75]);
    });

    it('resets a daily budget at each local midnight, also on a day of 25 hours', () => {
      // Oslo, the Sunday summer time ends: local midnight is 22:00 UTC before it and 23:00 UTC after.
      const now = Date.parse('2026-10-25T08:00:00Z');
      const localHour = (atMs: number) => getZonedParts(new Date(atMs), 'Europe/Oslo').hour;
      // The pump draws 1 kWh at 01:00 and at 12:00 local time: a 2 kWh day. It drew today's 01:00 kWh
      // at 23:00 UTC yesterday, so today has 1 kWh left; a UTC day would still have 2.
      const pumpHours = Object.fromEntries(Array.from({ length: 14 * 24 }, (_, index) => {
        const startMs = now - 14 * 24 * HOUR_MS + index * HOUR_MS;
        return [new Date(startMs).toISOString(), localHour(startMs) === 1 || localHour(startMs) === 12 ? 1 : 0];
      }));
      // Sun from 09:00 to 13:00 UTC both days, and at 22:00 UTC: still the 25th in Oslo.
      const sunAt = (hourStartMs: number) => (
        [9, 10, 11, 12].includes(new Date(hourStartMs).getUTCHours())
          || hourStartMs === Date.parse('2026-10-25T22:00:00Z') ? 4 : 0
      );
      const base = sources();
      const periods = periodsOf({
        ...solarScenario(() => 0, {
          getNowMs: () => now,
          getDevices: () => [...base.getDevices(), load('pump')],
          getPrioritiesForDevices: () => ({ getPriority: (deviceId) => (deviceId === 'pump' ? 1 : 2) }),
          history: historyOf({ pump: pumpHours }, 'Europe/Oslo'),
          surplusOnly: surplusOnlyOf({ pump: dailyHistory(2) }),
        }),
        getSolarForecast: () => ({ forecast: starts => starts.map(hourStartMs => ({
          hourStartMs, generationKwh: sunAt(hourStartMs),
        })) }),
        getPriceTimeline: () => ({
          state: 'ready', priceUnit: 'EUR/kWh', hasExportPrice: false,
          lines: { average: 0.2, cheapAtOrBelow: 0.1, expensiveFrom: 0.3 },
          periods: Array.from({ length: 30 }, (_, hour) => ({
            startsAt: new Date(now + hour * HOUR_MS).toISOString(), durationMinutes: 60, importPrice: 0.2,
            level: 'normal' as const,
          })),
        }),
      });
      const demandFrom = (startsAt: string, hours: number) => {
        const index = periods.findIndex(period => period.startsAtMs === Date.parse(startsAt));
        return periods.slice(index, index + hours).map(period => period.otherManagedDemandKWh);
      };
      expect(demandFrom('2026-10-25T09:00:00Z', 4)).toEqual([1, 0, 0, 0]);
      expect(demandFrom('2026-10-25T22:00:00Z', 1)).toEqual([0]);
      expect(demandFrom('2026-10-26T09:00:00Z', 4)).toEqual([2, 0, 0, 0]);
    });

    it('starts both of two competing takers on new budgets at midnight', () => {
      // The pump (2 kW, a 2 kWh day) ranks above the heater (3 kW, a 3 kWh day). Synthetic sun from
      // 22:00 to 02:00 UTC leaves 3.5 kW over the background.
      const sunFrom = Date.parse('2026-10-27T22:00:00Z');
      const base = sources();
      const periods = periodsOf({
        ...solarScenario(() => 0, {
          getDevices: () => [...base.getDevices(), load('pump'), load('heater')],
          getPrioritiesForDevices: () => ({ getPriority: (deviceId) => ['pump', 'heater', 'battery'].indexOf(deviceId) }),
          history: historyOf({
            pump: hourlyHistory((hour) => (hour === 5 || hour === 6 ? 1 : 0)),
            heater: hourlyHistory((hour) => (hour === 5 || hour === 6 ? 1.5 : 0)),
          }),
          surplusOnly: surplusOnlyOf({ pump: dailyHistory(2), heater: dailyHistory(3) }),
        }, 27),
        getSolarForecast: () => ({ forecast: starts => starts.map(hourStartMs => ({
          hourStartMs, generationKwh: hourStartMs >= sunFrom && hourStartMs < sunFrom + 4 * HOUR_MS ? 4 : 0,
        })) }),
      });
      // 22:00: the pump its 2 kWh, the heater the 1.5 left. 23:00: the heater the rest of its day.
      // Midnight starts both again.
      expect(periods.slice(22, 26).map(period => period.otherManagedDemandKWh)).toEqual([3.5, 1.5, 3.5, 1.5]);
    });

    it('counts a taker ranked between two batteries as below the top one', () => {
      const base = sources();
      const second = partialDouble<DeviceSurfaces>({
        id: 'battery-2', managed: true, available: true, isBatteryOrSolar: true,
        batteryLevel: { percent: 40, observedAtMs: NOW }, batteryPower: { signedW: 0, observedAtMs: NOW },
      });
      const order = (ranks: Record<string, number>) => {
        const source = createContinuousBatteryPlanSource(sources(solarScenario(sunny, {
          getDevices: () => [...base.getDevices(), second, load('pump')],
          getPrioritiesForDevices: () => ({ getPriority: (deviceId) => ranks[deviceId] ?? 9 }),
          history: historyOf({}),
          surplusOnly: surplusOnlyOf({ pump: dailyHistory(2) }),
        })));
        const read = source.readHorizons(NOW, [
          { deviceId: 'battery', config }, { deviceId: 'battery-2', config },
        ]).get('battery-2');
        if (read?.kind !== 'ready') throw new Error('Expected horizon');
        return read.horizon.periods.slice(10, 12).map(period => period.otherManagedDemandKWh);
      };
      expect(order({ pump: 1, battery: 2, 'battery-2': 3 })).toEqual([2, 2]);
      expect(order({ battery: 1, pump: 2, 'battery-2': 3 })).toEqual([0, 0]);
    });
  });

  describe('pinned outputs for homes without surplus takers', () => {
    // Two weeks of history: load0 drew 1.2 kWh at 02:00 and 03:00 and nothing otherwise.
    const loadHours = Object.fromEntries(Array.from({ length: 14 * 24 }, (_, index) => {
      const startMs = NOW - 14 * 24 * HOUR_MS + index * HOUR_MS;
      const hour = new Date(startMs).getUTCHours();
      return [new Date(startMs).toISOString(), hour === 2 || hour === 3 ? 1.2 : 0];
    }));
    const pinnedHistory = new DeviceHourlyEnergyHistory({
      getState: () => ({ deviceBuckets: { load0: loadHours } }), getHistoryRevision: () => 0, isHistoryRead: () => true,
    }, () => 'UTC');
    const pinned = (ceiling: boolean, history: DeviceHourlyEnergySource) => {
      const base = sources();
      const devices = [...base.getDevices(), ...[0.7, 1.3, 2.9].map((measuredPowerKw, index) => (
        partialDouble<DeviceSurfaces>({ id: `load${index}`, managed: true, isBatteryOrSolar: false, measuredPowerKw })
      ))];
      const result = horizonSource(sources({
        getNowMs: () => NOW + HOUR_MS / 3,
        getDevices: () => devices,
        solarScope: {
          mainDevices: () => [{ id: 'pv', deviceClass: 'solarpanel' }],
          allDevices: () => [{ id: 'pv', deviceClass: 'solarpanel' }],
        },
        getSolarForecast: () => ({ forecast: hours => hours.map(hourStartMs => ({
          hourStartMs, generationKwh: [0, 1.5, 2, 4, 0][(hourStartMs - NOW) / HOUR_MS] ?? 0,
        })) }),
        getPriceTimeline: () => ({
          state: 'ready', priceUnit: 'EUR/kWh', hasExportPrice: false,
          lines: { average: 0.35, cheapAtOrBelow: 0.2, expensiveFrom: 0.6 },
          periods: [
            { startsAt: new Date(NOW).toISOString(), durationMinutes: 90, importPrice: 0.2, level: 'cheap' },
            { startsAt: new Date(NOW + 1.5 * HOUR_MS).toISOString(), durationMinutes: 45, importPrice: 0.6, level: 'expensive' },
            ...[0.3, 0.1, 0.25].map((importPrice, index) => ({
              startsAt: new Date(NOW + 2.25 * HOUR_MS + index * HOUR_MS).toISOString(), durationMinutes: 60,
              importPrice, level: 'normal' as const,
            })),
          ],
        }),
        getActiveTasks: () => ({ version: 2, plansByDeviceId: { ev: task(0.25, NOW + 1.75 * HOUR_MS, NOW + 2 * HOUR_MS) } }),
        getPlanningCeiling: () => (ceiling ? {
          fingerprint: undefined,
          transitions: (startMs, endMs) => [NOW + 3 * HOUR_MS].filter(atMs => atMs > startMs && atMs < endMs),
          at: (atMs) => (atMs < NOW + 3 * HOUR_MS ? 7.3 : 9),
        } : { fingerprint: undefined, transitions: () => [], at: () => null }),
        getBackgroundForecast: (hourStartMs) => ({ meanKWh: hourStartMs === NOW + 2 * HOUR_MS ? 1.1 : 0.45, positiveErrorKWh: 0.3 }),
        history,
      })).readHorizon('battery', config);
      if (result.kind !== 'ready') throw new Error('Expected horizon');
      return result.horizon.periods;
    };

    // What the horizon planned before the forecast owned the bookings, read off it then.
    const expected = {
      ceiling: [
        { startsAtMs: 1793060400000, durationMs: 2400000, importPrice: 0.2, exportPrice: 0, householdDemandKWh: 0.3, otherManagedDemandKWh: 3.2666666666666666, solarKWh: 0, gridImportLimitKW: 7.3, maxChargeKW: 1.9499999999999993, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793062800000, durationMs: 1800000, importPrice: 0.2, exportPrice: 0, householdDemandKWh: 0.225, otherManagedDemandKWh: 2.1, solarKWh: 0.75, gridImportLimitKW: 7.3, maxChargeKW: 4.150000000000001, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793064600000, durationMs: 900000, importPrice: 0.6, exportPrice: 0, householdDemandKWh: 0.1125, extraBackgroundDemandKWh: 0.075, otherManagedDemandKWh: 1.05, solarKWh: 0.375, gridImportLimitKW: 7.3, maxChargeKW: 4.150000000000001, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793065500000, durationMs: 900000, importPrice: 0.6, exportPrice: 0, householdDemandKWh: 0.1125, otherManagedDemandKWh: 1.3, solarKWh: 0.375, gridImportLimitKW: 7.3, maxChargeKW: 0, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793066400000, durationMs: 900000, importPrice: 0.6, exportPrice: 0, householdDemandKWh: 0.275, extraBackgroundDemandKWh: 0.075, otherManagedDemandKWh: 1.35, solarKWh: 0.5, gridImportLimitKW: 7.3, maxChargeKW: 2.8000000000000007, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793067300000, durationMs: 2700000, importPrice: 0.3, exportPrice: 0, householdDemandKWh: 0.8250000000000001, extraBackgroundDemandKWh: 0.22499999999999998, otherManagedDemandKWh: 4.050000000000001, solarKWh: 1.5, gridImportLimitKW: 7.3, maxChargeKW: 2.8000000000000007, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793070000000, durationMs: 900000, importPrice: 0.3, exportPrice: 0, householdDemandKWh: 0.1125, extraBackgroundDemandKWh: 0.075, otherManagedDemandKWh: 1.35, solarKWh: 1, gridImportLimitKW: 9, maxChargeKW: 7.15, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793070900000, durationMs: 2700000, importPrice: 0.1, exportPrice: 0, householdDemandKWh: 0.3375, otherManagedDemandKWh: 4.050000000000001, solarKWh: 3, gridImportLimitKW: 9, maxChargeKW: 7.15, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793073600000, durationMs: 900000, importPrice: 0.1, exportPrice: 0, householdDemandKWh: 0.1125, otherManagedDemandKWh: 1.05, solarKWh: 0, gridImportLimitKW: 9, maxChargeKW: 4.3500000000000005, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793074500000, durationMs: 2700000, importPrice: 0.25, exportPrice: 0, householdDemandKWh: 0.3375, otherManagedDemandKWh: 3.1500000000000004, solarKWh: 0, gridImportLimitKW: 9, maxChargeKW: 4.3500000000000005, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793077200000, durationMs: 900000, importPrice: 0.25, exportPrice: 0, householdDemandKWh: 0.1125, otherManagedDemandKWh: 1.05, solarKWh: 0, gridImportLimitKW: 9, maxChargeKW: 4.3500000000000005, otherStorageKWh: 0, laterSupplyKW: 0 },
      ],
      noCeiling: [
        { startsAtMs: 1793060400000, durationMs: 2400000, importPrice: 0.2, exportPrice: 0, householdDemandKWh: 0.3, otherManagedDemandKWh: 3.2666666666666666, solarKWh: 0, gridImportLimitKW: 7.8500000000000005, maxChargeKW: 2.5, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793062800000, durationMs: 1800000, importPrice: 0.2, exportPrice: 0, householdDemandKWh: 0.225, otherManagedDemandKWh: 2.1, solarKWh: 0.75, gridImportLimitKW: 7.15, maxChargeKW: 2.5, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793064600000, durationMs: 900000, importPrice: 0.6, exportPrice: 0, householdDemandKWh: 0.1125, extraBackgroundDemandKWh: 0.075, otherManagedDemandKWh: 1.05, solarKWh: 0.375, gridImportLimitKW: 7.15, maxChargeKW: 2.5, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793065500000, durationMs: 900000, importPrice: 0.6, exportPrice: 0, householdDemandKWh: 0.1125, extraBackgroundDemandKWh: 0.075, otherManagedDemandKWh: 1.3, solarKWh: 0.375, gridImportLimitKW: 8.15, maxChargeKW: 2.5, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793066400000, durationMs: 900000, importPrice: 0.6, exportPrice: 0, householdDemandKWh: 0.275, extraBackgroundDemandKWh: 0.075, otherManagedDemandKWh: 1.35, solarKWh: 0.5, gridImportLimitKW: 9, maxChargeKW: 2.5, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793067300000, durationMs: 2700000, importPrice: 0.3, exportPrice: 0, householdDemandKWh: 0.8250000000000001, extraBackgroundDemandKWh: 0.22499999999999998, otherManagedDemandKWh: 4.050000000000001, solarKWh: 1.5, gridImportLimitKW: 9.000000000000002, maxChargeKW: 2.5, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793070000000, durationMs: 900000, importPrice: 0.3, exportPrice: 0, householdDemandKWh: 0.1125, extraBackgroundDemandKWh: 0.075, otherManagedDemandKWh: 1.35, solarKWh: 1, gridImportLimitKW: 8.350000000000001, maxChargeKW: 2.5, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793070900000, durationMs: 2700000, importPrice: 0.1, exportPrice: 0, householdDemandKWh: 0.3375, otherManagedDemandKWh: 4.050000000000001, solarKWh: 3, gridImportLimitKW: 8.350000000000001, maxChargeKW: 2.5, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793073600000, durationMs: 900000, importPrice: 0.1, exportPrice: 0, householdDemandKWh: 0.1125, otherManagedDemandKWh: 1.05, solarKWh: 0, gridImportLimitKW: 7.15, maxChargeKW: 2.5, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793074500000, durationMs: 2700000, importPrice: 0.25, exportPrice: 0, householdDemandKWh: 0.3375, otherManagedDemandKWh: 3.1500000000000004, solarKWh: 0, gridImportLimitKW: 7.15, maxChargeKW: 2.5, otherStorageKWh: 0, laterSupplyKW: 0 },
        { startsAtMs: 1793077200000, durationMs: 900000, importPrice: 0.25, exportPrice: 0, householdDemandKWh: 0.1125, otherManagedDemandKWh: 1.05, solarKWh: 0, gridImportLimitKW: 7.15, maxChargeKW: 2.5, otherStorageKWh: 0, laterSupplyKW: 0 },
      ],
    };
    const unreadable: DeviceHourlyEnergySource = {
      read: (deviceId, nowMs) => (deviceId === 'load0' ? pinnedHistory.read(deviceId, nowMs) : { kind: 'unavailable' }),
      dayStartAt: (atMs) => pinnedHistory.dayStartAt(atMs),
      dateKeyAt: (atMs) => pinnedHistory.dateKeyAt(atMs),
    };

    it.each([
      ['a planning ceiling', true, pinnedHistory], ['no planning ceiling', false, pinnedHistory],
      ['unreadable history', true, unreadable],
    ] as const)('plans as before with %s', (_name, ceiling, history) => {
      expect(pinned(ceiling, history)).toEqual(ceiling ? expected.ceiling : expected.noCeiling);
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
