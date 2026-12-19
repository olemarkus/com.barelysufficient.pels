import { describe, expect, it } from 'vitest';
import { createManagedLoadForecastSource } from '../../lib/loadForecast/managedLoadForecast';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { partialDouble } from '../helpers/partialDouble';

const HOUR_MS = 3_600_000;
const START = Date.parse('2026-10-27T00:00:00Z');

const device = (fields: Partial<DeviceSurfaces> & { measuredPowerKw?: number }): DeviceSurfaces => (
  partialDouble<DeviceSurfaces>({ managed: true, isBatteryOrSolar: false, ...fields })
);

describe('managed load forecast', () => {
  it('keeps the measured draw of ordinary managed loads for every hour while nothing better is known', () => {
    const forecast = createManagedLoadForecastSource().read([
      device({ id: 'car', measuredPowerKw: 7 }),
      device({ id: 'heater', measuredPowerKw: 1.5 }),
    ], new Set());
    expect(forecast.drawKW(START, START + HOUR_MS)).toBe(8.5);
    expect(forecast.drawKW(START + 10 * HOUR_MS, START + 11 * HOUR_MS)).toBe(8.5);
    expect(forecast.energyKWh(START, START + HOUR_MS)).toBe(8.5);
    expect(forecast.energyKWh(START + 10 * HOUR_MS, START + 10.25 * HOUR_MS)).toBe(2.125);
  });

  it('leaves out storage, generation, unmanaged loads and Smart task devices', () => {
    const forecast = createManagedLoadForecastSource().read([
      device({ id: 'battery', isBatteryOrSolar: true, measuredPowerKw: 3 }),
      device({ id: 'unmanaged', managed: false, measuredPowerKw: 2 }),
      device({ id: 'task', measuredPowerKw: 7 }),
      device({ id: 'heater', measuredPowerKw: 1 }),
    ], new Set(['task']));
    expect(forecast.drawKW(START, START + HOUR_MS)).toBe(1);
  });

  it('adds nothing for a load without a measured reading, which stays in the learned background', () => {
    const forecast = createManagedLoadForecastSource().read([
      device({ id: 'unmetered' }),
    ], new Set());
    expect(forecast.drawKW(START, START + HOUR_MS)).toBe(0);
    expect(forecast.energyKWh(START, START + HOUR_MS)).toBe(0);
  });
});
