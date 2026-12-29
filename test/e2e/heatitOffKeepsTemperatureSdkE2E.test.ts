/**
 * SDK-boundary e2e: limiting a Heatit Z-TRM3 floor thermostat.
 *
 * The thermostat reports no target temperature while it is off. PELS switches
 * it off to stay under the power limit when it may not write its setpoint, and
 * must still list it as a temperature device, then switch it back on. Under the
 * default policy it lowers the target and leaves the thermostat on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, MANAGED_DEVICES,
  OPERATING_MODE_SETTING, RESPECT_EXTERNAL_OFF_DEVICES, TEMPERATURE_CONTROL_MODES,
} from '../../lib/utils/settingsKeys';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainUntil } from '../utils/asyncDrain';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { connectLiveFeed, settleLiveFeed } from '../helpers/liveFeedSocketHarness';

const ID = 'kitchen-floor';
const path = (capability: string) => `manager/devices/device/${ID}/capability/${capability}`;
const { settings } = mockHomeyInstance;

async function buildThermostat(): Promise<MockDevice> {
  const device = new MockDevice(
    ID, 'Kitchen floor', ['measure_temperature', 'onoff', 'measure_power', 'target_temperature'], 'thermostat',
  );
  device.setDriverIdentity({ ownerUri: 'homey:app:no.thermofloor', driverId: 'homey:app:no.thermofloor:Z-TRM3' });
  await device.setCapabilityValue('measure_temperature', 21);
  await device.setCapabilityValue('onoff', true);
  await device.setCapabilityValue('measure_power', 900);
  await device.setCapabilityValue('target_temperature', 25);
  return device;
}

let homeW = 0;
function configure(): void {
  const enabled = { [ID]: true };
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(CAPACITY_LIMIT_KW, 2);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set('mode_device_targets', { Home: { [ID]: 25 } });
  settings.set('overshoot_behaviors', { [ID]: { action: 'set_temperature', temperature: 5 } });
  settings.set(MANAGED_DEVICES, enabled);
  settings.set(CONTROLLABLE_DEVICES, enabled);
  const get = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (url: string) => (
    url === 'manager/energy/live'
      ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: homeW } }] } : get(url)
  ));
}

const writes = (spy: { mock: { calls: unknown[][] } }, capability: string): unknown[] => (
  spy.mock.calls.filter((call) => call[0] === path(capability)).map((call) => call[1])
);

describe('limiting a Heatit thermostat that reports no target while off (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(Date.UTC(2026, 0, 15, 12, 0, 0));
    resetMockHomey();
    connectLiveFeed();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('lists it as a temperature device while switched off, and switches it back on', async () => {
    const device = await buildThermostat();
    setMockDrivers({ floor: new MockDriver('floor', [device]) });
    configure();
    settings.set(TEMPERATURE_CONTROL_MODES, { [ID]: 'external' });
    homeW = 5000;
    const put = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();
    await app.onInit();
    await drainUntil(() => writes(put, 'onoff').length > 0);
    expect(writes(put, 'onoff')).toEqual([pelsCapabilityWrite(false)]);

    device.setActualCapabilityValue('target_temperature', null, { updateApi: true, emitCapabilityEvent: true });
    device.setActualCapabilityValue('onoff', false, { updateApi: true, emitCapabilityEvent: true });
    device.setActualCapabilityValue('measure_power', 0, { updateApi: true, emitDeviceUpdate: true });
    homeW = 500;
    await vi.advanceTimersByTimeAsync(20_000);
    await api.ui_refresh_devices({ homey: app.homey });
    const listed = (await api.ui_devices({ homey: app.homey })).devices.find((entry) => entry.id === ID);
    expect(listed).toMatchObject({ deviceType: 'temperature' });

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(writes(put, 'onoff')).toContainEqual(pelsCapabilityWrite(true));
    expect(writes(put, 'target_temperature')).toEqual([]);
  });

  it('lowers its target and leaves it on when PELS may set the temperature', async () => {
    const device = await buildThermostat();
    setMockDrivers({ floor: new MockDriver('floor', [device]) });
    configure();
    homeW = 5000;
    const put = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();
    await app.onInit();
    await drainUntil(() => writes(put, 'target_temperature').length > 0);
    expect(writes(put, 'target_temperature')).toEqual([pelsCapabilityWrite(5)]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes(put, 'onoff')).toEqual([]);
  });

  it('writes no target to a thermostat its owner switched off', async () => {
    const device = await buildThermostat();
    setMockDrivers({ floor: new MockDriver('floor', [device]) });
    configure();
    settings.set('mode_device_targets', { Home: { [ID]: 22 } });
    settings.set(RESPECT_EXTERNAL_OFF_DEVICES, { [ID]: true });
    homeW = 500;
    const put = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();
    await app.onInit();
    await drainUntil(() => writes(put, 'target_temperature').length > 0);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await settleLiveFeed();
    put.mockClear();
    device.setActualCapabilityValue('target_temperature', null, { updateApi: true, emitCapabilityEvent: true });
    device.setActualCapabilityValue('onoff', false, { updateApi: true, emitCapabilityEvent: true });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect({ target: writes(put, 'target_temperature'), onoff: writes(put, 'onoff') }).toEqual({ target: [], onoff: [] });
  });
});
