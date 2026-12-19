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
    ], new Set());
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
    ], new Set());
    expect(forecast.drawKW(LATER, LATER + HOUR_MS)).toBe(7);
    expect(forecast.energyKWh(LATER, LATER + HOUR_MS)).toBe(7);
    expect(capture.findEvent('managed_load_history_unavailable')).toBeUndefined();
  });

  it('keeps the measured draw while the history cannot be read, and logs that once per outage', () => {
    let reads: Record<string, DeviceHourlyEnergyRead> = { car: { kind: 'unavailable' }, heater: { kind: 'unavailable' } };
    const forecaster = new ManagedLoadForecaster({ read: (deviceId) => reads[deviceId] ?? { kind: 'unavailable' } });
    const devices = [device({ id: 'car', measuredPowerKw: 7 }), device({ id: 'heater', measuredPowerKw: 1 })];
    expect(forecaster.read(NOW, devices, new Set()).drawKW(LATER, LATER + HOUR_MS)).toBe(8);
    forecaster.read(NOW, devices, new Set());
    expect(capture.findEvents('managed_load_history_unavailable')).toEqual([
      expect.objectContaining({ devices: 2 }),
    ]);
    reads = { car: carHistory, heater: { kind: 'insufficient_history' } };
    expect(forecaster.read(NOW, devices, new Set()).drawKW(LATER, LATER + HOUR_MS)).toBe(1);
    reads = { car: { kind: 'unavailable' } };
    forecaster.read(NOW, devices, new Set());
    expect(capture.findEvents('managed_load_history_unavailable')).toHaveLength(2);
  });

  it('leaves out storage, generation, unmanaged loads, Smart task devices and unmetered loads', () => {
    const learned: DeviceHourlyEnergyRead = { kind: 'learned', hourAt: () => ({ meanKWh: 5, observedHours: 14 }) };
    const forecast = new ManagedLoadForecaster(historyOf({
      battery: learned, unmanaged: learned, task: learned, unmetered: learned,
    })).read(NOW, [
      device({ id: 'battery', isBatteryOrSolar: true, measuredPowerKw: 3 }),
      device({ id: 'unmanaged', managed: false, measuredPowerKw: 2 }),
      device({ id: 'task', measuredPowerKw: 7 }),
      device({ id: 'unmetered' }),
      device({ id: 'heater', measuredPowerKw: 1 }),
    ], new Set(['task']));
    expect(forecast.drawKW(NOW, NEXT_HOUR)).toBe(1);
    expect(forecast.drawKW(LATER, LATER + HOUR_MS)).toBe(1);
  });
});
