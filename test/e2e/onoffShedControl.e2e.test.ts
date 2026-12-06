// SDK-boundary e2e for on/off capacity shedding.
//
// THE RULE THIS TEST ENFORCES: nothing internal is mocked. Power enters through the
// real Homey Energy poll (`getEnergyLiveReport` — the SDK seam), drives the real
// capacity guard + planner + executor, and the only thing asserted is what PELS
// writes back through the SDK (`api.put` device-capability commands). No plan/target
// snapshot reads, no capacity-pace override — the control decision is
// observed purely by its effect on the device.
//
// This is the e2e counterpart to test/integration/onoffDevices.integration.test.ts:
// the integration spec characterises power-estimation classification (which has no
// external effect to observe); this spec characterises the *control* behaviour, which
// does.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockHomeyInstance, resetMockHomey, setMockDrivers, MockDevice, MockDriver } from '../mocks/homey';
import { createApp, cleanupApps } from '../utils/appTestUtils';
import { CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW } from '../../lib/utils/settingsKeys';
import { drainUntilCalledWith } from '../utils/asyncDrain';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import api from '../../api';

const ONOFF_CAP = (deviceId: string) => `manager/devices/device/${deviceId}/capability/onoff`;

const buildOnOffDevice = async (powerW: number) => {
  const device = new MockDevice(
    'device-a',
    'On/Off Socket',
    ['onoff', 'measure_power', 'meter_power', 'rms_voltage', 'rms_current'],
    'socket',
  );
  await device.setCapabilityValue('onoff', true);
  await device.setCapabilityValue('measure_power', powerW);
  await device.setCapabilityValue('meter_power', 100);
  return device;
};

// Drive total home power through the real Homey Energy poll. We stub at the SDK
// boundary — `api.get('manager/energy/live')`, the wire path the REST client hits —
// not the `getEnergyLiveReport` transport helper, so the real query path is exercised.
// The app ingests the report on its 10 s interval.
const reportHomePower = (totalW: number) => {
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') {
      return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: totalW } }] };
    }
    return originalGet(path);
  });
};

const configureCapacity = (limitKw: number) => {
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, limitKw);
  mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set('controllable_devices', { 'device-a': true });
  mockHomeyInstance.settings.set('managed_devices', { 'device-a': true });
};

describe('On/off capacity shedding (SDK-boundary e2e)', () => {
  beforeEach(() => {
    // 'Date' and 'performance' MUST be faked: the plan-rebuild scheduler reads
    // the monotonic clock and the rest of the app reads Date. Either left real
    // runs on real time against the fake timers and strands the rebuild.
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(Date.UTC(2026, 0, 15, 12, 0, 0));
    resetMockHomey();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([true, false])('shows a managed socket setup warning without switching it, initially on=%s', async (on) => {
    const device = new MockDevice('device-a', 'Unmetered socket', ['onoff'], 'socket');
    await device.setCapabilityValue('onoff', on);
    setMockDrivers({ sockets: new MockDriver('sockets', [device]) });
    configureCapacity(1);
    reportHomePower(5000);
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();
    await app.onInit();
    await vi.advanceTimersByTimeAsync(30_000);

    const listed = (await api.ui_devices({ homey: app.homey })).devices.find((entry) => entry.id === 'device-a');
    expect(listed).toMatchObject({ binaryControllable: true, powerCapable: false, managed: true });
    const overview = await api.ui_plan({ homey: app.homey });
    // An unmetered socket with a usable switch can be limited as a last resort, so
    // its card asks for a Maximum power, not a Homey Energy figure (owner, 2026-12-06).
    expect(overview.plan?.devices?.find((entry) => entry.id === 'device-a')?.status).toMatchObject({
      kind: 'manual', powerText: null, reason: {
        text: 'No power reading. Set a Maximum power under Power to limit it as a last resort.', tone: 'warning',
      },
    });
    expect(putSpy.mock.calls.filter(([path]) => path.includes('/device-a/capability/'))).toEqual([]);
  });

  it('starts normal limiting after the socket is configured in Homey Energy', async () => {
    const device = new MockDevice('device-a', 'Unmetered socket', ['onoff'], 'socket');
    await device.setCapabilityValue('onoff', true);
    setMockDrivers({ sockets: new MockDriver('sockets', [device]) });
    configureCapacity(1);
    let configured = false;
    const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
      path === 'manager/energy/live' ? { items: [
        { type: 'cumulative', id: 'meter-main', values: { W: 5000 } },
        ...(configured ? [{ type: 'device', id: 'device-a', values: { W: 2000 } }] : []),
      ] } : originalGet(path)
    ));
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();
    await app.onInit();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(putSpy.mock.calls.filter(([path]) => path.includes('/device-a/capability/'))).toEqual([]);

    device.setSettings({ energy_value_on: 2000, energy_value_off: 0 });
    configured = true;
    await api.ui_refresh_devices({ homey: app.homey });
    await vi.advanceTimersByTimeAsync(30_000);
    await drainUntilCalledWith(putSpy, ONOFF_CAP('device-a'), pelsCapabilityWrite(false));
    const overview = await api.ui_plan({ homey: app.homey });
    const plannedDevice = overview.plan?.devices?.find((entry) => entry.id === 'device-a');
    expect(plannedDevice).toBeDefined();
    expect(plannedDevice?.status.reason?.offersHomeyEnergySetup).toBeUndefined();
  });

  it('turns the device off when home power exceeds the capacity limit', async () => {
    const device = await buildOnOffDevice(2000);
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    configureCapacity(1);
    reportHomePower(5000);

    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const app = createApp();
    await app.onInit();
    await vi.advanceTimersByTimeAsync(10_000);
    await drainUntilCalledWith(putSpy, ONOFF_CAP('device-a'), pelsCapabilityWrite(false));

    expect(putSpy).toHaveBeenCalledWith(ONOFF_CAP('device-a'), pelsCapabilityWrite(false));
  });

  it('sheds via turn_off only — never writes a temperature target — even when misconfigured with a set_temperature overshoot', async () => {
    const device = await buildOnOffDevice(2000);
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    configureCapacity(1);
    // A user misconfiguration: a set_temperature overshoot on a device with no
    // temperature capability. The executor must ignore it and fall back to turn_off.
    mockHomeyInstance.settings.set('overshoot_behaviors', {
      'device-a': { action: 'set_temperature', temperature: 40 },
    });
    reportHomePower(5000);

    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const app = createApp();
    await app.onInit();
    await vi.advanceTimersByTimeAsync(10_000);
    await drainUntilCalledWith(putSpy, ONOFF_CAP('device-a'), pelsCapabilityWrite(false));

    expect(putSpy).toHaveBeenCalledWith(ONOFF_CAP('device-a'), pelsCapabilityWrite(false));
    const wroteTemperatureTarget = putSpy.mock.calls.some(([path]) =>
      typeof path === 'string' && path.includes('capability/target_temperature'),
    );
    expect(wroteTemperatureTarget).toBe(false);
  });
});
