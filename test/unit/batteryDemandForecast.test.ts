import { describe, expect, it, vi } from 'vitest';
import { BatteryDemandForecaster } from '../../lib/battery/batteryDemandForecast';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { partialDouble } from '../helpers/partialDouble';

const NOW = Date.UTC(2026, 9, 27, 10);
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const drivable = (): 'drivable' => 'drivable';
const forecaster = (): BatteryDemandForecaster => new BatteryDemandForecaster(
  () => [], () => 'Europe/Oslo', { mainDevices: () => [], allDevices: () => [] }, () => true, drivable,
);

describe('battery-neutral household demand forecast', () => {
  it('skips device and solar reads while no continuous battery plan is enabled', () => {
    const getDevices = vi.fn(() => []);
    const getTimeZone = vi.fn(() => 'Europe/Oslo');
    const solarScope = { mainDevices: vi.fn(() => []), allDevices: vi.fn(() => []) };
    const model = new BatteryDemandForecaster(getDevices, getTimeZone, solarScope, () => false, drivable);
    model.recordNetSample(1000, undefined, NOW);
    expect(getDevices).not.toHaveBeenCalled();
    expect(getTimeZone).not.toHaveBeenCalled();
    expect(solarScope.mainDevices).not.toHaveBeenCalled();
    expect(solarScope.allDevices).not.toHaveBeenCalled();
  });

  it('starts learning when planning is enabled and retains accepted history while disabled', () => {
    const battery = partialDouble<DeviceSurfaces>({
      id: 'battery', deviceClass: 'battery', available: true, isBatteryOrSolar: true,
      batteryPower: { signedW: 0, observedAtMs: NOW },
    });
    let enabled = false;
    const getDevices = vi.fn(() => [battery]);
    const getTimeZone = vi.fn(() => 'Europe/Oslo');
    const model = new BatteryDemandForecaster(getDevices, getTimeZone,
      { mainDevices: () => [], allDevices: () => [] }, () => enabled, drivable);
    model.recordNetSample(9000, undefined, NOW - HOUR_MS);
    expect(getDevices).not.toHaveBeenCalled();
    enabled = true;
    model.recordNetSample(1000, undefined, NOW);
    expect(model.forecast(NOW)?.meanKWh).toBe(1);
    enabled = false;
    getDevices.mockClear();
    getTimeZone.mockClear();
    model.recordNetSample(9000, undefined, NOW + HOUR_MS);
    expect(getDevices).not.toHaveBeenCalled();
    expect(getTimeZone).not.toHaveBeenCalled();
    expect(model.forecast(NOW + HOUR_MS)?.meanKWh).toBe(1);
    enabled = true;
    model.recordNetSample(2000, undefined, NOW + HOUR_MS);
    expect(model.forecast(NOW + HOUR_MS)?.meanKWh).toBe(2);
  });

  it('ignores foreign aggregate generation without Main panels and skips mixed PV samples', () => {
    const battery = partialDouble<DeviceSurfaces>({
      id: 'battery', deviceClass: 'battery', available: true, isBatteryOrSolar: true,
      batteryPower: { signedW: 0, observedAtMs: NOW },
    });
    const foreign = { id: 'foreign', deviceClass: 'solarpanel' };
    const main = { id: 'main-pv', deviceClass: 'solarpanel' };
    let mainDevices: { id: string; deviceClass: string }[] = [];
    const model = new BatteryDemandForecaster(() => [battery], () => 'Europe/Oslo', {
      mainDevices: () => mainDevices, allDevices: () => [foreign, ...mainDevices],
    }, () => true, drivable);
    model.recordNetSample(1000, 5000, NOW);
    expect(model.forecast(NOW)?.meanKWh).toBe(1);
    mainDevices = [main];
    model.recordNetSample(1000, 5000, NOW + HOUR_MS);
    expect(model.forecast(NOW + HOUR_MS)?.meanKWh).toBe(1);
  });

  it('waits for an observation and forecasts unseen hours from real measured background', () => {
    const model = forecaster();
    expect(model.forecast(NOW)).toBeUndefined();
    model.observe({ atMs: NOW, netImportKW: 4, solarKW: 1, batteryPowerKW: 2, managedPowerKW: 2 });
    expect(model.forecast(NOW)?.meanKWh).toBe(1);
    expect(model.forecast(NOW + 12 * HOUR_MS)?.meanKWh).toBe(1);
  });

  it('offers the same forecast for the rest of the hour while learning continues', () => {
    const model = forecaster();
    const observe = (atMs: number, netImportKW: number) => model.observe({
      atMs, netImportKW, solarKW: 0, batteryPowerKW: 0, managedPowerKW: 0,
    });
    observe(NOW - 30 * MINUTE_MS, 1);
    // The previous hour closes: the forecast published here holds for this hour.
    observe(NOW, 1);
    observe(NOW + 10 * MINUTE_MS, 3);
    observe(NOW + 40 * MINUTE_MS, 5);
    expect(model.forecast(NOW)?.meanKWh).toBe(1);
    expect(model.forecast(NOW + 5 * HOUR_MS)?.meanKWh).toBe(1);
    observe(NOW + HOUR_MS, 1);
    // The closed hour's learned value and the recent background, from the hour boundary.
    expect(model.forecast(NOW + 24 * HOUR_MS)?.meanKWh).toBeGreaterThan(1);
    expect(model.forecast(NOW + 5 * HOUR_MS)?.meanKWh).toBeGreaterThan(1);
  });

  it('replaces the first forecast once after fifteen minutes of learning', () => {
    const model = forecaster();
    const observe = (atMs: number, netImportKW: number) => model.observe({
      atMs, netImportKW, solarKW: 0, batteryPowerKW: 0, managedPowerKW: 0,
    });
    const start = NOW + 5 * MINUTE_MS;
    // A first reading that caught a short peak.
    observe(start, 6);
    for (let minute = 1; minute < 15; minute += 1) observe(start + minute * MINUTE_MS, 1);
    expect(model.forecast(NOW + 5 * HOUR_MS)?.meanKWh).toBe(6);
    observe(start + 15 * MINUTE_MS, 1);
    const settled = model.forecast(NOW + 5 * HOUR_MS)?.meanKWh;
    expect(settled).toBeLessThan(6);
    observe(start + 30 * MINUTE_MS, 1);
    expect(model.forecast(NOW + 5 * HOUR_MS)?.meanKWh).toBe(settled);
  });

  it('learns a positive error from completed hours, weighting accepted load by time', () => {
    const model = forecaster();
    const observe = (atMs: number, netImportKW: number) => model.observe({
      atMs, netImportKW, solarKW: 0, batteryPowerKW: 0, managedPowerKW: 0,
    });
    observe(NOW - MINUTE_MS, 1);
    for (let minute = 0; minute < 60; minute += 1) observe(NOW + minute * MINUTE_MS, minute < 45 ? 2 : 4);
    expect(model.forecast(NOW + HOUR_MS)?.positiveErrorKWh).toBe(0);
    observe(NOW + HOUR_MS, 1);
    // 45 minutes at 2 kW plus 15 at 4 kW, against the 1 kWh forecast.
    expect(model.forecast(NOW + 24 * HOUR_MS)?.positiveErrorKWh).toBeCloseTo(1.5);
    expect(model.forecast(NOW + 2 * HOUR_MS)?.positiveErrorKWh).toBeCloseTo(1.5);
  });

  it('does not treat a long gap in meter coverage as a high-load hour', () => {
    const model = forecaster();
    const observe = (atMs: number, netImportKW: number) => model.observe({
      atMs, netImportKW, solarKW: 0, batteryPowerKW: 0, managedPowerKW: 0,
    });
    observe(NOW - MINUTE_MS, 1);
    observe(NOW, 10);
    observe(NOW + HOUR_MS, 1);
    expect(model.forecast(NOW + 24 * HOUR_MS)?.positiveErrorKWh).toBe(0);
  });

  it('learns the same background while the battery charges or supplies the house', () => {
    const charging = forecaster();
    const supplying = forecaster();
    charging.observe({ atMs: NOW, netImportKW: 5, solarKW: 0, batteryPowerKW: 2, managedPowerKW: 2 });
    supplying.observe({ atMs: NOW, netImportKW: 1, solarKW: 0, batteryPowerKW: -2, managedPowerKW: 2 });
    expect(charging.forecast(NOW)?.meanKWh).toBe(1);
    expect(supplying.forecast(NOW)?.meanKWh).toBe(1);
  });

  it('retains distinct local-hour observations and ignores duplicate or older meter samples', () => {
    const model = forecaster();
    model.observe({ atMs: NOW, netImportKW: 1, solarKW: 0, batteryPowerKW: 0, managedPowerKW: 0 });
    model.observe({ atMs: NOW, netImportKW: 20, solarKW: 0, batteryPowerKW: 0, managedPowerKW: 0 });
    model.observe({ atMs: NOW - 1, netImportKW: 20, solarKW: 0, batteryPowerKW: 0, managedPowerKW: 0 });
    expect(model.forecast(NOW)?.meanKWh).toBe(1);
    model.observe({ atMs: NOW + HOUR_MS, netImportKW: 2, solarKW: 0, batteryPowerKW: 0, managedPowerKW: 0 });
    expect(model.forecast(NOW + 24 * HOUR_MS)?.meanKWh).toBe(1);
    expect(model.forecast(NOW + 25 * HOUR_MS)?.meanKWh).toBe(2);
  });

  it('retains the accepted model when the meter tap cannot observe a battery', () => {
    const model = forecaster();
    model.observe({ atMs: NOW, netImportKW: 1, solarKW: 0, batteryPowerKW: 0, managedPowerKW: 0 });
    model.recordNetSample(12_000, undefined, NOW + HOUR_MS);
    expect(model.forecast(NOW + HOUR_MS)?.meanKWh).toBe(1);
  });

  it('leaves out a Bluetooth or cloud copy of a battery its app drives through the local device', () => {
    // A network battery PELS holds at 0 W, and its Bluetooth copy still reporting the earlier discharge.
    const local = partialDouble<DeviceSurfaces>({
      id: 'local', deviceClass: 'battery', available: true, isBatteryOrSolar: true,
      batteryPower: { signedW: 0, observedAtMs: NOW },
    });
    const copy = partialDouble<DeviceSurfaces>({
      id: 'copy', deviceClass: 'battery', available: true, isBatteryOrSolar: true,
      batteryPower: { signedW: -3400, observedAtMs: NOW - 60_000 },
    });
    const model = new BatteryDemandForecaster(() => [local, copy], () => 'Europe/Oslo',
      { mainDevices: () => [], allDevices: () => [] }, () => true,
      (deviceId) => (deviceId === 'copy' ? 'controlled_through_local_device' : 'drivable'));
    model.recordNetSample(3600, undefined, NOW);
    expect(model.forecast(NOW)?.meanKWh).toBeCloseTo(3.6);
  });

  it('counts a battery paired only through Bluetooth or the cloud', () => {
    const ble = partialDouble<DeviceSurfaces>({
      id: 'ble', deviceClass: 'battery', available: true, isBatteryOrSolar: true,
      batteryPower: { signedW: -800, observedAtMs: NOW },
    });
    const model = new BatteryDemandForecaster(() => [ble], () => 'Europe/Oslo',
      { mainDevices: () => [], allDevices: () => [] }, () => true, () => 'controlled_through_local_device');
    model.recordNetSample(200, undefined, NOW);
    expect(model.forecast(NOW)?.meanKWh).toBeCloseTo(1);
  });

  it('keeps learning while one battery is unavailable or unread', () => {
    const supplying = partialDouble<DeviceSurfaces>({
      id: 'supplying', deviceClass: 'battery', available: true, isBatteryOrSolar: true,
      batteryPower: { signedW: -500, observedAtMs: NOW },
    });
    const unavailable = partialDouble<DeviceSurfaces>({
      id: 'unavailable', deviceClass: 'battery', available: false, isBatteryOrSolar: true,
    });
    const model = new BatteryDemandForecaster(() => [supplying, unavailable], () => 'Europe/Oslo',
      { mainDevices: () => [], allDevices: () => [] }, () => true, drivable);
    model.recordNetSample(100, undefined, NOW);
    expect(model.forecast(NOW)?.meanKWh).toBeCloseTo(0.6);
  });
});
