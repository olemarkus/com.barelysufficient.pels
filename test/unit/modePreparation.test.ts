import { describe, expect, it } from 'vitest';
import type { ModePreparationChainLink, ModePreparationRead } from '../../lib/ports/modePreparation';
import { ModePreparationResolver } from '../../lib/thermostat/modePreparation';
import { applySmartPreparationTemperatureHolds } from '../../lib/objectives/deferredObjectives/modePreparationDevices';
import { resolveModePreparationLeadMs } from '../../lib/objectives/deferredObjectives/modePreparationLead';
import type { ModePreparationPlanDevice } from '../../packages/contracts/src/schedules';
import type {
  MeteredPlanInputKind, PlanInputDevice, TemperaturePlanInputKind,
} from '../../packages/planner-types/src/planInputDevice';
import { partialDouble } from '../helpers/partialDouble';
import { resolveFixtureTemperatureSetpoints } from '../helpers/temperatureSetpointsFixture';
import { PriceLevel } from '../../lib/price/priceLevels';

const HOUR_MS = 3_600_000;
const occurrence = { scheduleId: 'morning', mode: 'Home', at: '08:00', atMs: 8 * HOUR_MS };
type MeteredHeater = PlanInputDevice & TemperaturePlanInputKind & MeteredPlanInputKind;
const heater = (id: string, currentTemperature: number) => partialDouble<MeteredHeater>({
  id, name: id, deviceType: 'temperature', currentTemperature, currentTarget: 17,
  control: { managed: true, commandAuthority: true },
  currentDrawKw: 0, expectedPowerKw: 1, planningPowerKw: 1,
  targets: [{ id: 'target_temperature', value: 17, unit: '°C', min: 5, max: 35, step: 0.5 }],
});
const tracker = {
  objectiveProfiles: {
    slow: {
      updatedAtMs: 0, lastSample: { observedAtMs: 0, value: 17 },
      acceptedSamples: 8, rejectedSamples: 0,
      kwhPerUnit: { sampleCount: 8, mean: 0.75, m2: 0, min: 0.75, max: 0.75,
        confidence: 'high' as const, lastUpdatedMs: 0 },
    },
  },
};
const targets = {
  Night: { slow: 17, fast: 17, cooler: 24, lower: 21 },
  Home: { slow: 21, fast: 21, cooler: 20, lower: 17 },
};

const fixture = (modeTargets: Readonly<Record<string, Readonly<Record<string, number>>>> = targets, links?: readonly ModePreparationChainLink[]) => {
  let now = 0;
  let mode = 'Night';
  const tasks = new Set<string>();
  const failedTaskReads = new Set<string>();
  const overrides = new Set<string>();
  const manualHolds = new Set<string>();
  const external = new Set<string>();
  const smartPreparation = new Set<string>();
  let leadScale = 1;
  let read: ModePreparationRead = occurrence;
  let previewDevices: PlanInputDevice[] = [];
  const preparation = new ModePreparationResolver({
    occurrence: () => read,
    ...(links ? { readChain: () => links } : {}),
    readDevice: (id) => previewDevices.find((device) => device.id === id),
    readPreviewDevices: () => previewDevices,
    usesFixedStart: (device) => !smartPreparation.has(device.id),
    nowMs: () => now,
    currentMode: () => mode,
    modeTargets: () => modeTargets,
    thermalDirection: (id) => id === 'cooler' ? 'cooling' : 'heating',
    canSetTemperature: (id) => !external.has(id),
    temporaryTemperatureC: (id) => overrides.has(id) ? 19 : null,
    hasManualTemperatureHold: (id) => manualHolds.has(id),
    smartTaskState: (id) => {
      if (failedTaskReads.has(id)) return 'unavailable';
      return tasks.has(id) ? 'open' : 'none';
    },
    leadMs: (device, fromC, targetC, nowMs) => (
      resolveModePreparationLeadMs(tracker, device, fromC, targetC, nowMs) * leadScale
    ),
  });
  const setpoints = (devices: readonly PlanInputDevice[]) => resolveFixtureTemperatureSetpoints(devices, {
    getOperatingMode: () => mode,
    getModeDeviceTargets: () => modeTargets,
    getPreparedModeTargets: preparation.getPreparedModeTargets,
    getTemporaryTemperatureC: (id) => overrides.has(id) ? 19 : null,
    beginManualTemperaturePlan: () => (id) => manualHolds.has(id)
      ? { targetC: 19, releasesOnPriceLevelChange: false } : undefined,
  });
  return { preparation, setpoints, tasks, failedTaskReads, overrides, manualHolds, external, smartPreparation,
    setPreviewDevices: (devices: PlanInputDevice[]) => { previewDevices = devices; },
    setOccurrence: (next: ModePreparationRead) => { read = next; },
    refineLead: (scale: number) => { leadScale = scale; },
    setRemaining: (hours: number) => { now = occurrence.atMs - hours * HOUR_MS; },
    switchMode: () => { mode = 'Home'; },
  };
};

describe('scheduled mode preparation', () => {
  it('allows a longer fixed lead for a metered heater with a learned duty cycle', () => {
    const slow = heater('slow', 17);
    const nowMs = 2 * HOUR_MS;
    const profiled = {
      objectiveProfiles: {
        slow: {
          ...tracker.objectiveProfiles.slow,
          sustainableHeatingPowerSamples: Array.from({ length: 4 }, (_, index) => ({
            endedAtMs: (index + 1) * HOUR_MS / 2,
            averagePowerKw: 0.55,
          })),
        },
      },
    };
    expect(resolveModePreparationLeadMs(tracker, slow, 17, 19, nowMs)).toBeCloseTo(2 * HOUR_MS);
    expect(resolveModePreparationLeadMs(profiled, slow, 17, 19, nowMs)).toBeCloseTo((1.5 / 0.55 + 0.5) * HOUR_MS);
  });

  it.each(['override', 'manual_temperature_hold'] as const)(
    'shows a live %s ahead of booked and pending Smart preparation until the hold clears',
    (state) => {
      const f = fixture();
      const row = { name: 'Heater', fromC: 17, targetC: 21 };
      const rows: ModePreparationPlanDevice[] = [
        { ...row, deviceId: 'booked', state: 'estimated', startAtMs: 7 * HOUR_MS, atRisk: true },
        { ...row, deviceId: 'running', state: 'preparing' },
        { ...row, deviceId: 'queued', state: 'awaiting_booking' },
      ];
      for (const { deviceId } of rows) {
        f.manualHolds.add(deviceId);
        if (state === 'override') f.overrides.add(deviceId);
      }

      expect(applySmartPreparationTemperatureHolds(rows, f.preparation.readTemperatureHold)).toEqual([
        { ...row, deviceId: 'booked', state },
        { ...row, deviceId: 'running', state },
        { ...row, deviceId: 'queued', state },
      ]);
      f.manualHolds.clear();
      f.overrides.clear();
      expect(applySmartPreparationTemperatureHolds(rows, f.preparation.readTemperatureHold)).toEqual(rows);
    },
  );

  it('keeps fixed-start holds ahead of the user task and remembers it when the hold clears', () => {
    const f = fixture();
    const devices = [heater('slow', 17)];
    f.setPreviewDevices(devices);
    f.setRemaining(1);
    f.setpoints(devices);
    f.tasks.add('slow');
    f.manualHolds.add('slow');
    f.overrides.add('slow');

    expect(f.preparation.preview(occurrence)[0]?.state).toBe('override');
    f.overrides.clear();
    expect(f.preparation.preview(occurrence)[0]?.state).toBe('manual_temperature_hold');
    f.manualHolds.clear();
    expect(f.preparation.preview(occurrence)[0]?.state).toBe('smart_task');
    f.tasks.clear();
    f.failedTaskReads.add('slow');
    expect(f.preparation.preview(occurrence)[0]?.state).toBe('smart_task');
  });

  it('raises only the claimed setpoint, with ordinary price behavior and manual holds outside that claim', () => {
    const target = { ...occurrence, targetC: 21 };
    const base = heater('slow', 17);
    const claimed: MeteredHeater = {
      ...base, modePreparationTemperature: { kind: 'claimed', target },
      goalTemperatureIntent: { source: 'mode_preparation', authority: 'standing', targetC: target.targetC },
    };
    const atRisk: MeteredHeater = {
      ...base, modePreparationTemperature: { kind: 'unclaimed_at_risk', target: { ...target, atRisk: true } },
    };
    const reads = {
      getOperatingMode: () => 'Night',
      getModeDeviceTargets: () => targets,
      getPriceOptimizationEnabled: () => true,
      getCurrentHourPriceLevel: () => PriceLevel.EXPENSIVE,
      getPriceOptimizationSettings: () => ({
        slow: { enabled: true, cheapDelta: 0, expensiveDelta: -1, surplusWilling: false, surplusDelta: 0 },
      }),
    };
    const setpoints = (devices: readonly PlanInputDevice[]) => resolveFixtureTemperatureSetpoints(devices, reads);
    expect(setpoints([claimed]).get('slow')).toMatchObject({ keepC: 21, modePreparation: target });
    expect(setpoints([atRisk]).get('slow')).toMatchObject({ keepC: 16, modePreparation: { atRisk: true } });
    const manual = resolveFixtureTemperatureSetpoints([claimed], {
      ...reads,
      beginManualTemperaturePlan: () => () => ({
        targetC: 19, releasesOnPriceLevelChange: true,
      }),
    }).get('slow');
    expect(manual).toMatchObject({ keepC: 19 });
    expect(manual?.modePreparation).toBeUndefined();
  });

  it('protects fixed preparation from its own price shifts and keeps a stronger ordinary target', () => {
    const f = fixture();
    f.setRemaining(1);
    const unit = heater('slow', 17);
    const withPrice = (level: PriceLevel, cheapDelta: number) => resolveFixtureTemperatureSetpoints([unit], {
      getOperatingMode: () => 'Night',
      getModeDeviceTargets: () => ({ Night: { slow: 17 } }),
      getPreparedModeTargets: f.preparation.getPreparedModeTargets,
      getPriceOptimizationEnabled: () => true,
      getCurrentHourPriceLevel: () => level,
      getPriceOptimizationSettings: () => ({
        slow: { enabled: true, cheapDelta, expensiveDelta: -2, surplusWilling: true, surplusDelta: 1 },
      }),
    }).get('slow');
    expect(withPrice(PriceLevel.EXPENSIVE, 2)).toMatchObject({
      intendedC: 21, keepC: 21, surplusC: 21, keepPriceShift: { kind: 'none' },
    });
    expect(withPrice(PriceLevel.CHEAP, 2)).toMatchObject({ keepC: 21, surplusC: 21 });
    expect(withPrice(PriceLevel.CHEAP, 6)).toMatchObject({ keepC: 23, surplusC: 23 });
  });

  it('leaves a device routed to Smart preparation out of fixed-start targets, preview, and readiness', () => {
    const f = fixture();
    const reading = heater('slow', 21);
    f.setRemaining(1);
    f.setPreviewDevices([reading]);
    f.smartPreparation.add('slow');
    expect(f.setpoints([reading]).get('slow')?.keepC).toBe(17);
    expect(f.preparation.preview(occurrence)).toEqual([]);
    expect(f.preparation.readiness([reading], occurrence)).toEqual({ ready: 0, total: 0 });
  });

  it('starts a later fixed leg before a flat mode change and checks readiness against the original milestone', () => {
    const office = { scheduleId: 'office', mode: 'Office', at: '09:30', atMs: 9.5 * HOUR_MS };
    const f = fixture({
      Night: { slow: 19, fast: 17 },
      Home: { slow: 21, fast: 17 },
      Office: { slow: 23, fast: 21 },
    }, [
      { ...occurrence, occurrenceKey: '2026-05-11|08:00', prepare: true },
      { ...office, occurrenceKey: '2026-05-11|09:30', prepare: true },
    ]);
    f.setRemaining(0.25);
    const { currentDrawKw: _slowDraw, ...slow } = heater('slow', 21);
    const { currentDrawKw: _fastDraw, ...fast } = heater('fast', 17);
    const readings = [slow, fast];
    expect(f.setpoints(readings).get('slow')).toMatchObject({ keepC: 23, modePreparation: { mode: 'Home' } });
    expect(f.setpoints(readings).get('fast')).toMatchObject({ keepC: 21, modePreparation: { mode: 'Office' } });
    expect(f.preparation.readiness(readings, occurrence)).toEqual({ ready: 1, total: 1 });
  });

  it('starts each heater on its own lead and keeps the destination target as rooms warm', () => {
    const f = fixture();
    const devices = [heater('slow', 17), heater('fast', 17), heater('cooler', 24), heater('lower', 21)];
    f.setRemaining(4);
    expect(f.setpoints(devices).get('slow')?.keepC).toBe(17);
    f.setRemaining(3);
    expect(f.setpoints(devices).get('slow')).toMatchObject({
      keepC: 21, modePreparation: { mode: 'Home', at: '08:00' },
    });
    f.refineLead(0.5);
    f.setRemaining(0.5);
    f.setOccurrence('unavailable');
    const duringReadFailure = f.setpoints(devices);
    expect(duringReadFailure.get('slow')?.keepC).toBe(21);
    expect(duringReadFailure.get('fast')?.keepC).toBe(17);
    f.setOccurrence(occurrence);
    f.setRemaining(3);
    expect(f.setpoints([heater('slow', 20.9)]).get('slow')?.keepC).toBe(21);
    expect(f.setpoints(devices).get('fast')?.keepC).toBe(17);

    f.setRemaining(0);
    const readings = [heater('slow', 20.5), heater('fast', 20.4)];
    expect(f.preparation.result(readings, occurrence)).toBe('The device was ready.');
    expect(f.preparation.result(readings, { ...occurrence, scheduleId: 'other' })).toBe('');
    expect(f.setpoints(devices).get('fast')?.keepC).toBe(17);
    expect(f.preparation.readPreparedTemperatureC('slow')).toBeNull();
    expect(f.setpoints(devices).get('cooler')?.keepC).toBe(24);
    expect(f.setpoints(devices).get('lower')?.keepC).toBe(21);
    f.setRemaining(1 / 60);
    expect(f.setpoints(devices).get('fast')?.keepC).toBe(21);
    f.setRemaining(0);
    expect(f.preparation.result(readings, occurrence)).toBe('1 of 2 devices were ready.');
    f.setOccurrence('unavailable');
    f.setRemaining(-2 / 60);
    expect(f.setpoints(devices).get('slow')?.keepC).toBe(17);
    f.setOccurrence(occurrence);
    f.switchMode();
    expect(f.setpoints(devices).get('slow')).toMatchObject({ keepC: 21 });
    expect(f.setpoints(devices).get('slow')?.modePreparation).toBeUndefined();
  });

  it('leaves an open task and a temperature override in charge of their devices', () => {
    const f = fixture();
    f.tasks.add('slow');
    f.overrides.add('fast');
    f.setRemaining(1);
    const devices = [heater('slow', 17), heater('fast', 17)];
    expect(f.setpoints(devices).get('slow')?.keepC).toBe(17);
    expect(f.setpoints(devices).get('fast')?.keepC).toBe(19);
    f.tasks.clear();
    expect(f.setpoints(devices).get('slow')?.keepC).toBe(21);
  });

  it('keeps the last accepted Smart task state for an already preparing heater', () => {
    const f = fixture();
    const devices = [heater('slow', 17), heater('fast', 17)];
    f.setPreviewDevices(devices);
    f.setRemaining(2.5);
    expect(f.setpoints(devices).get('slow')?.keepC).toBe(21);
    f.setRemaining(1);
    f.failedTaskReads.add('slow');
    f.failedTaskReads.add('fast');

    expect(f.setpoints(devices).get('slow')?.keepC).toBe(21);
    expect(f.setpoints(devices).get('fast')?.keepC).toBe(17);
    expect(f.preparation.readPreparedTemperatureC('slow')).toBe(21);
    expect(f.preparation.preview(occurrence).map(({ state }) => state)).toEqual(['preparing', 'unavailable']);

    f.failedTaskReads.delete('slow');
    f.tasks.add('slow');
    expect(f.preparation.preview(occurrence)[0]?.state).toBe('smart_task');
    f.failedTaskReads.add('slow');
    expect(f.setpoints(devices).get('slow')?.keepC).toBe(17);
    expect(f.preparation.readPreparedTemperatureC('slow')).toBeNull();

    f.failedTaskReads.delete('slow');
    f.tasks.delete('slow');
    expect(f.setpoints(devices).get('slow')?.keepC).toBe(21);
    f.failedTaskReads.add('slow');
    f.overrides.add('slow');
    expect(f.setpoints(devices).get('slow')?.keepC).toBe(19);
    expect(f.preparation.preview(occurrence)[0]?.state).toBe('override');
  });

  it('shows estimated starts and current precedence without starting preparation', () => {
    const f = fixture();
    const slow = heater('slow', 17);
    const fast = heater('fast', 17);
    const devices = [slow, fast, heater('cooler', 24), heater('lower', 21)];
    f.setPreviewDevices(devices);
    f.setRemaining(7);
    expect(f.preparation.preview(occurrence)).toEqual([
      { deviceId: 'slow', name: 'slow', fromC: 17, targetC: 21, state: 'estimated', startAtMs: 4.5 * HOUR_MS },
      { deviceId: 'fast', name: 'fast', fromC: 17, targetC: 21, state: 'estimated', startAtMs: 6 * HOUR_MS },
    ]);

    f.setRemaining(1);
    f.tasks.add('fast');
    expect(f.preparation.preview(occurrence).map(({ state }) => state)).toEqual(['waiting_to_start', 'smart_task']);
    expect(f.preparation.result(devices, occurrence)).toBe('');
    f.setpoints(devices);
    expect(f.preparation.preview(occurrence).map(({ state }) => state)).toEqual(['preparing', 'smart_task']);

    f.overrides.add('slow');
    expect(f.preparation.preview(occurrence).map(({ state }) => state)).toEqual(['override', 'smart_task']);
  });

  it('leaves externally controlled temperatures with their owner', () => {
    const f = fixture();
    f.external.add('slow');
    f.setRemaining(1);
    expect(f.setpoints([heater('slow', 17)]).get('slow')?.modePreparation).toBeUndefined();
  });
});
