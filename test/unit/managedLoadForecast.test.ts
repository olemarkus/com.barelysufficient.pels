import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManagedLoadForecaster } from '../../lib/loadForecast/managedLoadForecast';
import type { DeviceHourlyEnergyRead, DeviceHourlyEnergySource } from '../../lib/ports/deviceHourlyEnergy';
import type { SurplusOnlyLoadSource } from '../../lib/ports/managedLoadForecast';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { partialDouble } from '../helpers/partialDouble';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';

const HOUR_MS = 3_600_000;
const NOW = Date.parse('2026-10-27T00:20:00Z');
const NEXT_HOUR = Date.parse('2026-10-27T01:00:00Z');
const LATER = Date.parse('2026-10-27T06:00:00Z');

const device = (fields: Partial<DeviceSurfaces> & { measuredPowerKw?: number }): DeviceSurfaces => (
  partialDouble<DeviceSurfaces>({ managed: true, isBatteryOrSolar: false, ...fields })
);

/** A car that has charged at 7 kW from 01:00 to 04:00 and drawn nothing at 00:00 and 05:00-07:00; other hours unknown. */
const carHistory: DeviceHourlyEnergyRead = {
  kind: 'learned',
  hourAt: (atMs) => {
    const hour = new Date(atMs).getUTCHours();
    if (hour >= 1 && hour < 4) return { meanKWh: 7, observedHours: 14 };
    return hour === 0 || (hour >= 5 && hour < 8) ? { meanKWh: 0, observedHours: 14 } : undefined;
  },
};

const noSurplusOnly: SurplusOnlyLoadSource = { read: () => new Map() };
const noRank = (): readonly string[] => [];

const historyOf = (reads: Record<string, DeviceHourlyEnergyRead>): DeviceHourlyEnergySource => ({
  read: (deviceId) => reads[deviceId] ?? { kind: 'insufficient_history' },
});

describe('managed load forecast', () => {
  let capture: LoggerCapture;
  beforeEach(() => { capture = captureLogger('info'); });
  afterEach(() => { capture.restore(); });

  it('takes a learned local hour for a later hour and the measured draw for the rest of the hour containing now', () => {
    const forecast = new ManagedLoadForecaster(historyOf({ car: carHistory }), noSurplusOnly).read(NOW, [
      device({ id: 'car', measuredPowerKw: 7 }),
      device({ id: 'heater', measuredPowerKw: 1.5 }),
    ], new Map(), noRank);
    expect(forecast.drawKW(NOW, NEXT_HOUR, 0)).toBe(8.5);
    expect(forecast.energyKWh(NOW, NEXT_HOUR, 0)).toBeCloseTo(8.5 * 40 / 60, 12);
    // A span cut later in the same hour still keeps what is drawing now.
    expect(forecast.drawKW(NEXT_HOUR - HOUR_MS / 4, NEXT_HOUR, 0)).toBe(8.5);
    expect(forecast.drawKW(NEXT_HOUR, NEXT_HOUR + HOUR_MS, 0)).toBe(8.5);
    expect(forecast.drawKW(LATER, LATER + HOUR_MS, 0)).toBe(1.5);
    expect(forecast.energyKWh(LATER, LATER + HOUR_MS / 4, 0)).toBe(0.375);
    // A local hour without enough history of its own keeps the measured draw.
    expect(forecast.drawKW(LATER + 3 * HOUR_MS, LATER + 4 * HOUR_MS, 0)).toBe(8.5);
  });

  it('keeps the measured draw for every span while a device has too little history', () => {
    const forecast = new ManagedLoadForecaster(historyOf({}), noSurplusOnly).read(NOW, [
      device({ id: 'car', measuredPowerKw: 7 }),
    ], new Map(), noRank);
    expect(forecast.drawKW(LATER, LATER + HOUR_MS, 0)).toBe(7);
    expect(forecast.energyKWh(LATER, LATER + HOUR_MS, 0)).toBe(7);
    expect(capture.findEvent('managed_load_history_unavailable')).toBeUndefined();
  });

  it('keeps the measured draw while the history cannot be read, and logs that once per outage', () => {
    let reads: Record<string, DeviceHourlyEnergyRead> = { car: { kind: 'unavailable' }, heater: { kind: 'unavailable' } };
    const forecaster = new ManagedLoadForecaster(
      { read: (deviceId) => reads[deviceId] ?? { kind: 'unavailable' } }, noSurplusOnly,
    );
    const devices = [device({ id: 'car', measuredPowerKw: 7 }), device({ id: 'heater', measuredPowerKw: 1 })];
    expect(forecaster.read(NOW, devices, new Map(), noRank).drawKW(LATER, LATER + HOUR_MS, 0)).toBe(8);
    forecaster.read(NOW, devices, new Map(), noRank);
    expect(capture.findEvents('managed_load_history_unavailable')).toEqual([
      expect.objectContaining({ devices: 2 }),
    ]);
    reads = { car: carHistory, heater: { kind: 'insufficient_history' } };
    expect(forecaster.read(NOW, devices, new Map(), noRank).drawKW(LATER, LATER + HOUR_MS, 0)).toBe(1);
    reads = { car: { kind: 'unavailable' } };
    forecaster.read(NOW, devices, new Map(), noRank);
    expect(capture.findEvents('managed_load_history_unavailable')).toHaveLength(2);
  });

  it('leaves out storage, generation, unmanaged loads and unmetered loads', () => {
    const learned: DeviceHourlyEnergyRead = { kind: 'learned', hourAt: () => ({ meanKWh: 5, observedHours: 14 }) };
    const forecast = new ManagedLoadForecaster(historyOf({
      battery: learned, unmanaged: learned, unmetered: learned,
    }), noSurplusOnly).read(NOW, [
      device({ id: 'battery', isBatteryOrSolar: true, measuredPowerKw: 3 }),
      device({ id: 'unmanaged', managed: false, measuredPowerKw: 2 }),
      device({ id: 'unmetered' }),
      device({ id: 'heater', measuredPowerKw: 1 }),
    ], new Map(), noRank);
    expect(forecast.drawKW(NOW, NEXT_HOUR, 0)).toBe(1);
    expect(forecast.drawKW(LATER, LATER + HOUR_MS, 0)).toBe(1);
  });

  describe('a Smart task device', () => {
    // The car's task is due 03:00: its bookings are its draw until then.
    const DEADLINE = Date.parse('2026-10-27T03:00:00Z');
    const devices = [device({ id: 'car', measuredPowerKw: 7 }), device({ id: 'heater', measuredPowerKw: 1.5 })];
    const forecast = () => new ManagedLoadForecaster(historyOf({ car: carHistory }), noSurplusOnly)
      .read(NOW, devices, new Map([['car', DEADLINE]]), noRank);

    it('adds nothing before its deadline, also its measured draw in the hour containing now', () => {
      expect(forecast().drawKW(NOW, NEXT_HOUR, 0)).toBe(1.5);
      expect(forecast().energyKWh(NOW, NEXT_HOUR, 0)).toBeCloseTo(1.5 * 40 / 60, 12);
      // The car's history charges at 7 kW from 01:00; before the deadline that is not counted.
      expect(forecast().drawKW(NEXT_HOUR, NEXT_HOUR + HOUR_MS, 0)).toBe(1.5);
      expect(forecast().drawKW(DEADLINE - HOUR_MS / 4, DEADLINE, 0)).toBe(1.5);
    });

    it('takes its learned mean from its deadline on, and its measured draw where no hour is learned', () => {
      expect(forecast().drawKW(DEADLINE, DEADLINE + HOUR_MS, 0)).toBe(8.5);
      expect(forecast().energyKWh(DEADLINE, DEADLINE + HOUR_MS, 0)).toBe(8.5);
      expect(forecast().drawKW(LATER, LATER + HOUR_MS, 0)).toBe(1.5);
      expect(forecast().drawKW(LATER + 3 * HOUR_MS, LATER + 4 * HOUR_MS, 0)).toBe(8.5);
    });

    it('counts only the part of a span after its deadline', () => {
      const deadline = DEADLINE + HOUR_MS / 4;
      const split = new ManagedLoadForecaster(historyOf({ car: carHistory }), noSurplusOnly)
        .read(NOW, devices, new Map([['car', deadline]]), noRank);
      // 03:00-04:00 is a learned 7 kWh hour; only 45 minutes of it are after 03:15.
      expect(split.energyKWh(DEADLINE, DEADLINE + HOUR_MS, 0)).toBeCloseTo(1.5 + 7 * 0.75, 12);
      expect(split.drawKW(DEADLINE, DEADLINE + HOUR_MS, 0)).toBeCloseTo(1.5 + 7 * 0.75, 12);
      expect(split.energyKWh(DEADLINE, deadline, 0)).toBe(0.375);
    });

    it('leaves the devices without a task as they were', () => {
      const heaterHistory: DeviceHourlyEnergyRead = { kind: 'learned', hourAt: () => ({ meanKWh: 2, observedHours: 14 }) };
      const history = historyOf({ car: carHistory, heater: heaterHistory });
      const alone = new ManagedLoadForecaster(history, noSurplusOnly).read(NOW, [devices[1]], new Map(), noRank);
      const beside = new ManagedLoadForecaster(history, noSurplusOnly)
        .read(NOW, devices, new Map([['car', LATER + 6 * HOUR_MS]]), noRank);
      for (const startMs of [NOW, NEXT_HOUR, DEADLINE, LATER]) {
        expect(beside.drawKW(startMs, startMs + HOUR_MS / 2, 0)).toBe(alone.drawKW(startMs, startMs + HOUR_MS / 2, 0));
      }
    });
  });

  describe('a device that runs only on solar surplus', () => {
    // Its history says 1 kW in every hour; ranked above the battery it follows the sun instead.
    const pumpHistory: DeviceHourlyEnergyRead = { kind: 'learned', hourAt: () => ({ meanKWh: 1, observedHours: 14 }) };
    const history = historyOf({ pump: pumpHistory, dryer: pumpHistory, car: carHistory });
    const heater = device({ id: 'heater', measuredPowerKw: 1.5 });
    const surplusOnly = (loads: Record<string, number>): SurplusOnlyLoadSource => ({
      read: (deviceIds) => new Map(Object.entries(loads).filter(([id]) => deviceIds.has(id))),
    });
    /** The given devices ranked above the top battery, in this Modes order. */
    const rankedAbove = (order: readonly string[]) => (deviceIds: readonly string[]) => (
      order.filter((id) => deviceIds.includes(id))
    );
    const pumpForecast = (order: readonly string[]) => new ManagedLoadForecaster(history, surplusOnly({ pump: 2 }))
      .read(NOW, [heater, device({ id: 'pump', measuredPowerKw: 0.1 })], new Map(), rankedAbove(order));

    it('takes the lesser of its draw and the surplus in a sunny hour when ranked above the battery', () => {
      // 5 kW of solar over the background; the heater's 1.5 kW leaves 3.5 kW.
      expect(pumpForecast(['pump']).drawKW(LATER, LATER + HOUR_MS, 5)).toBe(3.5);
      expect(pumpForecast(['pump']).energyKWh(LATER, LATER + HOUR_MS / 2, 5)).toBe(1.75);
      // 1 kW left after the heater.
      expect(pumpForecast(['pump']).drawKW(LATER, LATER + HOUR_MS, 2.5)).toBe(2.5);
      // The hour containing now keeps what is drawing now.
      expect(pumpForecast(['pump']).drawKW(NOW, NEXT_HOUR, 5)).toBe(1.6);
    });

    it('counts 0 in a cloudy hour, not its history', () => {
      expect(pumpForecast(['pump']).drawKW(LATER, LATER + HOUR_MS, -0.5)).toBe(1.5);
      expect(pumpForecast(['pump']).drawKW(LATER, LATER + HOUR_MS, 1)).toBe(1.5);
    });

    it('counts 0 when ranked below the top battery', () => {
      expect(pumpForecast([]).drawKW(LATER, LATER + HOUR_MS, 5)).toBe(1.5);
    });

    it('shares the surplus with another one above the battery in Modes order', () => {
      const devices = [heater, device({ id: 'pump', measuredPowerKw: 0 }), device({ id: 'dryer', measuredPowerKw: 0 })];
      const forecast = (order: readonly string[], deadlines = new Map<string, number>()) => (
        new ManagedLoadForecaster(history, surplusOnly({ pump: 2, dryer: 3 })).read(NOW, devices, deadlines, rankedAbove(order))
      );
      // 4 kW left after the heater: the dryer's 3 kW and 1 of the pump's 2 kW.
      expect(forecast(['dryer', 'pump']).drawKW(LATER, LATER + HOUR_MS, 5.5)).toBe(5.5);
      expect(forecast(['dryer', 'pump']).drawKW(LATER, LATER + HOUR_MS, 9)).toBe(6.5);
      // The dryer's Smart task ends halfway through the hour, so what it leaves
      // depends on who goes first: 1.5 + 1.5 + 2 ranked first, 1.5 + 2 + 1 after the pump.
      const halfway = new Map([['dryer', LATER + HOUR_MS / 2]]);
      expect(forecast(['dryer', 'pump'], halfway).drawKW(LATER, LATER + HOUR_MS, 5.5)).toBe(5);
      expect(forecast(['pump', 'dryer'], halfway).drawKW(LATER, LATER + HOUR_MS, 5.5)).toBe(4.5);
    });

    it('counts 0 for an EV charger with no car plugged in', () => {
      const forecast = new ManagedLoadForecaster(history, surplusOnly({ car: 0 }))
        .read(NOW, [heater, device({ id: 'car', measuredPowerKw: 0 })], new Map(), rankedAbove(['car']));
      // The car's history charges at 7 kW from 01:00.
      expect(forecast.drawKW(NEXT_HOUR, NEXT_HOUR + HOUR_MS, 10)).toBe(1.5);
    });

    it('leaves a device that is not surplus-only on its history', () => {
      const forecast = new ManagedLoadForecaster(history, surplusOnly({}))
        .read(NOW, [heater, device({ id: 'pump', measuredPowerKw: 0.1 })], new Map(), rankedAbove(['pump']));
      expect(forecast.drawKW(LATER, LATER + HOUR_MS, 5)).toBe(2.5);
      expect(forecast.drawKW(LATER, LATER + HOUR_MS, -1)).toBe(2.5);
    });
  });
});
