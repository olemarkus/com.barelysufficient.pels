import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManagedLoadForecaster } from '../../lib/loadForecast/managedLoadForecast';
import type { DeviceHourlyEnergyRead, DeviceHourlyEnergySource } from '../../lib/ports/deviceHourlyEnergy';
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

const historyOf = (reads: Record<string, DeviceHourlyEnergyRead>): DeviceHourlyEnergySource => ({
  read: (deviceId) => reads[deviceId] ?? { kind: 'insufficient_history' },
});

describe('managed load forecast', () => {
  let capture: LoggerCapture;
  beforeEach(() => { capture = captureLogger('info'); });
  afterEach(() => { capture.restore(); });

  it('takes a learned local hour for a later hour and the measured draw for the rest of the hour containing now', () => {
    const forecast = new ManagedLoadForecaster(historyOf({ car: carHistory })).read(NOW, [
      device({ id: 'car', measuredPowerKw: 7 }),
      device({ id: 'heater', measuredPowerKw: 1.5 }),
    ], new Map());
    expect(forecast.drawKW(NOW, NEXT_HOUR)).toBe(8.5);
    expect(forecast.energyKWh(NOW, NEXT_HOUR)).toBeCloseTo(8.5 * 40 / 60, 12);
    // A span cut later in the same hour still keeps what is drawing now.
    expect(forecast.drawKW(NEXT_HOUR - HOUR_MS / 4, NEXT_HOUR)).toBe(8.5);
    expect(forecast.drawKW(NEXT_HOUR, NEXT_HOUR + HOUR_MS)).toBe(8.5);
    expect(forecast.drawKW(LATER, LATER + HOUR_MS)).toBe(1.5);
    expect(forecast.energyKWh(LATER, LATER + HOUR_MS / 4)).toBe(0.375);
    // A local hour without enough history of its own keeps the measured draw.
    expect(forecast.drawKW(LATER + 3 * HOUR_MS, LATER + 4 * HOUR_MS)).toBe(8.5);
  });

  it('keeps the measured draw for every span while a device has too little history', () => {
    const forecast = new ManagedLoadForecaster(historyOf({})).read(NOW, [
      device({ id: 'car', measuredPowerKw: 7 }),
    ], new Map());
    expect(forecast.drawKW(LATER, LATER + HOUR_MS)).toBe(7);
    expect(forecast.energyKWh(LATER, LATER + HOUR_MS)).toBe(7);
    expect(capture.findEvent('managed_load_history_unavailable')).toBeUndefined();
  });

  it('keeps the measured draw while the history cannot be read, and logs that once per outage', () => {
    let reads: Record<string, DeviceHourlyEnergyRead> = { car: { kind: 'unavailable' }, heater: { kind: 'unavailable' } };
    const forecaster = new ManagedLoadForecaster({ read: (deviceId) => reads[deviceId] ?? { kind: 'unavailable' } });
    const devices = [device({ id: 'car', measuredPowerKw: 7 }), device({ id: 'heater', measuredPowerKw: 1 })];
    expect(forecaster.read(NOW, devices, new Map()).drawKW(LATER, LATER + HOUR_MS)).toBe(8);
    forecaster.read(NOW, devices, new Map());
    expect(capture.findEvents('managed_load_history_unavailable')).toEqual([
      expect.objectContaining({ devices: 2 }),
    ]);
    reads = { car: carHistory, heater: { kind: 'insufficient_history' } };
    expect(forecaster.read(NOW, devices, new Map()).drawKW(LATER, LATER + HOUR_MS)).toBe(1);
    reads = { car: { kind: 'unavailable' } };
    forecaster.read(NOW, devices, new Map());
    expect(capture.findEvents('managed_load_history_unavailable')).toHaveLength(2);
  });

  it('leaves out storage, generation, unmanaged loads and unmetered loads', () => {
    const learned: DeviceHourlyEnergyRead = { kind: 'learned', hourAt: () => ({ meanKWh: 5, observedHours: 14 }) };
    const forecast = new ManagedLoadForecaster(historyOf({
      battery: learned, unmanaged: learned, unmetered: learned,
    })).read(NOW, [
      device({ id: 'battery', isBatteryOrSolar: true, measuredPowerKw: 3 }),
      device({ id: 'unmanaged', managed: false, measuredPowerKw: 2 }),
      device({ id: 'unmetered' }),
      device({ id: 'heater', measuredPowerKw: 1 }),
    ], new Map());
    expect(forecast.drawKW(NOW, NEXT_HOUR)).toBe(1);
    expect(forecast.drawKW(LATER, LATER + HOUR_MS)).toBe(1);
  });

  describe('a Smart task device', () => {
    // The car's task is due 03:00: its bookings are its draw until then.
    const DEADLINE = Date.parse('2026-10-27T03:00:00Z');
    const devices = [device({ id: 'car', measuredPowerKw: 7 }), device({ id: 'heater', measuredPowerKw: 1.5 })];
    const forecast = () => new ManagedLoadForecaster(historyOf({ car: carHistory }))
      .read(NOW, devices, new Map([['car', DEADLINE]]));

    it('adds nothing before its deadline, also its measured draw in the hour containing now', () => {
      expect(forecast().drawKW(NOW, NEXT_HOUR)).toBe(1.5);
      expect(forecast().energyKWh(NOW, NEXT_HOUR)).toBeCloseTo(1.5 * 40 / 60, 12);
      // The car's history charges at 7 kW from 01:00; before the deadline that is not counted.
      expect(forecast().drawKW(NEXT_HOUR, NEXT_HOUR + HOUR_MS)).toBe(1.5);
      expect(forecast().drawKW(DEADLINE - HOUR_MS / 4, DEADLINE)).toBe(1.5);
    });

    it('takes its learned mean from its deadline on, and its measured draw where no hour is learned', () => {
      expect(forecast().drawKW(DEADLINE, DEADLINE + HOUR_MS)).toBe(8.5);
      expect(forecast().energyKWh(DEADLINE, DEADLINE + HOUR_MS)).toBe(8.5);
      expect(forecast().drawKW(LATER, LATER + HOUR_MS)).toBe(1.5);
      expect(forecast().drawKW(LATER + 3 * HOUR_MS, LATER + 4 * HOUR_MS)).toBe(8.5);
    });

    it('counts only the part of a span after its deadline', () => {
      const deadline = DEADLINE + HOUR_MS / 4;
      const split = new ManagedLoadForecaster(historyOf({ car: carHistory }))
        .read(NOW, devices, new Map([['car', deadline]]));
      // 03:00-04:00 is a learned 7 kWh hour; only 45 minutes of it are after 03:15.
      expect(split.energyKWh(DEADLINE, DEADLINE + HOUR_MS)).toBeCloseTo(1.5 + 7 * 0.75, 12);
      expect(split.drawKW(DEADLINE, DEADLINE + HOUR_MS)).toBeCloseTo(1.5 + 7 * 0.75, 12);
      expect(split.energyKWh(DEADLINE, deadline)).toBe(0.375);
    });

    it('leaves the devices without a task as they were', () => {
      const heaterHistory: DeviceHourlyEnergyRead = { kind: 'learned', hourAt: () => ({ meanKWh: 2, observedHours: 14 }) };
      const history = historyOf({ car: carHistory, heater: heaterHistory });
      const alone = new ManagedLoadForecaster(history).read(NOW, [devices[1]], new Map());
      const beside = new ManagedLoadForecaster(history).read(NOW, devices, new Map([['car', LATER + 6 * HOUR_MS]]));
      for (const startMs of [NOW, NEXT_HOUR, DEADLINE, LATER]) {
        expect(beside.drawKW(startMs, startMs + HOUR_MS / 2)).toBe(alone.drawKW(startMs, startMs + HOUR_MS / 2));
      }
    });
  });
});
