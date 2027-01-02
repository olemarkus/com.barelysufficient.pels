import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectLiveFeed, settleLiveFeed } from '../helpers/liveFeedSocketHarness';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainPending, drainUntilCalledWith } from '../utils/asyncDrain';

const DAY_MS = Date.UTC(2026, 10, 12);
const DEVICE_ID = 'thermia';
const TARGET = 'target_temperature';
const BASELINE_C = 21;
const cap = (capability: string) => `manager/devices/device/${DEVICE_ID}/capability/${capability}`;

function seedSettings(capacityLimitKw: number): void {
  const settings = mockHomeyInstance.settings;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set('capacity_limit_kw', capacityLimitKw);
  settings.set('capacity_margin_kw', 0);
  settings.set('capacity_dry_run', false);
  settings.set('daily_budget_enabled', false);
  settings.set('managed_devices', { [DEVICE_ID]: true });
  settings.set('operating_mode', 'Home');
  settings.set('mode_device_targets', { Home: { [DEVICE_ID]: BASELINE_C } });
}

function reportHomePower(power: () => number): void {
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
    path === 'manager/energy/live'
      ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: power() } }] }
      : originalGet(path)
  ));
}

function expectOnlyHeatingWrites(put: { mock: { calls: unknown[][] } }): void {
  expect(put.mock.calls.filter(([path]) => (
    typeof path === 'string' && path.startsWith('manager/devices/device/')
  )).every(([path]) => path === cap(TARGET))).toBe(true);
}

async function createHeatPump(onoff: boolean): Promise<MockDevice> {
  const device = new MockDevice(DEVICE_ID, 'Thermia Heat Pump', [
    TARGET, 'measure_temperature', 'measure_power', 'onoff', 'onoff.warmwater',
  ], 'heatpump');
  device.setDriverIdentity({ ownerUri: 'homey:app:com.thermia', driverId: 'heatpump' });
  device.setCapabilityMetadata(TARGET, { min: 5, max: 30, step: 0.5 });
  await device.setCapabilityValue(TARGET, BASELINE_C);
  await device.setCapabilityValue('measure_temperature', 20);
  await device.setCapabilityValue('measure_power', 2400);
  await device.setCapabilityValue('onoff', onoff);
  await device.setCapabilityValue('onoff.warmwater', true);
  setMockDrivers({ heatpump: new MockDriver('heatpump', [device]) });
  return device;
}

const switchWrites = (put: { mock: { calls: unknown[][] } }) => put.mock.calls
  .filter(([path]) => path === cap('onoff'))
  .map(([, body]) => (body as { value?: unknown }).value);

describe('Thermia heating (SDK boundary)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(DAY_MS);
    resetMockHomey();
    vi.spyOn(mockHomeyInstance.clock, 'getTimezone').mockReturnValue('UTC');
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('limits and restores the local heating setpoint with a legacy off configuration', async () => {
    const device = new MockDevice(DEVICE_ID, 'Thermia Heat Pump', [
      TARGET, 'measure_temperature', 'measure_power', 'onoff', 'onoff.warmwater',
      'target_temperature.tapwater_start', 'target_temperature.tapwater_stop',
      'measure_temperature.tapwater_top',
    ], 'heatpump');
    device.setDriverIdentity({ ownerUri: 'homey:app:com.thermia', driverId: 'heatpump' });
    device.setCapabilityMetadata(TARGET, { min: 5, max: 30, step: 0.5 });
    await device.setCapabilityValue(TARGET, BASELINE_C);
    await device.setCapabilityValue('measure_temperature', 20);
    await device.setCapabilityValue('measure_power', 2400);
    await device.setCapabilityValue('onoff', true);
    await device.setCapabilityValue('onoff.warmwater', true);
    await device.setCapabilityValue('target_temperature.tapwater_start', 45);
    await device.setCapabilityValue('target_temperature.tapwater_stop', 55);
    await device.setCapabilityValue('measure_temperature.tapwater_top', 47);
    setMockDrivers({ heatpump: new MockDriver('heatpump', [device]) });

    seedSettings(3);
    const settings = mockHomeyInstance.settings;
    settings.set('controllable_devices', { [DEVICE_ID]: true });
    settings.set('overshoot_behaviors', { [DEVICE_ID]: { action: 'turn_off' } });
    settings.set('device_binary_switches', { [DEVICE_ID]: 'onoff.warmwater' });
    let homePowerW = 5000;
    reportHomePower(() => homePowerW);
    const put = vi.spyOn(mockHomeyInstance.api, 'put');

    connectLiveFeed();
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(10_000);
    await drainUntilCalledWith(put, cap(TARGET), pelsCapabilityWrite(5));

    await vi.advanceTimersByTimeAsync(70_000);
    homePowerW = 200;
    await device.setCapabilityValue('measure_power', 0);
    settings.set('capacity_limit_kw', 10);
    await vi.advanceTimersByTimeAsync(90_000);
    await drainUntilCalledWith(put, cap(TARGET), pelsCapabilityWrite(BASELINE_C));
    expectOnlyHeatingWrites(put);
  });

  it('switches a managed heat pump back on and still limits heating through the setpoint', async () => {
    const device = await createHeatPump(false);
    seedSettings(3);
    const settings = mockHomeyInstance.settings;
    settings.set('controllable_devices', { [DEVICE_ID]: true });
    settings.set('overshoot_behaviors', { [DEVICE_ID]: { action: 'turn_off' } });
    reportHomePower(() => 5000);
    const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
    const heldSwitchWrites: (() => Promise<void>)[] = [];
    const put = vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation((path: string, body?: unknown) => (
      path === cap('onoff')
        ? new Promise<void>((resolve) => { heldSwitchWrites.push(() => originalPut(path, body).then(resolve)); })
        : originalPut(path, body)
    ));

    connectLiveFeed();
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(10_000);
    await settleLiveFeed();
    await drainUntilCalledWith(put, cap(TARGET), pelsCapabilityWrite(5));
    expect(put).toHaveBeenCalledWith(cap('onoff'), pelsCapabilityWrite(true));
    expect(switchWrites(put)).toEqual([true]);

    // Another off report while the write is on its way sends nothing more.
    device.setActualCapabilityValue('onoff', false, { emitCapabilityEvent: true });
    await drainPending();
    expect(switchWrites(put)).toEqual([true]);

    for (const answer of heldSwitchWrites.splice(0)) await answer();
    await drainPending();
    expect(await device.getCapabilityValue('onoff')).toBe(true);

    // Switched off again after the write landed: PELS switches it on again.
    device.setActualCapabilityValue('onoff', false, { emitCapabilityEvent: true });
    await drainPending();
    expect(switchWrites(put)).toEqual([true, true]);
    for (const answer of heldSwitchWrites.splice(0)) await answer();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(switchWrites(put).every((value) => value === true)).toBe(true);
    expect(put.mock.calls.some(([path]) => path === cap('onoff.warmwater'))).toBe(false);
  });

  it('sends one switch-on per off reading when the heat pump stays off', async () => {
    const device = await createHeatPump(false);
    seedSettings(10);
    reportHomePower(() => 200);
    const put = vi.spyOn(mockHomeyInstance.api, 'put');

    connectLiveFeed();
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(switchWrites(put)).toEqual([true]);

    // Homey took the write; the next poll of the heat pump finds it still off.
    device.setActualCapabilityValue('onoff', false);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(switchWrites(put)).toEqual([true, true]);
  });

  it('repeats a failed switch-on at the next read until the heat pump takes it', async () => {
    const device = await createHeatPump(false);
    device.configureCapabilityBehavior('onoff', { onApiWrite: { accept: false } });
    seedSettings(10);
    reportHomePower(() => 200);
    const put = vi.spyOn(mockHomeyInstance.api, 'put');

    connectLiveFeed();
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(switchWrites(put)).toEqual([true]);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(switchWrites(put)).toEqual([true, true]);

    device.configureCapabilityBehavior('onoff', { onApiWrite: { accept: true } });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(device.getActualCapabilityValue('onoff')).toBe(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(switchWrites(put)).toEqual([true, true, true]);
  });

  it('leaves the switch of an unmanaged heat pump alone', async () => {
    await createHeatPump(false);
    seedSettings(3);
    mockHomeyInstance.settings.set('managed_devices', { [DEVICE_ID]: false });
    reportHomePower(() => 5000);
    const put = vi.spyOn(mockHomeyInstance.api, 'put');

    connectLiveFeed();
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(70_000);
    await drainPending();
    expect(switchWrites(put)).toEqual([]);
  });

  it('uses the generic heating setpoint on Thermia Online without a device power reading', async () => {
    const device = new MockDevice(
      DEVICE_ID, 'Thermia Online', [TARGET, 'measure_temperature', 'hotwater_status', 'hotwater_boost'], 'thermostat',
    );
    device.setDriverIdentity({ ownerUri: 'homey:app:com.niklasjohansson.thermia', driverId: 'thermia' });
    device.setCapabilityMetadata(TARGET, { min: 10, max: 35, step: 1 });
    await device.setCapabilityValue(TARGET, BASELINE_C);
    await device.setCapabilityValue('measure_temperature', 20);
    await device.setCapabilityValue('hotwater_status', true);
    await device.setCapabilityValue('hotwater_boost', false);
    setMockDrivers({ thermostat: new MockDriver('thermostat', [device]) });

    seedSettings(10);
    mockHomeyInstance.settings.set('price_optimization_enabled', true);
    mockHomeyInstance.settings.set('price_optimization_settings', {
      [DEVICE_ID]: { enabled: true, cheapDelta: 2, expensiveDelta: -1 },
    });
    seedHourlyFlowPricesForTests(DAY_MS, Array.from({ length: 24 }, (_, hour) => (hour === 0 ? 20 : 100)));
    reportHomePower(() => 200);
    const put = vi.spyOn(mockHomeyInstance.api, 'put');

    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(10_000);
    await drainUntilCalledWith(put, cap(TARGET), pelsCapabilityWrite(23));
    await drainPending();
    expectOnlyHeatingWrites(put);
  });
});
